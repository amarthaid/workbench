import { getToken, getConnectionConfig, listAccounts, TokenData } from "../auth/tokens";
import { isExpiring, refreshToken } from "../auth/token-refresh";
import { getCookies, CookieData, isCookieExpired, absorbSetCookies } from "../auth/cookie";
import { allowedUpdates, buildCookieHeader } from "../auth/set-cookie";
import { matchesRefresh, refreshCookieSession, refreshNotCured } from "../auth/cookie-refresh";
import { registry } from "./registry";
import { matchesDead } from "../auth/reconnect/dead";
import { reconnectSession } from "../auth/reconnect/runner";
import { updateReconnectState } from "../auth/reconnect/state";
import { resolveCookieAuth, instanceUrlFromConfig, cookieOrigin, instanceRequestError } from "../auth/cookie-instance";
import { normalizeInstanceUrl } from "../auth/instance-url";
import { UpstreamStatusError } from "./upstream-status";

export { UpstreamStatusError };

// A login bounce means the upstream never processed the request, so it is
// safe to re-send, but only a body we still hold. A stream is spent.
function isReplayableBody(body: RequestInit["body"]): boolean {
  return (
    body == null ||
    typeof body === "string" ||
    body instanceof URLSearchParams ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body)
  );
}

export interface ToolContext {
  userId: string;
  getToken(): Promise<string>;
  http(url: string, init?: RequestInit): Promise<Response>;
  // Per-connection config set at connect time (e.g. { instanceUrl } for a
  // self-hosted GitLab). Returns {} when none was stored.
  getConfig(): Record<string, unknown>;
  /**
   * Which account of the integration this call runs as: the alias, and the
   * person's own display label. Set only when the call was routed to a specific
   * connection (MULTI_ACCOUNT_ENABLED); undefined otherwise. Read-only.
   */
  readonly account?: string;
  readonly accountLabel?: string | null;
}

// Cache resolved Atlassian cloud IDs per (user, product) so we don't hit
// the /accessible-resources endpoint on every tool call.
const atlassianCloudIdCache = new Map<string, string>();

async function resolveAtlassianCloudId(
  accessToken: string,
  product: "jira" | "confluence"
): Promise<string | Response> {
  const res = await fetch("https://api.atlassian.com/oauth/token/accessible-resources", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 401) return res;
  if (!res.ok) throw new Error(`accessible-resources ${res.status}`);
  const sites = (await res.json()) as Array<{ id: string; scopes?: string[]; url?: string }>;
  const needle = product === "jira" ? "jira" : "confluence";
  const match = sites.find((s) => (s.scopes ?? []).some((sc) => sc.includes(needle))) ?? sites[0];
  if (!match) throw new Error(`No accessible Atlassian site for ${product}`);
  return match.id;
}

export interface CreateContextOptions {
  // Run as this connection row instead of the default one. For a cookie
  // integration that is the account's own cookies, instance host and
  // reconnect state (MULTI_ACCOUNT_ENABLED).
  connectionId?: number;
  // false: a dead cookie session is returned as is, never revived through the
  // reconnect recipe (a call made on someone else's behalf, a delegated Space).
  autoReconnect?: boolean;
  // true: ctx.http throws UpstreamStatusError on any non-2xx answer (3xx
  // included), so a handler that reads `(await r.json()).items ?? []` can never
  // turn an upstream error into an empty result. Used by Space actions.
  strictHttp?: boolean;
}

