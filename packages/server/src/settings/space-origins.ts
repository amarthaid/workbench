// Admin-managed trusted origins for Spaces. Each entry is an https origin
// (optionally with a path prefix) and the uses it is trusted for. The list is
// instance-wide: see docs/findings/2026-12-03-space-trusted-origins.md.
//
// An entry ends up inside a Content-Security-Policy header value, so the
// validator is deliberately a whitelist of characters, not a blacklist of
// dangerous ones: a space, `;`, `,`, a quote or a control character in an entry
// would let it add or alter directives, and none of them can pass.

import { domainToASCII } from "node:url";
import { isIP } from "node:net";

// `embed` and `link` add nothing to the Space CSP: the portal plays embeds and
// opens links itself, so the list is read by the portal through
// GET /api/spaces/embed-origins. `media` and `code` open CSP directives.
export type SpaceOriginUse = "embed" | "media" | "code" | "link";

export interface SpaceOrigin {
  origin: string;
  uses: SpaceOriginUse[];
  added_by: string | null;
  added_at: number | null;
}

export const SPACE_ORIGIN_USES: readonly SpaceOriginUse[] = ["embed", "media", "code", "link"];
export const MAX_SPACE_ORIGINS = 100;
export const MAX_SPACE_ORIGIN_LENGTH = 200;

// Letters, digits and the punctuation a hostname, port or URL path needs.
// Everything else (space, `;` `,` quotes, `*`, `?`, `#`, `\`, brackets,
// control characters, non-ASCII) is refused before any parsing.
const ALLOWED_CHARS = /^[A-Za-z0-9._~:/@%+-]+$/;

export type OriginResult = { ok: true; origin: string } | { ok: false; reason: string };

function describeChar(c: string): string {
  const code = c.codePointAt(0) ?? 0;
  if (code < 0x20 || code === 0x7f) return `control character U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
  if (c === " ") return "a space";
  return `"${c}"`;
}

/**
 * Canonical form of one trusted origin, or the reason it is refused. The
 * result is lowercase host, no default port, no trailing dot, and either a bare
 * origin or an origin plus a path that starts with `/`. A bare `/` path is
 * dropped: in CSP `https://host/` matches only the root document, never the
 * host's other files, so keeping it would trust nothing useful.
 */
export function normaliseSpaceOrigin(raw: unknown): OriginResult {
  if (typeof raw !== "string") return { ok: false, reason: "must be a string" };
  if (!raw) return { ok: false, reason: "is empty" };
  if (raw.length > MAX_SPACE_ORIGIN_LENGTH) {
    return { ok: false, reason: `is longer than ${MAX_SPACE_ORIGIN_LENGTH} characters` };
  }
  if (raw.includes("*")) return { ok: false, reason: "wildcards are not allowed" };
  if (raw.includes("?") || raw.includes("#")) return { ok: false, reason: "query strings and fragments are not allowed" };
  if (raw.includes("[")) return { ok: false, reason: "IP addresses are not allowed" };
  if (!ALLOWED_CHARS.test(raw)) {
    const bad = [...raw].find((c) => !/[A-Za-z0-9._~:/@%+-]/.test(c)) ?? "?";
    return { ok: false, reason: `contains ${describeChar(bad)}, which is not allowed` };
  }

  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/.exec(raw);
  if (!m) return { ok: false, reason: "must start with https://" };
  if (m[1]!.toLowerCase() !== "https") return { ok: false, reason: "only https origins are allowed" };
  const rest = m[2]!;
  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  let path = slash === -1 ? "" : rest.slice(slash);

  if (authority.includes("@")) return { ok: false, reason: "credentials in the URL are not allowed" };
  const colon = authority.indexOf(":");
  let host = colon === -1 ? authority : authority.slice(0, colon);
  const port = colon === -1 ? "" : authority.slice(colon + 1);
  if (port !== "") {
    if (!/^[0-9]{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
      return { ok: false, reason: "has an invalid port" };
    }
  } else if (colon !== -1) {
    return { ok: false, reason: "has an empty port" };
  }

  host = host.toLowerCase().replace(/\.+$/, "");
  if (!host) return { ok: false, reason: "has no host" };
  if (isIP(host) || /^[0-9.]+$/.test(host) || /^0x/i.test(host)) {
    return { ok: false, reason: "IP addresses are not allowed" };
  }
  const ascii = domainToASCII(host);
  if (!ascii || ascii.length > 253) return { ok: false, reason: "is not a valid hostname" };
  const labels = ascii.split(".");
  if (labels.length < 2) return { ok: false, reason: "host needs at least two labels (no localhost or single-label hosts)" };
  if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) {
    return { ok: false, reason: "is not a valid hostname" };
  }
  if (/^[0-9]+$/.test(labels[labels.length - 1]!)) return { ok: false, reason: "IP addresses are not allowed" };
  if (ascii === "localhost" || ascii.endsWith(".localhost")) {
    return { ok: false, reason: "localhost is not allowed" };
  }

  if (path === "/") path = "";
  if (path) {
    if (path.split("/").some((seg) => seg === "." || seg === "..")) {
      return { ok: false, reason: 'path must not contain "." or ".." segments' };
    }
  }
  const hostPort = port && port !== "443" ? `${ascii}:${Number(port)}` : ascii;
  return { ok: true, origin: `https://${hostPort}${path}` };
}

export type UsesResult = { ok: true; uses: SpaceOriginUse[] } | { ok: false; reason: string };

/** Valid, de-duplicated uses in canonical order, or the reason they are refused. */
export function normaliseSpaceOriginUses(raw: unknown): UsesResult {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, reason: "needs at least one use" };
  for (const u of raw) {
    if (typeof u !== "string" || !SPACE_ORIGIN_USES.includes(u as SpaceOriginUse)) {
      return { ok: false, reason: `has an unknown use (allowed: ${SPACE_ORIGIN_USES.join(", ")})` };
    }
  }
  return { ok: true, uses: SPACE_ORIGIN_USES.filter((u) => raw.includes(u)) };
}

