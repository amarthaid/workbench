import { lookup } from "node:dns/promises";
import type { CookieConfig, ReconnectStep } from "@a-workbench/shared";
import { normalizeInstanceUrl, isPrivateAddress } from "./instance-url";
import { isBlockedAgentRequest } from "./agent-net-guard";
import { isBrowserHostBlocked } from "../settings/instance-settings";

// Per-connection instance for cookie integrations (one Grafana per
// environment, each its own account). The manifest's cookie fields describe
// the default instance; a connection that stored config.instanceUrl gets the
// same fields with the host and origin swapped. Every place that reads cookie
// auth fields goes through resolveCookieAuth, so the swap is decided once.
// See docs/findings/2026-12-03-cookie-instance-multi-account.md.

/** The instance origin stored on a connection's config (JSON text or parsed), if any. */
export function instanceUrlFromConfig(config: string | Record<string, unknown> | null | undefined): string | undefined {
  if (!config) return undefined;
  let cfg: unknown = config;
  if (typeof config === "string") {
    try {
      cfg = JSON.parse(config);
    } catch {
      return undefined;
    }
  }
  const v = cfg && typeof cfg === "object" ? (cfg as Record<string, unknown>).instanceUrl : undefined;
  return typeof v === "string" && v ? v : undefined;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The cookie auth a connection actually uses. Without `instance` in the
 * manifest, or without an instance URL on the connection, `auth` is returned
 * unchanged (the object itself), so existing cookie plugins behave as before.
 *
 * With both:
 * - targetDomain and cookieDomains become the instance host;
 * - loginUrl and absolute reconnect goto/waitUrl URLs on the manifest's
 *   default host get the instance origin (path and query kept);
 * - goto/waitUrl paths starting with "/" resolve against the instance origin;
 * - session (probe path is relative to targetDomain already) and
 *   reconnect.allowHosts (the identity provider) are unchanged.
 */
export function resolveCookieAuth(auth: CookieConfig, instanceUrl?: string | null): CookieConfig {
  if (!auth.instance || !instanceUrl) return auth;
  const origin = normalizeInstanceUrl(instanceUrl);
  if (!origin) return auth;
  const host = new URL(origin).hostname.toLowerCase();
  const defaultHost = hostOf(auth.instance.default) ?? auth.targetDomain.toLowerCase();

  const swap = (url: string): string => {
    if (url.startsWith("/") && !url.startsWith("//")) return `${origin}${url}`;
    if (!/^https?:\/\//i.test(url)) return url;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return url;
    }
    if (u.hostname.toLowerCase() !== defaultHost) return url;
    return `${origin}${u.pathname}${u.search}${u.hash}`;
  };

  const out: CookieConfig = {
    ...auth,
    loginUrl: swap(auth.loginUrl),
    targetDomain: host,
    cookieDomains: [host],
  };
  if (auth.reconnect) {
    out.reconnect = {
      ...auth.reconnect,
      steps: auth.reconnect.steps.map((step): ReconnectStep => {
        if ("goto" in step && step.goto !== "loginUrl") return { ...step, goto: swap(step.goto) };
        if ("waitUrl" in step) return { ...step, waitUrl: swap(step.waitUrl) };
        return step;
      }),
    };
  }
  return out;
}

/**
 * The origin (scheme, host and port) a connection talks to: its instance,
 * else the manifest default instance, else the loginUrl's origin when that is
 * on targetDomain, else https://targetDomain. Unlike targetDomain (a host, for
 * cookie matching) this keeps a non-default port, so session.refresh and the
 * reconnect probe reach https://host:8443 and not https://host.
 */
export function cookieOrigin(auth: CookieConfig, instanceUrl?: string | null): string {
  const target = auth.targetDomain.replace(/^\./, "").toLowerCase();
  if (auth.instance) {
    const chosen = instanceUrl ? normalizeInstanceUrl(instanceUrl) : null;
    if (chosen) return chosen;
    const def = normalizeInstanceUrl(auth.instance.default);
    if (def && new URL(def).hostname.toLowerCase() === target) return def;
  }
  try {
    const u = new URL(auth.loginUrl);
    if (u.protocol === "https:" && u.hostname.toLowerCase() === target) return u.origin;
  } catch {
    /* fall through */
  }
  return `https://${target}`;
}

/** The origin a connection talks to, from its stored config (see cookieOrigin). */
export function connectionOrigin(auth: CookieConfig, config: string | Record<string, unknown> | null | undefined): string {
  return cookieOrigin(auth, instanceUrlFromConfig(config));
}

/** The host (no port) a connection's cookies belong to: one account per host. */
export function connectionHost(auth: CookieConfig, config: string | Record<string, unknown> | null | undefined): string {
  return resolveCookieAuth(auth, instanceUrlFromConfig(config)).targetDomain.replace(/^\./, "").toLowerCase();
}

function envVarPrefix(integration: string): string {
  return integration.replace(/-/g, "_").toUpperCase();
}

/** Test seams: the DNS-backed agent guard, and the resolver for the private-address check. */
export const __deps = {
  isBlockedRequest: (url: string): Promise<boolean> => isBlockedAgentRequest(url),
  async lookupAll(host: string): Promise<string[]> {
    const res = await lookup(host, { all: true, verbatim: true });
    return res.map((r) => r.address);
  },
};

/**
 * Why a request to an instance may not go. INSTANCE_NOT_ALLOWED is policy
 * (shape, allowlist, blocklist, private address, a name that does not exist).
 * INSTANCE_DNS_UNAVAILABLE is a lookup that failed for another reason
 * (EAI_AGAIN, a timeout): nothing is known about the host, so the caller may
 * retry and must not treat it as a verdict.
 */
export type InstanceRefusal = { code: "INSTANCE_NOT_ALLOWED" | "INSTANCE_DNS_UNAVAILABLE"; error: string };

export type InstanceCheck =
  | { ok: true; origin: string; vouched: boolean }
  | { ok: false; error: string; code?: InstanceRefusal["code"] };

function invalidShape(integration: string): string {
  const prefix = envVarPrefix(integration);
  return `Invalid instance URL for ${integration}: use an https origin by name, without credentials. A host on an internal network must be listed in ${prefix}_ALLOWED_INSTANCES.`;
}

/**
 * The checks that need no network, applied at connect time and again before
 * every server-side request to a stored instance (ctx.http, session.refresh,
 * the reconnect probe), so an allowlist or blocklist change applies to rows
 * stored before it:
 * - shape (normalizeInstanceUrl: https, no userinfo, no private literal);
 * - <PREFIX>_ALLOWED_INSTANCES set: listed or the manifest default;
 * - the admin browser blocklist.
 * `vouched` is true for the manifest default and listed origins: an admin
 * chose them, so they skip the private-address check (that is how an
 * internal instance is used).
 */
export function checkCookieInstanceSync(integration: string, auth: CookieConfig, raw: string): InstanceCheck {
  const origin = normalizeInstanceUrl(raw);
  if (!origin) return { ok: false, error: invalidShape(integration) };
  const defaultOrigin = auth.instance ? normalizeInstanceUrl(auth.instance.default) : null;
  const env = process.env[`${envVarPrefix(integration)}_ALLOWED_INSTANCES`];
  const listed = (env ?? "")
    .split(",")
    .map((s) => (s.trim() ? normalizeInstanceUrl(s) : null))
    .filter((o): o is string => Boolean(o));
  const vouched = origin === defaultOrigin || listed.includes(origin);
  if (env && env.trim() && !vouched) {
    return {
      ok: false,
      error: `Instance not allowed for ${integration}: ${origin}. Add it to ${envVarPrefix(integration)}_ALLOWED_INSTANCES.`,
    };
  }
  const host = new URL(origin).hostname.toLowerCase();
  if (isBrowserHostBlocked(host)) {
    return { ok: false, error: `Instance host is blocked by the browser policy: ${host}` };
  }
  return { ok: true, origin, vouched };
}

/** Lookup errors that answer the question: the name has no address. */
const DEFINITIVE_LOOKUP_CODES = new Set(["ENOTFOUND", "ENODATA"]);

/**
 * Resolve a host and refuse it when any address it resolves to is not public
 * unicast (isPrivateAddress: loopback, private, link-local, CGNAT, unique
 * local, NAT64 or IPv4-mapped forms of those, unspecified, multicast,
 * reserved). Null when it may be used. A name that does not exist
 * (ENOTFOUND, ENODATA) is refused; any other lookup failure is
 * INSTANCE_DNS_UNAVAILABLE.
 */
export async function privateResolutionError(host: string): Promise<InstanceRefusal | null> {
  let addrs: string[];
  try {
    addrs = await __deps.lookupAll(host);
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === "string" && DEFINITIVE_LOOKUP_CODES.has(code)) {
      return { code: "INSTANCE_NOT_ALLOWED", error: `Instance host does not resolve: ${host}` };
    }
    // Only a plain error code goes into the message, never a resolver's text.
    const shown = typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? ` (${code})` : "";
    return { code: "INSTANCE_DNS_UNAVAILABLE", error: `Instance host could not be looked up right now${shown}: ${host}. Try again shortly.` };
  }
  if (!addrs.length) return { code: "INSTANCE_NOT_ALLOWED", error: `Instance host does not resolve: ${host}` };
  if (addrs.some((a) => isPrivateAddress(a))) {
    return {
      code: "INSTANCE_NOT_ALLOWED",
      error: `Instance host resolves to a private or internal address: ${host}. List it in the integration's _ALLOWED_INSTANCES to use an internal instance.`,
    };
  }
  return null;
}

