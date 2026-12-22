import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { config } from "../config";
import { resolveInside, safeRelPath } from "../jots/paths";
import { contentType } from "../jots/mime";
import { extractTarGzToDir, JotExtractError } from "../jots/extract";
import { spacesRoot } from "./dir";
import { consume } from "./pending";
import { getSpace, isValidSpaceName, spaceDir, touchSpace, walkFiles } from "./store";
import { sigExpiresAt, verifySig } from "./sig";
import { realpathInside, sendFile, withTrailingSlash } from "../static/send-file";
import { SDK_SOURCE } from "./sdk";
import { withWebRtcGuard } from "./webrtc-guard";

/** Strong ETag of the SDK text: it changes exactly when a deploy changes the SDK. */
const SDK_ETAG = `"${crypto.createHash("sha256").update(SDK_SOURCE).digest("hex").slice(0, 32)}"`;

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const list = (Array.isArray(header) ? header.join(",") : header).split(",").map((t) => t.trim().replace(/^W\//, ""));
  return list.includes("*") || list.includes(etag);
}
import { getSettings } from "../settings/instance-settings";
import type { SpaceOrigin, SpaceOriginUse } from "../settings/space-origins";

// The three path patterns the server owns under /s/. Everything else there,
// including /s/<name> and /s/<name>/, belongs to the portal SPA (the shell).
//   POST /s/upload/:token
//   GET  /s/_sdk/workbench.js
//   GET  /s/:name/app/<sig>/*   (one wildcard route: /s/:name/app/*)

/**
 * The origins a Space document may load from and be framed by: the server's
 * (SERVER_PUBLIC_URL, where /s/ is served) and the portal's (PORTAL_URL, which
 * embeds the iframe and through which the relative appUrl is fetched, e.g. the
 * Vite dev server). Deduplicated, so a single-origin deployment lists one.
 */
export function spaceOrigins(): string[] {
  const out: string[] = [];
  for (const url of [config.SERVER_PUBLIC_URL, config.PORTAL_URL]) {
    if (!url) continue;
    try {
      const o = new URL(url).origin;
      if (!out.includes(o)) out.push(o);
    } catch {
      /* not a URL: skip */
    }
  }
  return out;
}

/**
 * The admin-trusted origins that open one use, minus any the policy already
 * lists. Only `media` and `code` reach the CSP: `embed` is played by the portal
 * outside the sandbox, never framed by the Space, and `link` is opened by the
 * portal, never navigated by the Space. They are
 * appended to the fixed sources of a directive. Every entry was
 * validated to header-safe characters on write and again when loaded.
 */
function trusted(list: readonly SpaceOrigin[], use: SpaceOriginUse, already: readonly string[]): string {
  const out = list.filter((e) => e.uses.includes(use) && !already.includes(e.origin)).map((e) => e.origin);
  return out.length ? ` ${out.join(" ")}` : "";
}

/**
 * The exact Content-Security-Policy every Space file and the SDK carry. The
 * trusted origins default to the current in-memory settings snapshot (no query
 * per response). `frame-src` is always 'none' (nested frames inherit the
 * sandbox, so a player cannot run inside a Space). `connect-src`, `form-action`, `base-uri`, `default-src`,
 * `frame-ancestors` and `sandbox` are never configurable. See
 * docs/findings/2026-12-03-space-trusted-origins.md.
 */
export function spaceCsp(
  origins: readonly string[] = spaceOrigins(),
  trustedOrigins: readonly SpaceOrigin[] = getSettings().space_origins
): string {
  const o = origins.join(" ");
  const media = trusted(trustedOrigins, "media", origins);
  const code = trusted(trustedOrigins, "code", origins);
  return [
    "sandbox allow-scripts allow-forms",
    "default-src 'none'",
    `script-src 'self' ${o} 'unsafe-inline' 'unsafe-eval'${code}`,
    `style-src 'self' ${o} 'unsafe-inline'${code}`,
    `img-src 'self' ${o} data: blob:${media}`,
    `font-src 'self' ${o} data:${media}`,
    `media-src 'self' ${o} data: blob:${media}`,
    "connect-src 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    `frame-ancestors ${o}`,
  ].join("; ");
}

// CORP is cross-origin on purpose: the document is opaque-origin, so every
// subresource it loads (its own scripts, CSS, images, the SDK) is a
// cross-origin no-cors request, which same-origin would block. The sig in the
// path is the access control. See docs/findings/2026-11-07-spaces-bridge.md.
function setSpaceHeaders(reply: FastifyReply, cacheControl = "private, no-store"): void {
  reply.header("content-security-policy", spaceCsp());
  reply.header("x-content-type-options", "nosniff");
  reply.header("cross-origin-resource-policy", "cross-origin");
  reply.header("referrer-policy", "no-referrer");
  reply.header("cache-control", cacheControl);
}

/** At most this long in the browser cache for a Space's media, images and fonts. */
export const SPACE_FILE_MAX_AGE_SECONDS = 3600;

// Types that only change when their bytes do and are worth keeping across a
// seek or a reload: media, images, fonts and caption tracks.
const LONG_LIVED = /^(video|audio|image|font)\/|^text\/vtt/;

/**
 * Cache-Control for one Space file.
 * - HTML: `private, no-store`. It is the document the shell frames and carries
 *   the CSP.
 * - Media, images, fonts, WebVTT: `private, max-age` of an hour, or what is
 *   left of the sig when that is less, so a cached copy never outlives the
 *   URL that fetched it.
 * - Everything else (scripts, styles, JSON, maps, wasm, unknown types):
 *   `private, no-cache`. The portal keeps one sig for the life of an open
 *   Space, so a reload inside the frame after a redeploy would otherwise get
 *   new HTML with old code. The ETag makes the revalidation a cheap 304.
 * See docs/findings/2026-12-03-space-file-streaming.md.
 */
export function spaceCacheControl(type: string, sig: string, nowMs: number = Date.now()): string {
  if (type.startsWith("text/html")) return "private, no-store";
  if (!LONG_LIVED.test(type)) return "private, no-cache";
  const exp = sigExpiresAt(sig);
  if (exp === null) return "private, no-store";
  const left = Math.floor((exp - nowMs) / 1000);
  if (left <= 0) return "private, no-store";
  return `private, max-age=${Math.min(SPACE_FILE_MAX_AGE_SECONDS, left)}`;
}

function notFound(reply: FastifyReply) {
  return reply.code(404).send({ error: "Not found" });
}

// A patch overlays an archive onto the live tree, so the merged result is
// measured again against the limits.
function measureTree(dir: string): { files: number; bytes: number } {
  const files = walkFiles(dir);
  return { files: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0) };
}

