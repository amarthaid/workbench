import type { CookieData } from "./cookie";

type StoredCookie = CookieData["cookies"][number];

/**
 * One Set-Cookie header, parsed the way a browser would for our purposes.
 * `expires` is epoch seconds, or undefined for a session cookie; `remove` is
 * true when the server asked to delete it (Max-Age <= 0 or a past Expires).
 */
export interface SetCookieUpdate {
  cookie: StoredCookie;
  remove: boolean;
}

function bare(domain: string): string {
  return domain.replace(/^\./, "").toLowerCase();
}

function domainMatch(host: string, domain: string): boolean {
  return host === domain || host.endsWith("." + domain);
}

// RFC 6265 5.1.4 default-path: the request path up to (not including) its last "/".
function defaultPath(requestUrl: URL): string {
  const p = requestUrl.pathname;
  if (!p.startsWith("/")) return "/";
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

/**
 * Parse one Set-Cookie value against the request it answered. Returns null
 * when the header is malformed, or names a Domain the request host does not
 * domain-match (a browser ignores those too).
 */
export function parseSetCookie(
  header: string,
  requestUrl: URL,
  nowSec: number = Math.floor(Date.now() / 1000)
): SetCookieUpdate | null {
  const parts = header.split(";");
  const pair = parts.shift() ?? "";
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!name) return null;

  const host = requestUrl.hostname.toLowerCase().replace(/\.$/, "");
  let domain = host; // host-only, stored without a leading dot like chromium does
  let path = defaultPath(requestUrl);
  let maxAge: number | undefined;
  let expires: number | undefined;
  let httpOnly = false;
  let secure = false;
  let sameSite: StoredCookie["sameSite"];

  for (const raw of parts) {
    const i = raw.indexOf("=");
    const key = (i < 0 ? raw : raw.slice(0, i)).trim().toLowerCase();
    const val = i < 0 ? "" : raw.slice(i + 1).trim();
    if (key === "domain" && val) {
      const d = bare(val);
      if (!d || !domainMatch(host, d)) return null;
      domain = "." + d;
    } else if (key === "path" && val.startsWith("/")) {
      path = val;
    } else if (key === "max-age" && /^-?\d+$/.test(val)) {
      maxAge = parseInt(val, 10);
    } else if (key === "expires" && val) {
      const ms = Date.parse(val);
      if (!Number.isNaN(ms)) expires = Math.floor(ms / 1000);
    } else if (key === "httponly") {
      httpOnly = true;
    } else if (key === "secure") {
      secure = true;
    } else if (key === "samesite") {
      const v = val.toLowerCase();
      sameSite = v === "strict" ? "Strict" : v === "lax" ? "Lax" : v === "none" ? "None" : undefined;
    }
  }

  // Max-Age wins over Expires (RFC 6265 5.3 step 3).
  let at: number | undefined;
  let remove = false;
  if (maxAge !== undefined) {
    if (maxAge <= 0) remove = true;
    else at = nowSec + maxAge;
  } else if (expires !== undefined) {
    if (expires <= nowSec) remove = true;
    else at = expires;
  }

  return {
    cookie: { name, value, domain, path, expires: at, httpOnly, secure, sameSite },
    remove,
  };
}

// RFC 6265 5.1.4 path-match: the paths are equal, or the cookie path is a
// prefix of the request path ending at a "/" boundary.
export function pathMatch(requestPath: string, cookiePath: string): boolean {
  const cp = cookiePath || "/";
  if (requestPath === cp) return true;
  if (!requestPath.startsWith(cp)) return false;
  return cp.endsWith("/") || requestPath.charAt(cp.length) === "/";
}

/**
 * The Cookie header for one request (RFC 6265 5.4): live cookies whose domain
 * is the host or a parent of it and whose path matches the request path,
 * longer paths first, then in stored order (a replaced cookie keeps its
 * place, as its creation time does in a browser). So a cookie set for
 * /api/session (a Set-Cookie without Path) is never sent to /api/x, and on a
 * path where it and an older Path=/ cookie of the same name both match, it
 * goes first, where servers read it.
 */
export function buildCookieHeader(data: CookieData, targetHost: string, requestPath: string = "/"): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const reqPath = requestPath.startsWith("/") ? requestPath : "/";
  return data.cookies
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => !c.expires || c.expires >= nowSec)
    .filter(({ c }) => {
      const cd = c.domain.replace(/^\./, "").toLowerCase();
      return targetHost === cd || targetHost.endsWith("." + cd);
    })
    .filter(({ c }) => pathMatch(reqPath, c.path || "/"))
    .sort((a, b) => (b.c.path || "/").length - (a.c.path || "/").length || a.i - b.i)
    .map(({ c }) => `${c.name}=${c.value}`)
    .join("; ");
}

/** Same rule as sending and capture: the cookie's domain is an allowed host or under one. */
export function cookieDomainAllowed(domain: string, allowed: string[]): boolean {
  const d = bare(domain);
  return allowed.map(bare).some((a) => domainMatch(d, a));
}

// The leading dot (host-only vs domain cookie) is not part of the key: the
// header builder sends both forms to the same host, so keeping two copies of
// one name would replay a stale value beside the fresh one.
function keyOf(c: { name: string; domain: string; path: string }): string {
  return `${c.name}\u0000${bare(c.domain)}\u0000${c.path}`;
}

function sameCookie(a: StoredCookie, b: StoredCookie): boolean {
  return (
    a.value === b.value &&
    a.domain === b.domain &&
    a.expires === b.expires &&
    !!a.httpOnly === !!b.httpOnly &&
    !!a.secure === !!b.secure &&
    a.sameSite === b.sameSite
  );
}

/**
 * Merge updates into a cookie list by name + domain + path. Unrelated cookies
 * are kept as they are. Returns the new list and whether anything changed.
 */
export function mergeCookies(
  existing: StoredCookie[],
  updates: SetCookieUpdate[]
): { cookies: StoredCookie[]; changed: boolean } {
  const out = existing.slice();
  let changed = false;
  for (const u of updates) {
    const k = keyOf(u.cookie);
    const idx = out.findIndex((c) => keyOf(c) === k);
    if (u.remove) {
      if (idx >= 0) {
        out.splice(idx, 1);
        changed = true;
      }
      continue;
    }
    if (idx < 0) {
      out.push(u.cookie);
      changed = true;
    } else if (!sameCookie(out[idx], u.cookie)) {
      out[idx] = u.cookie;
      changed = true;
    }
  }
  return { cookies: out, changed };
}

/** Every Set-Cookie header of a response (empty when the runtime cannot split them). */
export function setCookieHeaders(res: Response): string[] {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof h.getSetCookie === "function") return h.getSetCookie();
  return [];
}

/** Parse a response's Set-Cookie headers, keeping only cookies for allowed hosts. */
export function allowedUpdates(res: Response, requestUrl: string, allowed: string[]): SetCookieUpdate[] {
  const headers = setCookieHeaders(res);
  if (!headers.length) return [];
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return [];
  }
  const out: SetCookieUpdate[] = [];
  for (const h of headers) {
    const u = parseSetCookie(h, url);
    if (u && cookieDomainAllowed(u.cookie.domain, allowed)) out.push(u);
  }
  return out;
}
