import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";

// Serves one file from disk for the static-site routes (Spaces and jots). The
// caller has already checked access and resolved the path inside its tree;
// this only turns a path into bytes on the wire. It never reads the file
// whole: the body is a read stream over a file descriptor opened here, and
// the size, ETag and Last-Modified come from fstat of that same descriptor,
// so a file swapped between the caller's stat and the open is served (or
// refused) consistently. See docs/findings/2026-12-03-space-file-streaming.md.

export interface SendFileOptions {
  contentType: string;
  /**
   * Sent on 200, 206 and 304 only, when given. Every other answer (416, and the
   * null return the caller turns into a 404) keeps whatever the caller set.
   */
  cacheControl?: string;
  /**
   * Send Last-Modified and honour If-Modified-Since (default true). Off for
   * routes that send no Cache-Control, where a Last-Modified would let
   * browsers start caching heuristically.
   */
  lastModified?: boolean;
}

type Range = { start: number; end: number } | "unsatisfiable" | null;

/**
 * One `bytes=` range against a file of `size` bytes. null means "ignore the
 * header and send the whole file": a missing, malformed or multi-range header
 * (RFC 9110 lets a server ignore Range). "unsatisfiable" is a 416.
 */
export function parseRange(header: string | undefined, size: number): Range {
  if (typeof header !== "string") return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!m) return null;
  const [, a, b] = m;
  if (a === "" && b === "") return null;
  if (a === "") {
    const n = Number(b);
    if (n === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  if (b !== "" && Number(b) < start) return null;
  if (start >= size) return "unsatisfiable";
  const end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  return { start, end };
}

function weakEtag(stat: fs.Stats): string {
  return `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

function opaque(tag: string): string {
  return tag.trim().replace(/^W\//, "");
}

/** If-None-Match uses the weak comparison: opaque tags equal, W/ ignored. */
function noneMatch(header: string, etag: string): boolean {
  if (header.trim() === "*") return true;
  const mine = opaque(etag);
  return header.split(",").some((t) => opaque(t) === mine);
}

function httpDateSeconds(text: string): number | null {
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

/**
 * The real path of `filePath` when it lives inside `root` once every symlink
 * on both sides is resolved (`/tmp` is itself a symlink on macOS, so the root
 * is resolved too); null when it escapes or is missing. `resolveInside` alone
 * is string arithmetic and cannot see a symlink. Callers open the returned
 * path, not the requested name, so a symlink swapped in after this check
 * cannot redirect the read (sendFile also opens with O_NOFOLLOW).
 */
export function realpathInside(root: string, filePath: string): string | null {
  try {
    const base = fs.realpathSync(root);
    const real = fs.realpathSync(filePath);
    return real === base || real.startsWith(base + path.sep) ? real : null;
  } catch {
    return null;
  }
}

/**
 * Send `filePath` with Content-Length, Accept-Ranges, a weak ETag and (by
 * default) Last-Modified, honouring one Range, If-None-Match,
 * If-Modified-Since and If-Range. HEAD gets the headers only. Returns null,
 * having sent nothing, when the path cannot be opened or is not a regular
 * file, so the caller answers with its own 404.
 */
export function sendFile(
  req: FastifyRequest,
  reply: FastifyReply,
  filePath: string,
  opts: SendFileOptions
): FastifyReply | null {
  let fd: number;
  try {
    // O_NOFOLLOW: callers pass a realpath, so a final symlink here means the
    // tree changed after the containment check. Refuse it.
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  // The stream owns fd once created (it closes it on end, error or destroy).
  // Until then, anything that returns or throws closes it here.
  let handedOff = false;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;

    const useLastModified = opts.lastModified !== false;
    const etag = weakEtag(stat);
    const mtimeSeconds = Math.floor(stat.mtimeMs / 1000);
    const lastModified = new Date(mtimeSeconds * 1000).toUTCString();

    // Validators and caching only for an answer that carries (or confirms)
    // the file: 200, 206, 304. A 416 is not something to cache.
    const success = (): void => {
      reply.header("etag", etag);
      if (useLastModified) reply.header("last-modified", lastModified);
      if (opts.cacheControl) reply.header("cache-control", opts.cacheControl);
    };
    reply.header("accept-ranges", "bytes");

    const headers = req.headers;
    const inm = headers["if-none-match"];
    const ims = headers["if-modified-since"];
    let notModified = false;
    if (typeof inm === "string") {
      notModified = noneMatch(inm, etag);
    } else if (useLastModified && typeof ims === "string") {
      const since = httpDateSeconds(ims);
      notModified = since !== null && mtimeSeconds <= since;
    }
    if (notModified) {
      success();
      return reply.code(304).send();
    }

    let range = parseRange(headers["range"] as string | undefined, stat.size);
    const ifRange = headers["if-range"];
    if (range !== null && typeof ifRange === "string") {
      // If-Range uses the strong comparison (RFC 9110 13.1.5). Our ETag is
      // weak, so an entity-tag form never matches and the whole file is sent;
      // the date form matches an unchanged Last-Modified.
      const v = ifRange.trim();
      const isTag = v.startsWith('"') || v.startsWith("W/");
      const matches = isTag ? false : useLastModified && httpDateSeconds(v) === mtimeSeconds;
      if (!matches) range = null;
    }

    if (range === "unsatisfiable") {
      reply.header("content-range", `bytes */${stat.size}`);
      return reply.code(416).send();
    }

    success();
    reply.header("content-type", opts.contentType);
    const start = range ? range.start : 0;
    const end = range ? range.end : stat.size - 1;
    const length = stat.size === 0 ? 0 : end - start + 1;
    reply.header("content-length", String(length));
    if (range) {
      reply.code(206);
      reply.header("content-range", `bytes ${start}-${end}/${stat.size}`);
    } else {
      reply.code(200);
    }

    if (req.method === "HEAD" || length === 0) {
      // An empty stream keeps our Content-Length: Fastify's HEAD handler
      // rewrites it to 0 for an undefined or string payload, not for a stream.
      return reply.send(Readable.from([]));
    }

    // autoClose closes fd when the stream ends or is destroyed. Fastify
    // destroys the payload stream when the response closes early (client
    // abort), and the listener below does the same in case the stream has
    // not been piped yet.
    const stream = fs.createReadStream("", { fd, start, end, autoClose: true });
    handedOff = true;
    reply.raw.once("close", () => {
      if (!stream.destroyed && !stream.readableEnded) stream.destroy();
    });
    return reply.send(stream);
  } finally {
    if (!handedOff) fs.closeSync(fd);
  }
}

/**
 * The request URL with a `/` added to its path, query kept: where a
 * directory requested without its trailing slash should go, so that the
 * index.html it serves resolves relative URLs against the directory.
 */
export function withTrailingSlash(rawUrl: string): string {
  const q = rawUrl.indexOf("?");
  return q === -1 ? `${rawUrl}/` : `${rawUrl.slice(0, q)}/${rawUrl.slice(q)}`;
}