export async function registerSpaceRoutes(app: FastifyInstance): Promise<void> {
  // Raw request stream for the gzip upload (no buffering, no 1 MB bodyLimit).
  // Guarded: the jot routes register the same parsers.
  for (const ct of ["application/gzip", "application/x-gzip"]) {
    if (!app.hasContentTypeParser(ct)) {
      app.addContentTypeParser(ct, (_req, payload, done) => done(null, payload));
    }
  }

  // The SDK lives at one fixed URL that every Space hard-codes, so a long
  // max-age let a CDN (and browsers) keep serving the previous SDK for a day
  // after a deploy: Spaces then lacked new APIs such as workbench.route. It is
  // revalidated on every load instead; an unchanged SDK is a small 304.
  app.get("/s/_sdk/workbench.js", async (req, reply) => {
    setSpaceHeaders(reply, "public, no-cache");
    reply.header("etag", SDK_ETAG);
    if (etagMatches(req.headers["if-none-match"], SDK_ETAG)) return reply.code(304).send();
    reply.header("content-type", "text/javascript; charset=utf-8");
    return reply.send(SDK_SOURCE);
  });

  app.post<{ Params: { token: string } }>("/s/upload/:token", async (req, reply) => {
    const pending = await consume(req.params.token);
    if (!pending) return notFound(reply);

    // The Space may have been deleted or (after a delete) re-created by
    // someone else between mint and upload.
    const space = await getSpace(pending.name);
    if (!space) return reply.code(404).send({ error: "NOT_FOUND" });
    if (space.ownerId !== pending.owner) return reply.code(403).send({ error: "FORBIDDEN" });

    const root = spacesRoot();
    fs.mkdirSync(root, { recursive: true });
    const tmpDir = path.join(root, `${pending.name}.up-${crypto.randomBytes(4).toString("hex")}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    const discard = () => fs.rmSync(tmpDir, { recursive: true, force: true });

    if (pending.mode === "patch") {
      // Stage a copy of the live tree (none yet is fine: a patch can be the
      // first upload), drop the deleted paths, then overlay the archive, so an
      // uploaded path wins over a delete of itself.
      const live = spaceDir(pending.name);
      if (fs.existsSync(live)) fs.cpSync(live, tmpDir, { recursive: true });
      for (const d of pending.deletes ?? []) {
        const rel = safeRelPath(d);
        if (!rel) {
          discard();
          return reply.code(400).send({ error: "INVALID_PATH" });
        }
        fs.rmSync(path.join(tmpDir, rel), { recursive: true, force: true });
      }
    }

    try {
      await extractTarGzToDir(req.raw, tmpDir, { maxBytes: config.SPACES_MAX_BYTES, maxFiles: config.SPACES_MAX_FILES });
    } catch (e) {
      discard();
      if (e instanceof JotExtractError) {
        const status = e.code === "TOO_LARGE" || e.code === "TOO_MANY_FILES" ? 413 : 400;
        return reply.code(status).send({ error: e.code });
      }
      return reply.code(400).send({ error: "BAD_ARCHIVE" });
    }

    if (pending.mode === "patch") {
      const merged = measureTree(tmpDir);
      const overflow =
        merged.bytes > config.SPACES_MAX_BYTES
          ? "TOO_LARGE"
          : merged.files > config.SPACES_MAX_FILES
            ? "TOO_MANY_FILES"
            : null;
      if (overflow) {
        discard();
        return reply.code(413).send({ error: overflow });
      }
    }

    if (!fs.existsSync(path.join(tmpDir, "index.html"))) {
      discard();
      return reply.code(400).send({ error: "NO_INDEX" });
    }

    const finalDir = spaceDir(pending.name);
    try {
      // Not atomic on macOS (rename cannot replace a non-empty dir), so the old
      // tree goes first. Same brief gap as jots.
      fs.rmSync(finalDir, { recursive: true, force: true });
      fs.renameSync(tmpDir, finalDir);
    } catch (e) {
      discard();
      console.error("[spaces] commit failed:", e);
      return reply.code(500).send({ error: "DEPLOY_FAILED" });
    }
    await touchSpace(pending.name);
    return reply.code(200).send({ name: pending.name, url: `${config.PORTAL_URL}/s/${pending.name}` });
  });

  // The sig is the first segment of the wildcard tail rather than a :sig
  // param: find-my-way caps params at 100 characters, and a sig carries the
  // viewer id, whose length the server does not control.
  app.get<{ Params: { name: string; "*": string } }>("/s/:name/app/*", async (req, reply) => {
    const { name } = req.params;
    const tail = req.params["*"] ?? "";
    const slash = tail.indexOf("/");
    if (slash <= 0) return notFound(reply);
    const sig = tail.slice(0, slash);
    const rest = tail.slice(slash + 1);
    if (!isValidSpaceName(name)) return notFound(reply);
    if (!verifySig(name, sig)) return notFound(reply);

    const dir = spaceDir(name);
    if (!fs.existsSync(path.join(dir, "index.html"))) return notFound(reply);
    const filePath = resolveInside(dir, rest);
    if (!filePath) return notFound(reply);

    let target = filePath;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch {
      return notFound(reply);
    }
    if (stat.isDirectory()) {
      target = path.join(target, "index.html");
      if (!fs.existsSync(target)) return notFound(reply);
      // Without the slash, the index's relative URLs would resolve against
      // the parent. Redirect only once it is known the page would be served.
      if (!rest.endsWith("/")) {
        if (!realpathInside(dir, target)) return notFound(reply);
        setSpaceHeaders(reply);
        return reply.redirect(withTrailingSlash(req.raw.url ?? ""), 301);
      }
    }
    // resolveInside is string arithmetic; a symlink in the tree would pass it.
    // Open the real path that was checked, not the requested name.
    const real = realpathInside(dir, target);
    if (!real) return notFound(reply);
    const type = contentType(target);
    // no-store until sendFile decides on 200, 206 or 304: a 404 or 416 must
    // not be cached.
    setSpaceHeaders(reply);
    // HTML is the document that runs author script, so it carries the WebRTC
    // guard ahead of it. Always a whole 200: HTML is no-store, so ranges and
    // validators buy nothing, and they would describe the file, not the bytes sent.
    if (type.startsWith("text/html")) {
      let html: Buffer;
      try {
        // O_NOFOLLOW, as in sendFile: `real` was checked, a symlink now means the tree changed.
        const fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        try {
          html = fs.readFileSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return notFound(reply);
      }
      reply.header("content-type", type);
      return reply.send(withWebRtcGuard(html));
    }
    return sendFile(req, reply, real, { contentType: type, cacheControl: spaceCacheControl(type, sig) }) ?? notFound(reply);
  });
}