export type OriginsInputResult =
  | { ok: true; entries: { origin: string; uses: SpaceOriginUse[] }[] }
  | { ok: false; error: "invalid_body" | "invalid_origins"; message: string };

function shown(v: unknown): string {
  return typeof v === "string" ? JSON.stringify(v.slice(0, 80)) : "(not a string)";
}

/** Validate a whole submitted list: `[{ origin, uses }]`. First problem wins. */
export function normaliseSpaceOriginsInput(raw: unknown): OriginsInputResult {
  if (!Array.isArray(raw)) return { ok: false, error: "invalid_body", message: "origins must be a list" };
  if (raw.length > MAX_SPACE_ORIGINS) {
    return { ok: false, error: "invalid_origins", message: `at most ${MAX_SPACE_ORIGINS} origins are allowed` };
  }
  const seen = new Set<string>();
  const entries: { origin: string; uses: SpaceOriginUse[] }[] = [];
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: "invalid_body", message: `entry ${i + 1} must be an object with origin and uses` };
    }
    const { origin, uses } = item as { origin?: unknown; uses?: unknown };
    const o = normaliseSpaceOrigin(origin);
    if (!o.ok) return { ok: false, error: "invalid_origins", message: `entry ${i + 1} ${shown(origin)}: ${o.reason}` };
    const u = normaliseSpaceOriginUses(uses);
    if (!u.ok) return { ok: false, error: "invalid_origins", message: `entry ${i + 1} ${o.origin}: ${u.reason}` };
    if (seen.has(o.origin)) {
      return { ok: false, error: "invalid_origins", message: `entry ${i + 1} ${o.origin}: is listed more than once` };
    }
    seen.add(o.origin);
    entries.push({ origin: o.origin, uses: u.uses });
  }
  return { ok: true, entries };
}

/**
 * Parse the stored value tolerantly. Every entry is re-validated, so a row
 * edited by hand can never put an unsafe string into a header: a bad entry is
 * dropped, the rest are kept.
 */
export function parseSpaceOrigins(v: unknown): SpaceOrigin[] {
  if (!Array.isArray(v)) return [];
  const out: SpaceOrigin[] = [];
  const seen = new Set<string>();
  for (const item of v.slice(0, MAX_SPACE_ORIGINS)) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const o = normaliseSpaceOrigin(e.origin);
    const u = normaliseSpaceOriginUses(e.uses);
    if (!o.ok || !u.ok || o.origin !== e.origin || seen.has(o.origin)) continue;
    seen.add(o.origin);
    out.push({
      origin: o.origin,
      uses: u.uses,
      added_by: typeof e.added_by === "string" ? e.added_by : null,
      added_at: typeof e.added_at === "number" && Number.isFinite(e.added_at) ? e.added_at : null,
    });
  }
  return out;
}
