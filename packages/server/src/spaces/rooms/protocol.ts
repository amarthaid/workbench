// Pure helpers for Space rooms: what a namespace, a presence state, a message
// and a display name may be, and how ids and keys are derived. Spec:
// docs/superpowers/specs/2026-12-22-space-rooms-design.md. Everything a peer
// sends is checked here before it is stamped and relayed, so a page can only
// ever hand other viewers plain JSON within the limits.
import crypto from "node:crypto";
import { config } from "../../config";

/** The namespace the SDK uses for `workbench.room()` with no argument. */
export const WHOLE_SPACE = "*";

export const NS_MAX = 256;
export const MAX_DEPTH = 8;
export const PRESENCE_MAX_BYTES = 1024;
export const MESSAGE_MAX_BYTES = 4096;
export const NAME_MAX = 32;

export type RoomErrorCode =
  | "INVALID_DATA"
  | "TOO_LARGE"
  | "NOT_VISIBLE"
  | "ROOM_LIMIT"
  | "ROOM_FULL"
  | "RATE_LIMITED"
  | "ROOM_UNAVAILABLE"
  | "ROOM_NOT_DECLARED";

export class RoomError extends Error {
  constructor(
    readonly code: RoomErrorCode,
    message: string,
    readonly status = 400,
    readonly retryAfterMs?: number
  ) {
    super(message);
  }
}

const invalid = (message: string) => new RoomError("INVALID_DATA", message);

// Cc: C0/C1 controls and DEL.
const CONTROL = /\p{Cc}/u;
// Names also refuse format characters (bidi overrides and isolates, zero-width
// joiners and spaces) and line/paragraph separators: a name must read as what
// it is, so "Ana" cannot render as someone else's text.
const NAME_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function checkNamespace(ns: unknown): string {
  if (typeof ns !== "string" || ns.length < 1 || ns.length > NS_MAX) {
    throw invalid(`A room namespace is 1 to ${NS_MAX} characters.`);
  }
  if (CONTROL.test(ns)) throw invalid("A room namespace cannot contain control characters.");
  return ns;
}

/** Throws unless `value` is plain JSON (no undefined, functions, non-finite numbers or class instances) at most MAX_DEPTH deep. */
function walk(value: unknown, depth: number): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalid("Numbers must be finite.");
    return;
  }
  if (typeof value !== "object") throw invalid("Only JSON values can be sent.");
  if (depth >= MAX_DEPTH) throw invalid(`Nested at most ${MAX_DEPTH} levels deep.`);
  if (Array.isArray(value)) {
    for (const v of value) walk(v, depth + 1);
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw invalid("Only plain objects can be sent.");
  for (const v of Object.values(value as Record<string, unknown>)) walk(v, depth + 1);
}

/**
 * The JSON text of `value`, after checking it is plain JSON, at most
 * MAX_DEPTH levels deep and `maxBytes` UTF-8 bytes. Shape is checked before
 * size, so a too-deep value is INVALID_DATA whatever its size.
 */
export function checkJson(value: unknown, maxBytes: number, opts: { plainObject?: boolean } = {}): string {
  if (opts.plainObject && (value === null || typeof value !== "object" || Array.isArray(value))) {
    throw invalid("Presence must be an object.");
  }
  walk(value, 0);
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new RoomError("TOO_LARGE", `At most ${maxBytes} bytes of JSON.`, 413);
  }
  return text;
}

/**
 * Shallow merge: each top-level key of `patch` replaces the stored one (nested
 * objects whole), a null value deletes it, a null patch clears everything.
 * Built with Object.fromEntries, so a `__proto__` key from JSON.parse stays an
 * ordinary key instead of setting the prototype.
 */
export function mergePresence(prev: Record<string, unknown>, patch: Record<string, unknown> | null): Record<string, unknown> {
  if (patch === null) return {};
  const out = new Map<string, unknown>(Object.entries(prev));
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) out.delete(k);
    else out.set(k, v);
  }
  return Object.fromEntries(out);
}

export function checkDisplayName(name: unknown): string {
  if (typeof name !== "string") throw invalid("A display name is text.");
  const n = name.normalize("NFC").trim();
  const length = [...n].length;
  if (length < 1 || length > NAME_MAX) throw invalid(`A display name is 1 to ${NAME_MAX} characters.`);
  if (NAME_FORBIDDEN.test(n)) throw invalid("A display name cannot contain control, bidi or invisible characters.");
  return n;
}

/** `base`, or `base (2)`, `base (3)` ... when another person already shows it. */
export function dedupeName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base} (${i})`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * The room's key in the bus. A Space has no id column, so its name plus
 * created_at stands for the generation: a Space deleted and re-created under
 * the same name gets new keys. Hashed so any namespace is safe in a key and
 * document ids stay out of keys and logs.
 */
export function roomKey(space: { name: string; createdAt: number }, ns: string): string {
  return crypto.createHash("sha256").update(`${space.name}\n${space.createdAt}\n${ns}`).digest("hex").slice(0, 32);
}

/** An opaque id per user per Space: stable within the Space (two tabs merge into one avatar), different across Spaces, never the email. */
export function peerId(userId: string, space: { name: string; createdAt: number }): string {
  const mac = crypto
    .createHmac("sha256", config.SESSION_SECRET)
    .update(`room-peer\n${userId}\n${space.name}\n${space.createdAt}`)
    .digest("base64url");
  return `p_${mac.slice(0, 16)}`;
}

/** A tab's connection handle. Not a credential: every use checks it belongs to the session user. */
export function newConnId(): string {
  return `c_${crypto.randomBytes(12).toString("base64url")}`;
}