/** How long a resolve verdict is reused before a request: allowed, refused. */
export const DNS_ALLOWED_TTL_MS = 60_000;
export const DNS_REFUSED_TTL_MS = 10_000;
const DNS_CACHE_MAX = 1000;

// Per host, in this process. Only verdicts are kept: a transient lookup
// failure is never cached, so the next call looks up again. Entries end by
// TTL alone; the sync checks (allowlist, blocklist) are not cached and run on
// every call, so a policy change still applies at once.
const dnsVerdicts = new Map<string, { refusal: InstanceRefusal | null; until: number }>();

/** Test seam: forget every cached resolve verdict. */
export function __resetInstanceDnsCache(): void {
  dnsVerdicts.clear();
}

async function cachedResolutionError(host: string, now = Date.now()): Promise<InstanceRefusal | null> {
  const hit = dnsVerdicts.get(host);
  if (hit && hit.until > now) return hit.refusal;
  if (hit) dnsVerdicts.delete(host);
  const refusal = await privateResolutionError(host);
  if (refusal?.code === "INSTANCE_DNS_UNAVAILABLE") return refusal;
  if (dnsVerdicts.size >= DNS_CACHE_MAX) {
    const t = Date.now();
    for (const [k, v] of dnsVerdicts) if (v.until <= t) dnsVerdicts.delete(k);
    // Still full: drop the oldest insertions (Map keeps insertion order).
    for (const k of dnsVerdicts.keys()) {
      if (dnsVerdicts.size < DNS_CACHE_MAX) break;
      dnsVerdicts.delete(k);
    }
  }
  dnsVerdicts.set(host, { refusal, until: Date.now() + (refusal ? DNS_REFUSED_TTL_MS : DNS_ALLOWED_TTL_MS) });
  return refusal;
}

