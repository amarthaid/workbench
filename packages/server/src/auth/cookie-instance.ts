import type { CookieConfig, ReconnectStep } from "@a-workbench/shared";
import { normalizeInstanceUrl } from "./instance-url";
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

/** The origin a connection talks to: its instance, else the manifest default host. */
export function connectionOrigin(auth: CookieConfig, config: string | Record<string, unknown> | null | undefined): string {
  const stored = instanceUrlFromConfig(config);
  const eff = resolveCookieAuth(auth, stored);
  return `https://${eff.targetDomain.replace(/^\./, "").toLowerCase()}`;
}

function envVarPrefix(integration: string): string {
  return integration.replace(/-/g, "_").toUpperCase();
}

/** Test seam: the DNS-backed agent guard (resolves the name). */
export const __deps = {
  isBlockedRequest: (url: string): Promise<boolean> => isBlockedAgentRequest(url),
};

export type InstanceCheck = { ok: true; origin: string } | { ok: false; error: string };

/**
 * Validate a user-supplied instance URL for a cookie integration.
 *
 * Same shape rules as OAuth (normalizeInstanceUrl: https only, no userinfo,
 * no private or loopback literal). The allow policy differs on purpose:
 * an OAuth instance receives the deployment's shared client secret, so it
 * must be allowlisted; a cookie instance receives nothing but the person's
 * own session for that host, which they just typed into the login page
 * themselves. So:
 * - <PREFIX>_ALLOWED_INSTANCES set: the origin must be listed or be the default;
 * - unset: any public https origin is allowed.
 * In both cases a host the browser guard refuses (admin blocklist, internal
 * names, names resolving to loopback) is refused here too, because
 * ctx.http will send server-side requests to this host. The default and
 * allowlisted origins skip the DNS check: an admin vouched for them.
 */
export async function validateCookieInstance(
  integration: string,
  auth: CookieConfig,
  raw: string | undefined | null
): Promise<InstanceCheck> {
  if (!auth.instance) return { ok: false, error: `${integration} does not take an instance URL` };
  const input = raw?.trim() || auth.instance.default;
  const origin = normalizeInstanceUrl(input);
  if (!origin) {
    return {
      ok: false,
      error: `Invalid instance URL for ${integration}: use a public https origin without credentials`,
    };
  }
  const defaultOrigin = normalizeInstanceUrl(auth.instance.default);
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
  if (!vouched && (await __deps.isBlockedRequest(`${origin}/`))) {
    return { ok: false, error: `Instance host is not reachable from the browser: ${host}` };
  }
  return { ok: true, origin };
}
