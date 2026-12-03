// Checks for what a Space hands the shell about routes and links. Pure: no
// DOM, no network. The shell validates everything here itself and never
// trusts the Space; it stores a route in the portal's hash and hands it back,
// and never interprets it beyond that.

export const MAX_ROUTE = 1000;
export const MAX_TITLE = 200;
export const MAX_LINK_URL = 2048;

const CONTROL = /[\u0000-\u001f\u007f]/;
const CONTROL_ALL = /[\u0000-\u001f\u007f]/g;

/** A route as the Space may hold it: text, printable, at most 1000 characters, starting with "/". */
export function normalizeRoute(input: unknown): string | null {
  if (typeof input !== "string" || CONTROL.test(input)) return null;
  const route = input.startsWith("/") ? input : `/${input}`;
  return route.length > MAX_ROUTE ? null : route;
}

// Characters a URL fragment cannot carry as they are (the WHATWG fragment
// percent-encode set) plus "%" itself, so a literal "%xx" in a route survives
// the trip, and anything outside ASCII, so the address reads the same in
// every browser. Everything else is written as it is.
const FRAGMENT_UNSAFE = /[% "<>`]|[^\u0000-\u007f]/gu;

/** "#" plus the route, encoded only where a fragment needs it. `routeFromHash` gives the route back exactly. */
export function routeToHash(route: string): string {
  return `#${route.replace(FRAGMENT_UNSAFE, (ch) => encodeURIComponent(ch))}`;
}

/** The route in a portal hash (as `location.hash` gives it). Anything unusable reads as "/". */
export function routeFromHash(hash: string): string {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (raw === "") return "/";
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // A hand-edited address with a broken escape: keep what is there.
    decoded = raw;
  }
  return normalizeRoute(decoded) ?? "/";
}

/** A tab title from a Space: at most 200 characters, control characters dropped. */
export function cleanTitle(input: unknown): string | null {
  if (typeof input !== "string" || input.length > MAX_TITLE) return null;
  return input.replace(CONTROL_ALL, "").trim();
}

/** An https URL with no credentials and the default port, or null. */
export function parseSafeHttps(input: string): URL | null {
  if (typeof input !== "string" || CONTROL.test(input)) return null;
  const raw = input.trim();
  if (!/^https:\/\//i.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port || !u.hostname) return null;
  return u;
}

/**
 * Whether an admin list (trusted origins with one use) covers a URL: exact
 * host (no subdomains) and, when the entry has a path, a path prefix.
 */
export function matchesOrigins(url: string, origins: string[]): boolean {
  const target = parseSafeHttps(url);
  if (!target) return false;
  for (const entry of origins) {
    const o = parseSafeHttps(entry);
    if (!o || o.hostname.toLowerCase() !== target.hostname.toLowerCase()) continue;
    if (o.pathname === "/" || target.pathname.startsWith(o.pathname)) return true;
  }
  return false;
}

export type LinkTarget =
  /** A page of this workbench: path, search and hash, ready for the router. */
  | { kind: "workbench"; path: string }
  /** Another site: the normalised https URL and its host. */
  | { kind: "outside"; url: string; host: string };

/**
 * A workbench link is a path starting with "/" (not "//") or an absolute URL
 * on the portal's own origin. An outside link is https with no credentials and
 * no port. Anything else (other schemes, "//host", "/\host", a bare relative
 * path, control characters) is null.
 */
export function classifyLink(input: string, portalOrigin: string): LinkTarget | null {
  if (typeof input !== "string" || input.length < 1 || input.length > MAX_LINK_URL || CONTROL.test(input)) return null;
  const portal = new URL(portalOrigin).origin;
  const isPath = input.startsWith("/");
  if (isPath || input.toLowerCase().startsWith(`${portal.toLowerCase()}/`) || input.toLowerCase() === portal.toLowerCase()) {
    let u: URL;
    try {
      u = new URL(input, portal);
    } catch {
      return null;
    }
    // "//host" and "/\host" resolve to another origin: not a path at all.
    if (u.origin === portal && !u.username && !u.password) {
      return { kind: "workbench", path: `${u.pathname}${u.search}${u.hash}` };
    }
    return null;
  }
  const u = parseSafeHttps(input);
  if (!u) return null;
  if (u.origin === portal) return { kind: "workbench", path: `${u.pathname}${u.search}${u.hash}` };
  return { kind: "outside", url: u.href, host: u.hostname.toLowerCase() };
}

/** Shortens a long value by cutting its middle, keeping both ends readable. */
export function truncateMiddle(value: string, max: number): string {
  if (value.length <= max) return value;
  const keep = max - 3;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${value.slice(0, head)}...${value.slice(value.length - tail)}`;
}
