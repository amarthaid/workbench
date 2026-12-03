// Instance-origin checks shared by OAuth (plugin-oauth.ts) and cookie auth
// (cookie-instance.ts). Moved here from plugin-oauth.ts, which re-exports them.

import { BlockList, isIP } from "node:net";

// Addresses a server-side request must not reach for a user-chosen host:
// this host, private networks, link-local (cloud metadata), CGNAT, documentation
// and benchmark ranges, multicast and reserved. IPv4-mapped (::ffff:0:0/96),
// NAT64 (64:ff9b::/96) and 6to4 (2002::/16) addresses carry an IPv4 address and
// are judged by it.
const privateV4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], // this network
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // CGNAT (RFC 6598)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // RFC 1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  privateV4.addSubnet(net, bits, "ipv4");
}
const privateV6 = new BlockList();
for (const [net, bits] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["64:ff9b:1::", 48], // local-use NAT64 (RFC 8215)
  ["100::", 64], // discard
  ["2001::", 23], // IETF protocol assignments (Teredo, benchmarking, ORCHID)
  ["2001:db8::", 32], // documentation
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
] as const) {
  privateV6.addSubnet(net, bits, "ipv6");
}

/** Expand an IPv6 text address to its eight 16-bit groups, or null. */
function v6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const pct = s.indexOf("%");
  if (pct >= 0) s = s.slice(0, pct);
  // A trailing dotted IPv4 becomes two groups.
  const dotted = s.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted) {
    const o = dotted.slice(2).map(Number);
    if (o.some((n) => n > 255)) return null;
    s = `${dotted[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part ? part.split(":").map((g) => parseInt(g, 16)) : []);
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(Math.max(fill, 0)).fill(0), ...tail];
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

function v4FromGroups(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * True for an IP address (no brackets) that is not a public unicast address:
 * see the ranges above. Anything that is not an IP address is false.
 */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return privateV4.check(ip, "ipv4");
  if (kind !== 6) return false;
  const g = v6Groups(ip);
  if (!g) return true; // unparsable: refuse
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0)) {
    if (g[5] === 0 && g[6] === 0 && g[7] <= 1) return true; // :: and ::1
    return privateV4.check(v4FromGroups(g[6], g[7]), "ipv4");
  }
  // NAT64 well-known prefix 64:ff9b::/96 carries the IPv4 address in the last 32 bits.
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return privateV4.check(v4FromGroups(g[6], g[7]), "ipv4");
  }
  // 6to4 2002:AABB:CCDD::/48 carries AA.BB.CC.DD.
  if (g[0] === 0x2002) return privateV4.check(v4FromGroups(g[1], g[2]), "ipv4");
  const canonical = g.map((x) => x.toString(16)).join(":");
  return privateV6.check(canonical, "ipv6");
}

/**
 * Block obvious SSRF targets given as IP literals or loopback names. This is a
 * literal-only check (no DNS): a name is judged by what it resolves to where
 * it matters (validateCookieInstance), and the OAuth instance allowlist is the
 * primary control there. Rejecting these outright stops the dumbest mistakes
 * even for an allowlisted-but-misconfigured deployment.
 */
export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  const bare = h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
  if (isIP(bare)) return isPrivateAddress(bare);
  // Non-canonical IPv4 forms a URL parser would turn into an address
  // (WHATWG URL already canonicalises these, but a raw host may not be).
  if (/^[0-9.]+$/.test(h) || /^0x[0-9a-f.x]+$/i.test(h)) return true;
  return false;
}

/**
 * Normalize a user-supplied instance URL to a bare origin (scheme + host[:port]),
 * dropping any path/query/fragment and one trailing dot of the host. Returns
 * null if invalid or unsafe.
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
  // `host.example.com.` (fully qualified) is the same host: one trailing dot
  // is dropped so both spellings give one origin (one account per host, the
  // ctx.http origin check, the allowlist).
  const host = u.hostname.replace(/\.$/, "");
  if (!host) return null;
  if (host !== u.hostname) u.hostname = host;
  if (isPrivateHost(u.hostname)) return null;
  return u.origin;
}