// Pre-fetch connection config so getConfig() can stay synchronous on ToolContext.
export async function createContext(
  userId: string,
  integration: string,
  opts?: CreateContextOptions
): Promise<ToolContext> {
  const connectionId = opts?.connectionId;
  // Without a connection id every read is exactly the legacy call (default row).
  const sel = connectionId !== undefined ? { connectionId } : undefined;
  const readToken = () => (sel ? getToken(userId, integration, sel) : getToken(userId, integration));
  const rawConfig = sel
    ? await getConnectionConfig(userId, integration, sel)
    : await getConnectionConfig(userId, integration);
  let account: string | undefined;
  let accountLabel: string | null | undefined;
  if (sel) {
    const row = (await listAccounts(userId, integration)).find((a) => a.id === connectionId);
    account = row?.account;
    accountLabel = row?.label;
  }
  let parsedConfig: Record<string, unknown> = {};
  if (rawConfig) {
    try {
      parsedConfig = JSON.parse(rawConfig) as Record<string, unknown>;
    } catch {
      parsedConfig = {};
    }
  }

  let tokenData: TokenData | null = null;
  let cookieData: CookieData | null = null;

  const ctx: ToolContext = {
    userId,
    account,
    accountLabel,

    getConfig(): Record<string, unknown> {
      return parsedConfig;
    },

    async getToken(): Promise<string> {
      if (!tokenData) {
        tokenData = await readToken();
        if (!tokenData) throw new Error("Not connected");
      }
      if (isExpiring(tokenData)) {
        if (registry.getIntegration(integration)?.auth.type !== "oauth2") {
          throw new Error("Cannot refresh non-oauth2 integration");
        }
        tokenData = await (sel
          ? refreshToken(userId, integration, tokenData.accessToken, sel)
          : refreshToken(userId, integration, tokenData.accessToken));
      }
      return tokenData.accessToken;
    },

    async http(url: string, init?: RequestInit): Promise<Response> {
      const integrationConfig = registry.getIntegration(integration);
      const headers = new Headers(init?.headers);

      if (integrationConfig?.auth.type === "apikey") {
        if (!tokenData) {
          tokenData = await readToken();
          if (!tokenData) throw new Error("NOT_CONNECTED");
        }
        const allowedHosts = integrationConfig.auth.allowedHosts;
        if (allowedHosts && allowedHosts.length) {
          const targetHost = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
          const allowed = allowedHosts.map((d) => d.replace(/^\./, "").toLowerCase());
          if (!allowed.some((d) => targetHost === d || targetHost.endsWith("." + d))) {
            throw new Error(
              `API-key auth: URL host ${targetHost} not in declared allowedHosts`
            );
          }
        }
        headers.set(integrationConfig.auth.headerName, tokenData.accessToken);
        return fetch(url, { ...init, headers });
      }

      if (integrationConfig?.auth.type === "cookie") {
        if (!cookieData) {
          cookieData = await getCookies(userId, integration, sel);
          if (!cookieData || isCookieExpired(cookieData)) {
            throw new Error("NOT_CONNECTED");
          }
        }

        // The connection's own host: with an instance, only that account's
        // host is allowed, never another account's or the manifest default's.
        const instanceUrl = instanceUrlFromConfig(parsedConfig);
        const cookieAuth = resolveCookieAuth(integrationConfig.auth, instanceUrl);
        const reqUrl = new URL(url);
        const targetHost = reqUrl.hostname.toLowerCase().replace(/\.$/, "");
        const allowed = [
          cookieAuth.targetDomain,
          ...(cookieAuth.cookieDomains ?? []),
        ].map((d) => d.replace(/^\./, "").toLowerCase());

        // With an instance the row is that one origin (scheme, host, port):
        // not its subdomains, not another port on it. Without one, the
        // manifest's targetDomain + cookieDomains suffix rule, as always.
        const instanceOrigin = cookieAuth !== integrationConfig.auth && instanceUrl ? normalizeInstanceUrl(instanceUrl) : null;
        if (instanceOrigin) {
          if (normalizeInstanceUrl(reqUrl.origin) !== instanceOrigin) {
            throw new Error(`Cookie auth: URL origin ${reqUrl.origin} is not this connection's instance ${instanceOrigin}`);
          }
        } else if (!allowed.some((d) => targetHost === d || targetHost.endsWith("." + d))) {
          throw new Error(
            `Cookie auth: URL host ${targetHost} not in declared cookieDomains`
          );
        }
        // A stored instance is checked again before any request leaves: an
        // allowlist or blocklist change applies to rows stored before it, and a
        // name no admin vouched for must still resolve to public addresses only.
        // INSTANCE_DNS_UNAVAILABLE (a transient lookup failure) is retryable, not a policy block.
        const refusal = await instanceRequestError(integration, integrationConfig.auth, instanceUrl);
        if (refusal) throw new Error(`${refusal.code}: ${refusal.error}`);

        // Keep what the upstream sets, like a browser jar: only cookies for
        // this connection's own hosts, merged into this connection's row.
        // Best effort: a failed write never fails the call itself. `jarAt` is
        // the jar the request carried: a response to an older jar than the
        // stored one deletes nothing (absorbSetCookies).
        const absorb = async (r: Response, reqUrlText: string, jarAt: number | undefined) => {
          const updates = allowedUpdates(r, reqUrlText, allowed);
          if (!updates.length) return;
          try {
            const merged = await absorbSetCookies(userId, integration, updates, sel, { sentJarAt: jarAt });
            if (merged) cookieData = merged;
          } catch {
            /* keep the in-memory cookies; the next call reads the row again */
          }
        };
        const send = async () => {
          const jar = cookieData!;
          headers.set("Cookie", buildCookieHeader(jar, targetHost, reqUrl.pathname));
          const r = await fetch(url, { ...init, headers, redirect: "manual" });
          await absorb(r, url, jar.storedAt);
          return r;
        };
        let res = await send();
        const session = cookieAuth.session;
        // session.refresh: renew in place (e.g. a rotated session token) before
        // treating the session as dead. Not a reconnect attempt. If it fails,
        // or the retry still looks dead, the dead path below runs unchanged.
        if (session?.refresh && (await matchesRefresh(res, session, url))) {
          const target = {
            userId,
            integration,
            sel,
            session,
            origin: cookieOrigin(integrationConfig.auth, instanceUrl),
            allowed,
          };
          const refreshed = await refreshCookieSession(target);
          if (refreshed) {
            const fresh = await getCookies(userId, integration, sel);
            if (fresh) cookieData = fresh;
            // The session is alive again; a body we cannot re-send is the only
            // reason not to retry, and that is no reason to mark it dead.
            if (!isReplayableBody(init?.body)) return res;
            await res.body?.cancel().catch(() => undefined);
            res = await send();
            // A refresh that worked but did not cure this response: hold
            // further refreshes for a while instead of one per call.
            if (await matchesRefresh(res, session, url)) await refreshNotCured(target);
          }
        }
        if (!session || !matchesDead(res, session.dead, url)) return res;
        if (!cookieAuth.reconnect || opts?.autoReconnect === false) {
          await updateReconnectState(userId, integration, { deadAt: Date.now() }, sel);
          return res;
        }
        // The runner applies the cooldown itself, after its fast path (which
        // types nothing), and marks the session dead when it refuses.
        const outcome = await (sel ? reconnectSession(userId, integration, sel) : reconnectSession(userId, integration));
        if (!outcome.ok || !isReplayableBody(init?.body)) return res;
        const fresh = await getCookies(userId, integration, sel);
        if (!fresh) return res;
        cookieData = fresh;
        const retried = await send();
        if (matchesDead(retried, session.dead, url)) {
          // The recipe "succeeded" but its cookies are still refused. Record it
          // as a failed attempt so the cooldown holds the rate at its promised cap.
          const now = Date.now();
          await updateReconnectState(
            userId,
            integration,
            {
              deadAt: now,
              last: { at: now, ok: false, error: "verify: PROBE_FAILED" },
            },
            sel
          );
        }
        return retried;
      }

      const send = async (token: string): Promise<Response> => {
        headers.set("Authorization", `Bearer ${token}`);
        let resolvedUrl = url;
        const atlassianMatch = url.match(/^https:\/\/api\.atlassian\.com\/ex\/(jira|confluence)\/cloud-id\//);
        if (atlassianMatch) {
          const product = atlassianMatch[1] as "jira" | "confluence";
          const cacheKey = `${connectionId !== undefined ? `conn:${connectionId}` : userId}:${product}`;
          let cloudId = atlassianCloudIdCache.get(cacheKey);
          if (!cloudId) {
            const resolved = await resolveAtlassianCloudId(token, product);
            // A rejected token here is the same signal as a 401 on the call itself.
            if (resolved instanceof Response) return resolved;
            cloudId = resolved;
            atlassianCloudIdCache.set(cacheKey, cloudId);
          }
          resolvedUrl = url.replace(`/ex/${product}/cloud-id/`, `/ex/${product}/${cloudId}/`);
        }
        return fetch(resolvedUrl, { ...init, headers });
      };

      const token = await ctx.getToken();
      const res = await send(token);

      // Retry once on 401: the token died before its stated expiry (revoked
      // and re-granted, no expires_in from the provider, clock skew, rotated
      // elsewhere). A 401 means the upstream rejected the credentials before
      // doing anything, so re-sending is safe for writes too, but only with a
      // body we still hold. Only OAuth grants with a refresh token qualify;
      // a 403 is a permission problem a refresh cannot fix.
      if (
        res.status !== 401 ||
        integrationConfig?.auth.type !== "oauth2" ||
        !tokenData?.refreshToken ||
        !isReplayableBody(init?.body)
      ) {
        return res;
      }
      await res.body?.cancel().catch(() => undefined);
      tokenData = await (sel
        ? refreshToken(userId, integration, token, sel)
        : refreshToken(userId, integration, token));
      return send(tokenData.accessToken);
    },
  };
  if (opts?.strictHttp) {
    const inner = ctx.http.bind(ctx);
    ctx.http = async (url, init) => {
      const res = await inner(url, init);
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new UpstreamStatusError(res.status);
      }
      return res;
    };
  }
  return ctx;
}