/**
 * Before a server-side request to a connection's stored instance: the sync
 * checks again, and for an origin no admin vouched for, the resolve-and-check
 * (its verdict cached per host: DNS_ALLOWED_TTL_MS when allowed,
 * DNS_REFUSED_TTL_MS when refused, a transient failure not at all). Null when
 * the request may go. A row without an instance (or a manifest without
 * `instance`) is the manifest's own host: nothing to check.
 *
 * Residual: fetch resolves the name again, so a DNS answer that flips between
 * this lookup and the connection (rebinding) is not caught, and an allowed
 * verdict is reused for up to DNS_ALLOWED_TTL_MS. The allowlist is the control
 * where that matters.
 */
export async function instanceRequestError(
  integration: string,
  auth: CookieConfig,
  instanceUrl: string | undefined | null
): Promise<InstanceRefusal | null> {
  if (!auth.instance || !instanceUrl) return null;
  const check = checkCookieInstanceSync(integration, auth, instanceUrl);
  if (!check.ok) return { code: "INSTANCE_NOT_ALLOWED", error: check.error };
  if (check.vouched) return null;
  return cachedResolutionError(new URL(check.origin).hostname.toLowerCase());
}

/**
 * Validate a user-supplied instance URL for a cookie integration.
 *
 * Same shape rules as OAuth (normalizeInstanceUrl). The allow policy differs
 * on purpose: an OAuth instance receives the deployment's shared client
 * secret, so it must be allowlisted; a cookie instance receives nothing but
 * the person's own session for that host. So:
 * - <PREFIX>_ALLOWED_INSTANCES set: the origin must be listed or be the default;
 * - unset: any https origin whose name resolves only to public addresses.
 * The allowlist is the control for internal instances: listed origins (and
 * the default) skip the address checks. Every other origin must not be
 * refused by the browser guard (admin blocklist, internal names, names
 * resolving to loopback) and must not resolve to any private address,
 * because ctx.http sends server-side requests there.
 */
export async function validateCookieInstance(
  integration: string,
  auth: CookieConfig,
  raw: string | undefined | null
): Promise<InstanceCheck> {
  if (!auth.instance) return { ok: false, error: `${integration} does not take an instance URL` };
  const input = raw?.trim() || auth.instance.default;
  const check = checkCookieInstanceSync(integration, auth, input);
  if (!check.ok || check.vouched) return check;
  const host = new URL(check.origin).hostname.toLowerCase();
  if (await __deps.isBlockedRequest(`${check.origin}/`)) {
    return { ok: false, error: `Instance host is not reachable from the browser: ${host}` };
  }
  // Connect time always looks up afresh (no cache): it is rare, and the
  // verdict decides what gets stored.
  const refusal = await privateResolutionError(host);
  if (refusal) return { ok: false, error: refusal.error, code: refusal.code };
  return check;
}
