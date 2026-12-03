// Instance-origin checks shared by OAuth (plugin-oauth.ts) and cookie auth
// (cookie-instance.ts). Moved here from plugin-oauth.ts, which re-exports them.

/**
 * Block obvious SSRF targets given as IP literals or loopback names. This is a
 * literal-only check (no DNS); the real containment is the host allowlist in
 * isInstanceAllowed — but rejecting these outright stops the dumbest mistakes
 * even for an allowlisted-but-misconfigured deployment.
 */
function isPrivateIpv4(a: number, b: number): boolean {
  if (a === 0 || a === 127 || a === 10) return true; // this-host, loopback, RFC1918
  if (a === 169 && b === 254) return true; // link-local (incl. cloud metadata 169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  return false;
}

export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "[::1]" || h === "::1") return true;
  // The IPv6 unspecified address (RFC 4291 §2.5.2) and its fully-expanded
  // form. Not loopback on the wire, but Linux (and most stacks) treats a
  // connect() to :: the same as connect() to ::1/127.0.0.1 — it resolves to
  // the local host. Caught this check before: isBlockedIp reuses these same
  // literals, normalizeBaseUrl's URL parser preserves "[::]" unchanged, and
  // production deliberately blocks loopback for exactly this reason (reach
  // the server's own CDP/admin/metrics), so this one slipped through as
  // "public".
  if (h === "::" || h === "[::]" || h === "0:0:0:0:0:0:0:0" || h === "[0:0:0:0:0:0:0:0]") return true;
  // IPv6 loopback / unique-local (fc00::/7) / link-local (fe80::/10).
  if (h.startsWith("[::1") || h.startsWith("[fc") || h.startsWith("[fd") || h.startsWith("[fe8") || h.startsWith("[fe9") || h.startsWith("[fea") || h.startsWith("[feb")) return true;
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) return isPrivateIpv4(Number(ipv4[1]), Number(ipv4[2]));
  // IPv4-mapped IPv6: [::ffff:a.b.c.d] (dotted) or [::ffff:aaaa:bbbb] (hex) —
  // e.g. [::ffff:a9fe:a9fe] is 169.254.169.254 and must not slip through.
  const mapped = h.match(/^\[::ffff:(?:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})|([0-9a-f]{1,4}):([0-9a-f]{1,4}))\]$/);
  if (mapped) {
    if (mapped[1] !== undefined) return isPrivateIpv4(Number(mapped[1]), Number(mapped[2]));
    // Hex form: each 4-digit group is two octets (::ffff:xxyy:zzww → a.b.c.d
    // = xx.yy.zz.ww). Only the first two octets matter for the private check.
    const hi = parseInt(mapped[5], 16);
    return isPrivateIpv4(hi >> 8, hi & 0xff);
  }
  return false;
}

/**
 * Normalize a user-supplied instance URL to a bare origin (scheme + host[:port]),
 * dropping any path/query/fragment. Returns null if invalid or unsafe.
 *
 * The OAuth token-exchange POST sends the (shared) client secret to this origin,
 * so we are strict: https only — no plaintext secret on the wire; no userinfo —
 * a `user:pass@host` URL is a classic open-redirect/credential trick; and no
 * private/loopback literals (defense-in-depth against SSRF; the allowlist is the
 * primary control).
 */
export function normalizeInstanceUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (isPrivateHost(u.hostname)) return null;
  return u.origin;
}
