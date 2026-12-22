import crypto from "crypto";
import fs from "fs";
import path from "path";
import { FastifyInstance, FastifyReply } from "fastify";
import { browserRetryable } from "../auth/cdp-bridge";
import { Integration, effectOf } from "@a-workbench/shared";
import { registry } from "../plugins/registry";
import { createAuthState, makeBinding } from "../auth/oauth";
import { buildPluginAuthUrl, handlePluginCallback, getPluginOAuthCreds, AccountMismatchError, parseConnectIntent } from "../auth/plugin-oauth";
import {
  setConnectBindingCookie,
  clearConnectBindingCookie,
  readConnectBindingCookie,
  readConnectBindingForState,
  clearConnectBindingForState,
  stateBindingKey,
} from "../auth/connect-cookie";
import { verifyApiKey, getUserById, setApiKey, clearApiKey, hasApiKey, getApiKey } from "../auth/users";
import { buildAuthUrl, handleCallback } from "../auth/google";
import { buildAuthUrl as buildKeycloakAuthUrl, handleCallback as handleKeycloakCallback, isKeycloakConfigured } from "../auth/keycloak";
import { signSession, verifySession } from "../auth/session";
import { isAdminEmail } from "../auth/admin";
import { config } from "../config";
import {
  getToken,
  deleteToken,
  storeToken,
  listAccounts,
  setDefaultAccount,
  renameAccountLabel,
  getConnectionConfig,
} from "../auth/tokens";
import {
  storeCookies,
  clearReconnectFailure,
  getCookies,
  validCookieRows,
  deleteCookies,
  resetBrowserProfile,
  cookieRowId,
  CookieData,
} from "../auth/cookie";
import { connectionHost } from "../auth/cookie-instance";
import { verifyConnectToken } from "../auth/connect-token";
import {
  markConnectStarted,
  markConnectEnded,
  setCookieConnectPlan,
  getCookieConnectPlan,
  type CookieConnectPlan,
} from "../auth/reconnect/connect-lock";
import { planCookieConnect, planAuth, commitCookieConnect, planMovesInstance, CookieConnectError } from "../auth/cookie-connect";
import { getReconnectState, updateReconnectState } from "../auth/reconnect/state";
import { canAttemptReconnect } from "../auth/reconnect/runner";
import { isAgentNavigableUrl } from "../auth/browser-url";
import { db } from "../db";
import { listSecrets } from "../vault/store";
import { authenticatePortal } from "../auth/portal-session";
import { signConnectToken } from "../auth/connect-token";
import {
  createCustomApp,
  getCustomApp,
  getCustomAppById,
  getCustomAppByName,
  listCustomApps,
  deleteCustomApp,
  integrationKey,
  idFromIntegrationKey,
  isHeadersApp,
  isCustomAppConnected,
} from "../custom-apps/store";
import { createHeadersApp, updateHeadersApp, HeadersAppError } from "../custom-apps/headers-app";
import {
  discoverMetadata,
  registerClient,
  buildCustomAppAuthUrl,
  handleCustomAppCallback,
} from "../custom-apps/oauth";
import { normalizeBaseUrl } from "../custom-apps/ssrf";
import { invalidateIndex, ensureIndex, peekIndex } from "../custom-apps/index";
import { can } from "../permissions/store";
import { evictSession } from "../custom-apps/client";
import { pauseSpacesPinnedTo } from "../spaces/pins";
import { markConnected, redeemPending, getPending, createPending } from "../auth/connections";
import { resumeAuthorize } from "../auth/oauth-server/resume";
import { AccountPendingError, isRecentlyDeclined } from "../approvals/signup";
import { getUserStatus } from "../auth/user-status";
import { setWaitingCookie, readWaitingCookie, verifyWaitingValue, waitingRateOk, type WaitingProvider } from "../auth/waiting-cookie";
import { listAgents, revokeAgent } from "../auth/oauth-server/agents";
import { getSettings } from "../settings/instance-settings";
import { ensureSession, defaultTab, navigate } from "../auth/browser-session";
import {
  auditStored,
  encodeCursor,
  decodeCursor,
  listAuditEvents,
  listActivityPeople,
  parseAuditFilters,
  parseAuditRange,
  summarizeAudit,
} from "../audit/query";

function isUrl(s: string): boolean {
  return /^https?:\/\//i.test(s);
}

// Fastify parses a repeated query key (`?x=a&x=b`) into an array. Every
// caller here expects a single string, so take the first value when one
// arrives as an array rather than passing it through to the SQL binder.
function firstQueryValue(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

// Whether an integration can actually be connected right now: built-ins
// (auth "none") and cookie auth are always ready; oauth2 needs client creds
// present in env; anything else (manual) is not connectable from the UI.
function isConfigured(i: Integration): boolean {
  if (i.auth.type === "none") return true;
  if (i.auth.type === "cookie") return true;
  // API-key integrations need no server-side creds — the user supplies the key
  // at connect time, so they're always ready to connect.
  if (i.auth.type === "apikey") return true;
  if (i.auth.type === "oauth2") return getPluginOAuthCreds(i.name) !== null;
  return false;
}

// A bundled logo filename becomes a server URL; a full URL passes through.
function resolveLogo(i: Integration): string | undefined {
  if (!i.logo) return undefined;
  return isUrl(i.logo) ? i.logo : `/api/integrations/${i.name}/logo`;
}

function contentType(file: string): string {
  switch (path.extname(file).toLowerCase()) {
    case ".svg": return "image/svg+xml";
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".webp": return "image/webp";
    default: return "application/octet-stream";
  }
}

async function authenticate(request: {
  headers: { authorization?: string; "x-workbench-api-key"?: string };
}): Promise<{ userId: string } | null> {
  // API key auth: a dedicated header (not Authorization), so it never collides
  // with the portal's session JWT.
  const apiKey = request.headers["x-workbench-api-key"];
  if (apiKey) {
    const userId = await verifyApiKey(apiKey);
    if (userId) return { userId };
  }

  // Session JWT (portal) via Authorization: Bearer.
  const auth = request.headers.authorization;
  if (auth?.startsWith("Bearer ")) {
    try {
      const session = await verifySession(auth.slice(7));
      return { userId: session.userId };
    } catch {
      /* invalid session token */
    }
  }
  return null;
}

/**
 * True only when the request carries a portal-session JWT for `userId`.
 * authenticate() also takes an API key (and prefers it), so a route that
 * accepts both uses this to decide what only a human may do. A valid session
 * for a different user than the authenticated one does not count.
 */
async function isPortalSessionFor(request: { headers: { authorization?: string } }, userId: string): Promise<boolean> {
  const auth = request.headers.authorization;
  if (!auth?.startsWith("Bearer ")) return false;
  try {
    return (await verifySession(auth.slice(7))).userId === userId;
  } catch {
    return false;
  }
}

/**
 * With more than one account for an integration, what an agent credential may
 * change is limited: removing or re-keying one would move the default or
 * replace a credential a person chose in the portal. So once a second row
 * exists, only a portal session may delete or overwrite. With one account (or
 * the flag off) nothing changes: any credential that worked before still does.
 * Answers true when it already replied 403.
 */
async function refusedWithoutPortal(
  request: { headers: { authorization?: string } },
  reply: FastifyReply,
  userId: string,
  integration: string
): Promise<boolean> {
  if (!config.MULTI_ACCOUNT_ENABLED) return false;
  if ((await listAccounts(userId, integration)).length < 2) return false;
  if (await isPortalSessionFor(request, userId)) return false;
  reply.status(403).send({
    error: "PORTAL_SESSION_REQUIRED",
    message: "This integration has several accounts. Change them from the portal.",
  });
  return true;
}

const INSTANCE_PORTAL_ONLY = {
  error: "PORTAL_SESSION_REQUIRED",
  message: "Choosing or changing a cookie connection's instance URL is done from the portal.",
};

/**
 * Where a cookie session is sent is a person's decision. An agent credential
 * (API key, OAuth bearer) may start a plain reconnect of an existing row, but
 * not name an instance URL: with one it could re-point the row at a host it
 * controls (the next auto-reconnect types the vault password there), or at
 * any site the person is signed in to (its cookies would be captured from the
 * profile and exportable). Checked in every route, whatever the flag and the
 * account count. Answers true when it already replied 403.
 */
async function refusedInstanceWithoutPortal(
  request: { headers: { authorization?: string } },
  reply: FastifyReply,
  userId: string,
  instanceUrl: string | undefined
): Promise<boolean> {
  if (!instanceUrl?.trim()) return false;
  if (await isPortalSessionFor(request, userId)) return false;
  reply.status(403).send(INSTANCE_PORTAL_ONLY);
  return true;
}

/**
 * `instanceUrl` from a query string: absent or one string. A repeated
 * parameter (`?instanceUrl=a&instanceUrl=b` parses to an array) or anything
 * else is a 400 INVALID_INSTANCE_URL, not a 500 from `.trim()` further down.
 * Answers `null` when it already replied.
 */
function queryInstanceUrl(query: unknown, reply: FastifyReply): { value: string | undefined } | null {
  const v = query && typeof query === "object" ? (query as Record<string, unknown>).instanceUrl : undefined;
  if (v === undefined || typeof v === "string") return { value: v };
  reply.status(400).send({ error: "instanceUrl must be a single string", code: "INVALID_INSTANCE_URL" });
  return null;
}

/**
 * Capture side of the same rule: a plan that would add an account on an
 * origin other than the manifest default, or move the one row to another
 * origin, is committed only by a portal session. Answers true when it replied.
 */
async function refusedPlanWithoutPortal(
  request: { headers: { authorization?: string } },
  reply: FastifyReply,
  userId: string,
  integration: string,
  auth: Extract<Integration["auth"], { type: "cookie" }>,
  plan: CookieConnectPlan
): Promise<boolean> {
  if (!(await planMovesInstance(userId, integration, auth, plan))) return false;
  if (await isPortalSessionFor(request, userId)) return false;
  reply.status(403).send(INSTANCE_PORTAL_ONLY);
  return true;
}

/** After a cookie write: a manual reconnect by a human ends the cooldown; an agent's never does. */
async function clearFailureIfPortal(
  request: { headers: { authorization?: string } },
  userId: string,
  integration: string,
  sel?: { connectionId?: number }
): Promise<void> {
  if (await isPortalSessionFor(request, userId)) await clearReconnectFailure(userId, integration, sel);
}

/**
 * Build the provider consent URL for a plugin OAuth flow and pin the browser
 * binding to this flow's own state (not the integration), so two flows for one
 * integration never overwrite each other's cookie.
 */
async function startPluginOAuth(
  reply: FastifyReply,
  userId: string,
  integration: string,
  opts: { instanceUrl?: string; intent?: string; connectId?: string } = {}
): Promise<string> {
  const binding = makeBinding();
  const url = await buildPluginAuthUrl(userId, integration, opts.instanceUrl, binding, opts.intent, opts.connectId);
  const state = new URL(url).searchParams.get("state") ?? "";
  const callbackPath = `/api/auth/plugin/${integration}/callback`;
  setConnectBindingCookie(reply, stateBindingKey(state), binding, callbackPath);
  // And the old per-integration cookie, for this release: a flow started here can
  // be finished by a worker that has not been updated yet (rolling deploy).
  setConnectBindingCookie(reply, integration, binding, callbackPath);
  return url;
}

/**
 * Start a manual cookie connect: decide the plan (instance + target row), keep
 * it for capture, and open the login page of that instance in the user's
 * chromium. A CookieConnectError (bad instance, duplicate host, unknown
 * account) is thrown before anything is opened.
 */
async function startCookieConnect(
  userId: string,
  integration: string,
  auth: Extract<Integration["auth"], { type: "cookie" }>,
  opts: { instanceUrl?: string; intent?: string } = {}
): Promise<{ type: "cookie"; status: "login_required"; cdpProxyUrl: string; loginUrl: string }> {
  const plan = await planCookieConnect(userId, integration, auth, opts);
  const eff = planAuth(auth, plan);
  // A human is now driving this chromium: auto-reconnect stands down until
  // capture, cancel or the lock's TTL (auth/reconnect/connect-lock.ts).
  markConnectStarted(userId);
  setCookieConnectPlan(userId, integration, plan);
  try {
    const session = await defaultTab(userId);
    await navigate(session, eff.loginUrl);
  } catch (err) {
    markConnectEnded(userId);
    throw err;
  }
  return {
    type: "cookie",
    status: "login_required",
    cdpProxyUrl: `/api/auth/cookie/${integration}/cdp`,
    loginUrl: eff.loginUrl,
  };
}

/** Answer a retryable browser-start failure (BROWSER_BUSY_ELSEWHERE, BROWSER_SHUTTING_DOWN); null when it is not one. */
function sendBrowserRetry(reply: FastifyReply, err: unknown) {
  const retry = browserRetryable(err);
  return retry ? reply.status(retry.status).header("Retry-After", String(retry.retryAfterSeconds)).send(retry.body) : null;
}

function sendCookieConnectError(reply: FastifyReply, err: CookieConnectError) {
  return reply.status(err.status).send({ error: err.message, code: err.code });
}

function recipeOf(name: string) {
  const a = registry.getIntegration(name)?.auth;
  return a?.type === "cookie" && a.reconnect ? a.reconnect : null;
}

// Names only, never values: bindings hold vault entry names. Present only
// when a connection row exists (bindings live on it), dead or not, so the
// portal can tell "bindable" apart from "connected".
async function autoReconnectStatus(userId: string, name: string) {
  const r = recipeOf(name);
  if (!r) return undefined;
  const row = await db.get("SELECT 1 AS one FROM connections WHERE user_id = ? AND integration = ? ORDER BY is_default DESC, id ASC LIMIT 1", [userId, name]);
  if (!row) return undefined;
  return reconnectView(r, await getReconnectState(userId, name));
}

// One connection row's auto-reconnect state, in the shape the portal reads.
function reconnectView(r: NonNullable<ReturnType<typeof recipeOf>>, st: Awaited<ReturnType<typeof getReconnectState>>) {
  const bindings = st.bindings ?? {};
  return {
    bindings,
    missing: (r.credentials ?? []).map((c) => c.key).filter((k) => !bindings[k]),
    last: st.last,
    dead: !!st.deadAt,
  };
}

function accountDisabledUrl(): string {
  return loginErrorUrl("account_disabled");
}

function loginErrorUrl(code: "account_disabled" | "account_pending" | "account_declined"): string {
  const url = new URL("/login", config.PORTAL_URL);
  url.searchParams.set("error", code);
  return url.toString();
}

// A sign-in held for approval (or declined) goes to the login page with a fixed
// code, like a disabled account. The decision note is never put in the URL.
// With a known user the person goes to the portal waiting room, carrying only
// the signed awb_waiting cookie; with none (pending cap reached) the login page.
function pendingRedirect(reply: FastifyReply, err: AccountPendingError, provider: WaitingProvider): FastifyReply {
  if (!err.userId) return reply.redirect(loginErrorUrl(err.declined ? "account_declined" : "account_pending"));
  setWaitingCookie(reply, err.userId, provider);
  return reply.redirect(new URL("/waiting", config.PORTAL_URL).toString());
}

export async function registerApiRoutes(app: FastifyInstance): Promise<void> {
  // --- Auth routes ---
  app.get("/api/auth/providers", async () => {
    const providers: string[] = [];
    if (config.GOOGLE_CLIENT_ID) providers.push("google");
    if (isKeycloakConfigured()) providers.push("keycloak");
    return { providers };
  });

  app.get("/api/auth/google", async (request, reply) => {
    if (!config.GOOGLE_CLIENT_ID) {
      return reply.status(503).send({ error: "Google SSO not configured" });
    }
    // The choice page passes the /authorize ticket through here so the SSO
    // callback knows which pending agent-auth flow to resume. `nonce` is the
    // portal's own per-attempt login-ceremony value (see AuthContext.tsx) —
    // echoed back on the final #token= redirect so the portal can tell its
    // own completed login apart from a token someone else's browser crafted
    // a link with.
    const { ticket, nonce } = request.query as { ticket?: string; nonce?: string };
    const url = await buildAuthUrl(ticket, nonce);
    return { url };
  });

  app.get("/api/auth/keycloak", async (request, reply) => {
    if (!isKeycloakConfigured()) {
      return reply.status(503).send({ error: "Keycloak SSO not configured" });
    }
    const { ticket, nonce } = request.query as { ticket?: string; nonce?: string };
    const url = await buildKeycloakAuthUrl(ticket, nonce);
    return { url };
  });

  app.get("/api/auth/keycloak/callback", async (request, reply) => {
    const { code, state, error } = request.query as Record<string, string>;
    if (error) return reply.status(400).send({ error: `Keycloak auth error: ${error}` });
    if (!code) return reply.status(400).send({ error: "Missing code" });
    try {
      const { userId, email, loginNonce } = await handleKeycloakCallback(code, state);

      // If SSO was started by an OAuth /authorize, state carries ".<ticket>".
      const dot = state.indexOf(".");
      const oauthTicket = dot === -1 ? null : state.slice(dot + 1);
      if (oauthTicket) {
        const cookie = request.headers.cookie ?? "";
        const m = cookie.match(/(?:^|;\s*)awb_oauth_binding=([^;]+)/);
        const binding = m ? m[1] : undefined;
        const redirectUrl = await resumeAuthorize(oauthTicket, userId, binding);
        // Clear the one-time binding cookie.
        reply.header("Set-Cookie", "awb_oauth_binding=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax");
        if (redirectUrl) return reply.redirect(redirectUrl);
        // binding/ticket invalid -> fall through to portal login
      }

      const token = await signSession({ userId, email });
      const redirect = new URL(config.PORTAL_URL);
      // Echo the login-ceremony nonce back so the portal can tell its own
      // completed login apart from a #token= link someone else crafted —
      // see AuthContext.tsx's consumeLoginCeremony.
      redirect.hash = loginNonce ? `token=${token}&nonce=${encodeURIComponent(loginNonce)}` : `token=${token}`;
      return reply.redirect(redirect.toString());
    } catch (err) {
      const message = err instanceof Error ? err.message : "Auth failed";
      // A person turned away because an admin disabled their account is in a
      // browser tab, not an API client: send them to the login page with a
      // reason instead of a bare JSON error.
      if (err instanceof AccountPendingError) return pendingRedirect(reply, err, "keycloak");
      if (message === "Account disabled") return reply.redirect(accountDisabledUrl());
      return reply.status(400).send({ error: message });
    }
  });

  app.get("/api/auth/google/callback", async (request, reply) => {
    const { code, state, error } = request.query as Record<string, string>;
    if (error) {
      return reply.status(400).send({ error: `Google auth error: ${error}` });
    }
    if (!code) {
      return reply.status(400).send({ error: "Missing code" });
    }

    try {
      const { userId, email, loginNonce } = await handleCallback(code, state);

      // If SSO was started by an OAuth /authorize, state carries ".<ticket>".
      const dot = state.indexOf(".");
      const oauthTicket = dot === -1 ? null : state.slice(dot + 1);
      if (oauthTicket) {
        const cookie = request.headers.cookie ?? "";
        const m = cookie.match(/(?:^|;\s*)awb_oauth_binding=([^;]+)/);
        const binding = m ? m[1] : undefined;
        const redirectUrl = await resumeAuthorize(oauthTicket, userId, binding);
        // Clear the one-time binding cookie.
        reply.header("Set-Cookie", "awb_oauth_binding=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax");
        if (redirectUrl) return reply.redirect(redirectUrl);
        // binding/ticket invalid -> fall through to portal login
      }

      const token = await signSession({ userId, email });
      // Redirect back to portal with token in hash fragment (safer than query).
      // Echo the login-ceremony nonce back so the portal can tell its own
      // completed login apart from a #token= link someone else crafted —
      // see AuthContext.tsx's consumeLoginCeremony.
      const redirect = new URL(config.PORTAL_URL);
      redirect.hash = loginNonce ? `token=${token}&nonce=${encodeURIComponent(loginNonce)}` : `token=${token}`;
      return reply.redirect(redirect.toString());
    } catch (err) {
      const message = err instanceof Error ? err.message : "Auth failed";
      // A person turned away because an admin disabled their account is in a
      // browser tab, not an API client: send them to the login page with a
      // reason instead of a bare JSON error.
      if (err instanceof AccountPendingError) return pendingRedirect(reply, err, "google");
      if (message === "Account disabled") return reply.redirect(accountDisabledUrl());
      return reply.status(400).send({ error: message });
    }
  });

  // The waiting room's poll. No bearer: the signed awb_waiting cookie is the
  // only input. Answers a coarse state and the provider, nothing else.
  app.get("/api/auth/waiting", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!waitingRateOk(request.ip)) return reply.status(429).send({ error: "Too many requests" });
    const none = { state: "none" as const, provider: null };
    const who = verifyWaitingValue(readWaitingCookie(request));
    if (!who) return none;
    const status = await getUserStatus(who.userId);
    if (status === "missing" || status === "disabled") return none;
    if (status === "active") return { state: "active" as const, provider: who.provider };
    return { state: ((await isRecentlyDeclined(who.userId)) ? "declined" : "pending") as "declined" | "pending", provider: who.provider };
  });

  app.get("/api/auth/me", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) {
      return reply.status(401).send({ error: "Unauthorized" });
    }
    const profile = await getUserById(user.userId);
    if (!profile) {
      return reply.status(404).send({ error: "User not found" });
    }
    return {
      id: profile.id,
      email: profile.email,
      isAdmin: isAdminEmail(profile.email),
      canCreateCustomApps: await can(profile.id, "custom_apps.create"),
      // Additive: lets the portal show account management only when it is on.
      multiAccountEnabled: config.MULTI_ACCOUNT_ENABLED,
      // Additive: an admin's instance setting; the portal shows the session
      // export/import section only when it is on.
      sessionTransferEnabled: getSettings().session_transfer_enabled,
    };
  });

  app.post("/api/auth/logout", async (_request, reply) => {
    // Stateless JWT -- client discards token. Server-side revoke optional.
    return { success: true };
  });

  // --- MCP API key management (session-authenticated) ---
  // Mint/rotate a long-lived API key for use as the /mcp Bearer. The plaintext
  // is returned here and also kept encrypted so the owner can reveal it again.
  app.post("/api/keys", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) {
      return reply.status(401).send({ error: "Unauthorized" });
    }
    return await setApiKey(user.userId);
  });

  // Whether the user currently has a key.
  app.get("/api/keys", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) {
      return reply.status(401).send({ error: "Unauthorized" });
    }
    return { hasKey: await hasApiKey(user.userId) };
  });

  // Reveal the existing plaintext key (decrypted). Session-auth only.
  app.get("/api/keys/reveal", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) {
      return reply.status(401).send({ error: "Unauthorized" });
    }
    const apiKey = await getApiKey(user.userId);
    if (!apiKey) {
      return reply.status(404).send({ error: "No key set." });
    }
    return { apiKey };
  });

  app.delete("/api/keys", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) {
      return reply.status(401).send({ error: "Unauthorized" });
    }
    await clearApiKey(user.userId);
    return { success: true };
  });

  // --- Protected API routes ---
  app.get("/api/integrations", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    // Custom apps (per-user external MCP servers) sit beside native apps in
    // the same list — distinguished by `custom: true`. Their tool count comes
    // from this process's cached index, never from a live discovery: the cache
    // is per process, so behind several pods most loads would wait seconds on
    // tools/list. Unknown (null) until a discovery here has finished.
    const customApps = await listCustomApps(user.userId);
    const customIndex = customApps.length > 0 ? await peekIndex(user.userId) : [];
    return {
      integrations: [
        ...registry.listIntegrations().map((i) => ({
          name: i.name,
          version: i.version,
          displayName: i.displayName,
          description: i.description,
          categories: i.categories,
          logo: resolveLogo(i),
          authType: i.auth.type,
          instance: i.auth.type === "oauth2" || i.auth.type === "cookie" ? i.auth.instance : undefined,
          apikeyFields: i.auth.type === "apikey" ? i.auth.fields : undefined,
          toolCount: registry.listToolsByIntegration(i.name).length,
          configured: isConfigured(i),
        })),
        ...customApps.map((c) => ({
          name: integrationKey(c.id),
          version: "MCP",
          displayName: c.name,
          description: `Custom MCP server at ${c.baseUrl}`,
          authType: isHeadersApp(c) ? ("apikey" as const) : ("oauth2" as const),
          headerNames: isHeadersApp(c) ? (c.headers ?? []).map((h) => h.name) : undefined,
          custom: true,
          toolCount: customIndex ? customIndex.filter((t) => t.appId === c.id).length : null,
          configured: true,
        })),
      ],
    };
  });

  // Integration detail: metadata + the tools it exposes.
  app.get<{ Params: { integration: string } }>(
    "/api/integrations/:integration",
    async (request, reply) => {
      const user = await authenticate(request);
      if (!user) {
        return reply.status(401).send({ error: "Unauthorized" });
      }
      const integration = request.params.integration;
      const customId = idFromIntegrationKey(integration);
      if (customId) {
        const app = await getCustomApp(user.userId, customId);
        if (!app) return reply.status(404).send({ error: "Integration not found" });
        const tools = (await ensureIndex(user.userId)).filter((t) => t.appId === customId);
        return {
          name: integrationKey(app.id),
          version: "MCP",
          displayName: app.name,
          description: `Custom MCP server at ${app.baseUrl}`,
          authType: isHeadersApp(app) ? "apikey" : "oauth2",
          headerNames: isHeadersApp(app) ? (app.headers ?? []).map((h) => h.name) : undefined,
          custom: true,
          tools: tools.map((t) => ({ name: t.name, description: t.description })),
        };
      }
      const integ = registry.getIntegration(integration);
      if (!integ) {
        return reply.status(404).send({ error: "Integration not found" });
      }
      const detailRecipe = recipeOf(integ.name);
      return {
        name: integ.name,
        version: integ.version,
        displayName: integ.displayName,
        description: integ.description,
        categories: integ.categories,
        logo: resolveLogo(integ),
        authType: integ.auth.type,
        instance: integ.auth.type === "oauth2" || integ.auth.type === "cookie" ? integ.auth.instance : undefined,
        apikeyFields: integ.auth.type === "apikey" ? integ.auth.fields : undefined,
        autoReconnect: detailRecipe ? { credentials: detailRecipe.credentials ?? [] } : undefined,
        tools: registry.listToolsByIntegration(integration).map((t) => ({
          name: t.name,
          description: t.description,
          effect: effectOf(t),
        })),
      };
    }
  );

  // Serve a plugin's bundled logo file. Public (no auth) so an <img src> works
  // without an Authorization header; logos aren't sensitive.
  app.get<{ Params: { integration: string } }>(
    "/api/integrations/:integration/logo",
    async (request, reply) => {
      const integration = request.params.integration;
      const integ = registry.getIntegration(integration);
      const dir = registry.getPluginDir(integration);
      if (!integ?.logo || isUrl(integ.logo) || !dir) {
        return reply.status(404).send({ error: "No logo" });
      }
      // basename() defuses any path traversal in the manifest's logo field.
      const file = path.join(dir, path.basename(integ.logo));
      if (!fs.existsSync(file)) {
        return reply.status(404).send({ error: "No logo" });
      }
      reply.header("Content-Type", contentType(file));
      reply.header("Cache-Control", "public, max-age=86400");
      return reply.send(fs.readFileSync(file));
    }
  );

  app.get("/api/auth/:integration", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) {
      return reply.status(401).send({ error: "Unauthorized" });
    }
    const { integration } = request.params as { integration: string };

    // Custom apps connect through the same /api/auth/:integration endpoint as
    // native apps — the integration name is the `custom:<id>` key.
    const customId = idFromIntegrationKey(integration);
    if (customId) {
      const app = await getCustomApp(user.userId, customId);
      if (!app) return reply.status(404).send({ error: "Integration not found" });
      if (isHeadersApp(app)) {
        return reply.status(400).send({ error: "This app uses static headers; there is nothing to connect" });
      }
      try {
        const binding = makeBinding();
        const url = await buildCustomAppAuthUrl(user.userId, app, binding);
        setConnectBindingCookie(reply, integration, binding, `/api/custom-apps/${customId}/callback`);
        return { type: "oauth2", url };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.status(503).send({ error: message });
      }
    }

    const integ = registry.getIntegration(integration);
    if (!integ) {
      return reply.status(404).send({ error: "Integration not found" });
    }

    if (integ.auth.type === "none") {
      return { type: "none", connected: true };
    }

    if (integ.auth.type === "cookie") {
      const q = queryInstanceUrl(request.query, reply);
      if (!q) return reply;
      const instanceUrl = q.value;
      if (await refusedInstanceWithoutPortal(request, reply, user.userId, instanceUrl)) return reply;
      try {
        return await startCookieConnect(user.userId, integration, integ.auth, { instanceUrl });
      } catch (err) {
        if (err instanceof CookieConnectError) return sendCookieConnectError(reply, err);
        const retry = sendBrowserRetry(reply, err);
        if (retry) return retry;
        throw err;
      }
    }

    if (integ.auth.type === "oauth2") {
      const q = queryInstanceUrl(request.query, reply);
      if (!q) return reply;
      try {
        const url = await startPluginOAuth(reply, user.userId, integration, { instanceUrl: q.value });
        return { type: "oauth2", url };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.status(503).send({ error: message });
      }
    }

    if (integ.auth.type === "apikey") {
      // Hand the portal the field spec so it can render the connect form; the
      // user POSTs the values back to /api/auth/apikey/:integration.
      return { type: "apikey", fields: integ.auth.fields };
    }

    const state = await createAuthState(user.userId, integration);
    return { state };
  });

  // API-key connect: store the user-supplied credential + config fields. The
  // field flagged `secret` becomes the encrypted access token; the rest are
  // persisted as per-connection config (read by tools via ctx.getConfig()).
  app.post<{ Params: { integration: string }; Body: { values?: Record<string, string> } }>(
    "/api/auth/apikey/:integration",
    async (request, reply) => {
      const user = await authenticate(request);
      if (!user) return reply.status(401).send({ error: "Unauthorized" });

      const { integration } = request.params;
      const integ = registry.getIntegration(integration);
      if (!integ || integ.auth.type !== "apikey") {
        return reply.status(404).send({ error: "API-key integration not found" });
      }

      // With several accounts this would overwrite the default's key in place.
      if (await refusedWithoutPortal(request, reply, user.userId, integration)) return reply;

      const values = request.body?.values ?? {};
      const secretField = integ.auth.fields.find((f) => f.secret);
      if (!secretField) {
        return reply.status(500).send({ error: "Integration has no secret field" });
      }

      // Validate: required (non-optional) fields must be present; any enum
      // field that *is* supplied must match its options.
      for (const f of integ.auth.fields) {
        const v = (values[f.key] ?? "").trim();
        if (!v) {
          if (f.optional) continue;
          return reply.status(400).send({ error: `Missing required field: ${f.label}` });
        }
        if (f.options && !f.options.includes(v)) {
          return reply.status(400).send({ error: `${f.label} must be one of: ${f.options.join(", ")}` });
        }
      }

      const secret = values[secretField.key].trim();
      const configFields: Record<string, string> = {};
      for (const f of integ.auth.fields) {
        if (f.secret) continue;
        const v = (values[f.key] ?? "").trim();
        // Skip optional fields left blank — don't persist empty strings.
        if (!v) continue;
        configFields[f.key] = v;
      }

      const keyedId = await storeToken(user.userId, integration, {
        accessToken: secret,
        scopes: "",
        config: Object.keys(configFields).length ? JSON.stringify(configFields) : undefined,
      });
      // The credential behind a pinned account was replaced in place, and an API
      // key carries no identity to check: delegated Spaces pinned to it pause
      // until the owner confirms them again.
      await pauseSpacesPinnedTo(user.userId, integration, keyedId, "its API key was replaced").catch((e) =>
        request.log.warn({ integration, err: e instanceof Error ? e.message : String(e) }, "pausing delegated Spaces failed")
      );
      // No markConnected(): apikey connect is synchronous (no PENDING record to
      // flip). The stored token alone makes /api/connections report connected.
      return { success: true };
    }
  );

  // Plugin OAuth callback (generic — works for any oauth2 plugin
  // whose creds are wired in getPluginOAuthCreds). Namespaced under
  // /plugin/ to avoid colliding with /api/auth/google/callback (SSO).
  app.get("/api/auth/plugin/:integration/callback", async (request, reply) => {
    const { integration } = request.params as { integration: string };
    const { code, state, error } = request.query as Record<string, string>;
    const callbackPath = `/api/auth/plugin/${integration}/callback`;
    // Keyed by this flow's state, with the old per-integration cookie accepted
    // for a flow a not-yet-updated worker started.
    const binding = readConnectBindingForState(request, (request.query as Record<string, string>).state, integration);
    // One-time: clear it on every exit so it can't be replayed.
    clearConnectBindingForState(reply, (request.query as Record<string, string>).state, integration, callbackPath);

    // Every exit is a redirect to the portal's result page carrying a status
    // code, never a message. The provider's `error` and any exception text are
    // attacker-influenced and this URL is shown to a human — they go to the log
    // instead, where an operator can still read them.
    const result = (
      status: "ok" | "denied" | "expired" | "failed" | "mismatch",
      done?: { account: string; existing: boolean }
    ) => {
      const url = new URL(config.PORTAL_URL);
      url.pathname = `${url.pathname.replace(/\/$/, "")}/connected/${encodeURIComponent(integration)}`;
      url.searchParams.set("status", status);
      // Which account the flow ended on, so the portal can ask the person to name it.
      if (done && config.MULTI_ACCOUNT_ENABLED) {
        url.searchParams.set("account", done.account);
        url.searchParams.set("existing", done.existing ? "1" : "0");
      }
      return reply.redirect(url.toString());
    };

    if (error) {
      request.log.warn({ integration, providerError: error }, "plugin oauth callback: provider error");
      return result(error === "access_denied" ? "denied" : "failed");
    }
    if (!code || !state) {
      request.log.warn({ integration }, "plugin oauth callback: missing code or state");
      return result("failed");
    }

    try {
      const done = await handlePluginCallback(integration, code, state, binding);
      await markConnected(done.userId, integration, done.connectId, { account: done.account, label: done.label });
      // A reconnect that could not verify who signed in: delegated Spaces pinned
      // to this account stop until the owner confirms them again.
      if (done.needsSpacePause) {
        await pauseSpacesPinnedTo(done.userId, integration, done.connectionId, "a reconnect could not verify the account").catch((e) =>
          request.log.warn({ integration, err: e instanceof Error ? e.message : String(e) }, "pausing delegated Spaces failed")
        );
      }
      return result("ok", { account: done.account, existing: done.existing });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof AccountMismatchError) {
        request.log.warn({ integration, connectionId: err.connectionId }, "plugin oauth callback: reconnect came back as a different account");
        return result("mismatch");
      }
      request.log.warn({ integration, err: message }, "plugin oauth callback failed");
      // handlePluginCallback throws this exact string when the pending_auth row
      // is missing or names another integration — the expired-link case, which
      // is worth telling the human apart from a genuine failure.
      return result(message === "Invalid state" ? "expired" : "failed");
    }
  });

  // Cookie auth capture
  app.post("/api/auth/cookie/:integration/capture", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) return reply.status(401).send({ error: "Unauthorized" });

    const { integration } = request.params as { integration: string };
    const integ = registry.getIntegration(integration);
    if (!integ || integ.auth.type !== "cookie") {
      return reply.status(404).send({ error: "Cookie integration not found" });
    }

    if (await refusedWithoutPortal(request, reply, user.userId, integration)) return reply;
    try {
      // The plan made when this connect started; without one (expired, or a
      // capture with no start) the same rules decide it now, with no new instance.
      const plan =
        getCookieConnectPlan(user.userId, integration) ?? (await planCookieConnect(user.userId, integration, integ.auth));
      if (await refusedPlanWithoutPortal(request, reply, user.userId, integration, integ.auth, plan)) return reply;
      const done = await commitCookieConnect(user.userId, integration, integ.auth, plan);
      await clearFailureIfPortal(request, user.userId, integration, { connectionId: done.connectionId });
      if (done.account !== undefined) {
        await markConnected(user.userId, integration, undefined, { account: done.account, label: done.label });
      } else {
        await markConnected(user.userId, integration);
      }
      markConnectEnded(user.userId);
      return { success: true, cookieCount: done.cookieCount };
    } catch (err) {
      if (err instanceof CookieConnectError) return sendCookieConnectError(reply, err);
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(400).send({ error: message });
    }
  });

  // Export a stored cookie-auth session as a portable bundle. Lets a user
  // capture on a machine whose egress IP the login provider accepts (e.g. a
  // residential ISP) and move the live session to a headless/in-cluster
  // workbench that the provider would otherwise block. Authed — the bundle
  // contains live session cookies, returned only to its owner.
  app.get<{ Params: { integration: string } }>(
    "/api/integrations/:integration/session/export",
    async (request, reply) => {
      const user = await authenticate(request);
      if (!user) return reply.status(401).send({ error: "Unauthorized" });
      const { integration } = request.params;
      const integ = registry.getIntegration(integration);
      if (!integ || integ.auth.type !== "cookie") {
        return reply.status(404).send({ error: "Cookie integration not found" });
      }
      const rowId = await cookieRowId(user.userId, integration);
      const session = rowId === null ? null : await getCookies(user.userId, integration, { connectionId: rowId });
      if (!session || rowId === null) return reply.status(404).send({ error: "No session to export. Connect the integration first." });
      // A row on a host other than the manifest's own holds a session for a
      // host a person chose: only that person (portal session) may take it out.
      const rowConfig = await getConnectionConfig(user.userId, integration, { connectionId: rowId });
      if (
        connectionHost(integ.auth, rowConfig) !== connectionHost(integ.auth, null) &&
        !(await isPortalSessionFor(request, user.userId))
      ) {
        return reply.status(403).send({
          error: "PORTAL_SESSION_REQUIRED",
          message: "This session is for an instance other than the integration's default host. Export it from the portal.",
        });
      }
      return { integration, session };
    }
  );

  // Import a cookie-auth session bundle (from /session/export elsewhere) and
  // store it under the caller, marking the integration connected.
  app.post<{
    Params: { integration: string };
    Body: { session?: CookieData | CookieData["cookies"] } | CookieData["cookies"];
  }>(
    "/api/integrations/:integration/session/import",
    async (request, reply) => {
      const user = await authenticate(request);
      if (!user) return reply.status(401).send({ error: "Unauthorized" });
      const { integration } = request.params;
      const integ = registry.getIntegration(integration);
      if (!integ || integ.auth.type !== "cookie") {
        return reply.status(404).send({ error: "Cookie integration not found" });
      }
      if (await refusedWithoutPortal(request, reply, user.userId, integration)) return reply;
      // Accept a bare cookie array (no { cookies } wrapper) at either the body
      // root or under `session`, and normalize it into a CookieData bundle.
      const body = request.body;
      const raw = Array.isArray(body) ? body : body?.session;
      const session: Partial<CookieData> | undefined = Array.isArray(raw) ? { cookies: raw } : raw;
      if (!session || !Array.isArray(session.cookies) || session.cookies.length === 0) {
        return reply.status(400).send({ error: "Invalid session bundle: expected non-empty { cookies } or a cookie array." });
      }
      const data: CookieData = {
        domain: session.domain ?? integ.auth.targetDomain,
        cookies: session.cookies,
        capturedAt: session.capturedAt ?? Math.floor(Date.now() / 1000),
      };
      const id = await storeCookies(user.userId, integration, data);
      // Import accepts an API key: only a portal session ends the cooldown.
      await clearFailureIfPortal(request, user.userId, integration, { connectionId: id });
      await markConnected(user.userId, integration);
      markConnectEnded(user.userId);
      return { success: true, cookieCount: data.cookies.length };
    }
  );

  // Reset (wipe) the caller's persistent browser profile — logs them out of all
  // sites in the capture browser. Per-user, not per-integration.
  app.post("/api/browser-session/reset", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) return reply.status(401).send({ error: "Unauthorized" });
    try {
      await resetBrowserProfile(user.userId);
      return { success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("BROWSER_SESSION_BUSY")) {
        return reply.status(409).send({ error: "A browser session is active. Finish or cancel it first." });
      }
      return reply.status(400).send({ error: message });
    }
  });

  // Mint a user-initiated live-view link for the per-user browser session.
  // Mirrors the browser_live_url meta-tool (the agent path) but is driven from
  // the portal: ensures a warm session, optionally navigates to a URL, and
  // returns a short-lived /browser?t= link the user opens to take over by hand.
  app.post("/api/browser-session/live-url", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) return reply.status(401).send({ error: "Unauthorized" });
    const { url } = (request.body ?? {}) as { url?: string };
    if (url !== undefined && typeof url !== "string") {
      return reply.status(400).send({ error: "url must be a string" });
    }
    if (url && !isUrl(url)) {
      return reply.status(400).send({ error: "url must be http(s)" });
    }
    // Loopback is where chromium's debug endpoint lives (auth/browser-url.ts).
    if (url && !isAgentNavigableUrl(url)) {
      return reply.status(400).send({ error: "url must not point at a loopback host" });
    }
    try {
      const s = await defaultTab(user.userId);
      if (url) await navigate(s, url);
      const rec = await createPending({
        userId: user.userId,
        integration: "__browser__",
        // "cookie" is a stand-in: ConnectionType has no browser member, and
        // type is never read back for a "__browser__" record.
        type: "cookie",
        ttlSeconds: config.CONNECT_TTL_SECONDS,
      });
      const token = await signConnectToken(
        { connectionId: rec.connectionId, userId: user.userId, integration: "__browser__", sessionId: user.userId },
        config.CONNECT_TTL_SECONDS
      );
      return { url: `${config.PORTAL_URL}/browser?t=${token}` };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("BROWSER_SESSION_BUSY")) {
        return reply.status(409).send({ error: "A cookie capture is in progress. Finish or cancel it first." });
      }
      const retry = sendBrowserRetry(reply, err);
      if (retry) return retry;
      return reply.status(400).send({ error: message });
    }
  });

  // Cookie auth cancel
  app.post("/api/auth/cookie/:integration/cancel", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) return reply.status(401).send({ error: "Unauthorized" });
    // Capture shares the per-user browser session, which browser-use may also be
    // driving — do not kill it here. The idle reaper reclaims it on its own.
    markConnectEnded(user.userId);
    return { success: true };
  });

  // Connect-link handshake. A connect link names an integration and the
  // workbench user it was minted for; it is a claim, not a capability. The
  // human redeeming it must prove they own that same workbench account. Only
  // after the match does any side effect run — warming a browser session or
  // writing a pending_auth row before that point is what let a link minted for
  // account A capture a credential belonging to whoever opened it.
  app.post<{ Body: { token?: string } }>("/api/connect/redeem", async (request, reply) => {
    // Session first, so an unauthenticated hit never spends a valid link.
    const user = await authenticate(request);
    if (!user) return reply.status(401).send({ error: "AUTH_REQUIRED" });

    const token = request.body?.token;
    if (!token) return reply.status(401).send({ error: "LINK_INVALID" });

    let payload;
    try {
      payload = await verifyConnectToken(token);
    } catch {
      return reply.status(401).send({ error: "LINK_INVALID" });
    }

    // The mismatch check runs before redeemPending, so a wrong-account attempt
    // leaves the link usable by its rightful owner.
    if (payload.userId !== user.userId) {
      return reply.status(403).send({ error: "ACCOUNT_MISMATCH", integration: payload.integration });
    }

    const rec = await getPending(payload.connectionId);
    if (!rec || rec.userId !== payload.userId) {
      return reply.status(410).send({ error: "LINK_CONSUMED" });
    }
    if (!(await redeemPending(payload.connectionId))) {
      return reply.status(410).send({ error: "LINK_CONSUMED" });
    }

    if (payload.integration === "__browser__") {
      try {
        // Warms the browser on this replica. The portal sends the routing key
        // on this call too, so it lands where the live view will.
        await ensureSession(user.userId);
        return {
          type: "browser",
          cdpProxyUrl: "/api/browser-session/cdp",
        };
      } catch (err) {
        // The link is spent by now. Warming was only a head start: the live
        // view starts the browser itself on its first command and retries a
        // busy one, so a retryable failure here still opens the view.
        if (browserRetryable(err)) return { type: "browser", cdpProxyUrl: "/api/browser-session/cdp" };
        return reply.status(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }

    const integ = registry.getIntegration(payload.integration);
    if (!integ) return reply.status(404).send({ error: "Integration not found" });

    if (integ.auth.type === "cookie") {
      try {
        // A link carries no instance: an add opens the default instance, a
        // reconnect the account's own.
        const started = await startCookieConnect(user.userId, payload.integration, integ.auth, { intent: rec.intent });
        return {
          type: "cookie",
          integration: payload.integration,
          loginUrl: started.loginUrl,
          cdpProxyUrl: started.cdpProxyUrl,
        };
      } catch (err) {
        if (err instanceof CookieConnectError) return sendCookieConnectError(reply, err);
        const retry = sendBrowserRetry(reply, err);
        if (retry) return retry;
        return reply.status(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (integ.auth.type === "oauth2") {
      try {
        const url = await startPluginOAuth(reply, user.userId, payload.integration, {
          intent: rec.intent,
          connectId: payload.connectionId,
        });
        return { type: "oauth2", url };
      } catch (err) {
        return reply.status(503).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }

    return reply.status(400).send({ error: "Integration is not connectable by link" });
  });

  // Capture the cookies now present in the user's warm browser session. The
  // portal session proves who is asking; the link token says which pending
  // connection they are completing. Both must name the same user — checking
  // only the link is what let a third party's login be stored under someone
  // else's account.
  app.post<{ Body: { token?: string } }>("/api/connect/capture", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) return reply.status(401).send({ error: "AUTH_REQUIRED" });

    const linkToken = request.body?.token;
    if (!linkToken) return reply.status(401).send({ error: "LINK_INVALID" });

    let payload;
    try { payload = await verifyConnectToken(linkToken); }
    catch { return reply.status(401).send({ error: "LINK_INVALID" }); }

    if (payload.userId !== user.userId) {
      return reply.status(403).send({ error: "ACCOUNT_MISMATCH", integration: payload.integration });
    }

    const integ = registry.getIntegration(payload.integration);
    if (!integ || integ.auth.type !== "cookie") {
      return reply.status(404).send({ error: "Cookie integration not found" });
    }
    try {
      const plan =
        getCookieConnectPlan(user.userId, payload.integration) ??
        (await planCookieConnect(user.userId, payload.integration, integ.auth));
      if (await refusedPlanWithoutPortal(request, reply, user.userId, payload.integration, integ.auth, plan)) return reply;
      const done = await commitCookieConnect(user.userId, payload.integration, integ.auth, plan);
      await clearFailureIfPortal(request, user.userId, payload.integration, { connectionId: done.connectionId });
      if (done.account !== undefined) {
        await markConnected(user.userId, payload.integration, payload.connectionId, { account: done.account, label: done.label });
      } else {
        await markConnected(user.userId, payload.integration, payload.connectionId);
      }
      markConnectEnded(user.userId);
      return { success: true, cookieCount: done.cookieCount };
    } catch (err) {
      if (err instanceof CookieConnectError) return sendCookieConnectError(reply, err);
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(400).send({ error: message });
    }
  });

  // Connection status per integration
  app.get("/api/connections", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const integrations = registry.listIntegrations();
    // Accounts per integration, additive: one account (or none) is 0 or 1 and
    // nothing else about an entry changes.
    const accountRows = await db.all<{ id: number; integration: string; label: string | null; account: string; is_default: unknown }>(
      "SELECT id, integration, label, account, is_default FROM connections WHERE user_id = ? ORDER BY is_default DESC, id ASC",
      [user.userId]
    );
    const byIntegration = new Map<string, typeof accountRows>();
    for (const r of accountRows) byIntegration.set(r.integration, [...(byIntegration.get(r.integration) ?? []), r]);
    const connections = await Promise.all(
      integrations.map(async (i) => {
        const rows = byIntegration.get(i.name) ?? [];
        // No row means nothing to look up: most of the ~35 integrations are
        // unconnected, and each lookup is several queries plus a decrypt.
        if (rows.length === 0) return { name: i.name, connected: i.auth.type === "none", accounts: 0 };
        const isDef = (v: unknown) => v === true || v === 1;
        const def = rows.find((r) => isDef(r.is_default));
        return {
          name: i.name,
          connected:
            i.auth.type === "none"
              ? true
              : i.auth.type === "cookie"
                ? // Any account with a usable jar, as list_integrations counts it.
                  [...(await validCookieRows(user.userId, i.name, rows.map((r) => r.id))).values()].some(Boolean)
                : // With several accounts and no default, getToken has no single answer: any account counts.
                  !!(await getToken(user.userId, i.name)) || (config.MULTI_ACCOUNT_ENABLED && rows.length > 1),
          autoReconnect: i.auth.type === "cookie" ? await autoReconnectStatus(user.userId, i.name) : undefined,
          accounts: rows.length,
          ...(rows.length > 1 ? { defaultLabel: def ? (def.label ?? def.account) : null } : {}),
        };
      })
    );
    const customApps = await listCustomApps(user.userId);
    const customConnections = await Promise.all(
      customApps.map(async (c) => ({
        name: integrationKey(c.id),
        connected: await isCustomAppConnected(user.userId, c),
      }))
    );
    return { connections: [...connections, ...customConnections] };
  });

  // Accounts of one integration. Portal session only: choosing which account an
  // agent acts as, or removing one, is a human decision, so an API key or OAuth
  // bearer (the agent's credential) is refused. Management routes answer 404 until
  // MULTI_ACCOUNT_ENABLED; the list stays available (it shows the one row).
  const accountView = (a: Awaited<ReturnType<typeof listAccounts>>[number]) => ({
    id: a.id,
    account: a.account,
    label: a.label,
    labelCustom: a.labelCustom,
    remoteId: a.remoteId,
    isDefault: a.isDefault,
    connected: a.connected,
    expiresAt: a.expiresAt,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  });

  app.get<{ Params: { integration: string } }>("/api/connections/:integration/accounts", async (request, reply) => {
    const userId = await authenticatePortal(request, reply, "Accounts are managed from the portal only.");
    if (!userId) return;
    const integration = request.params.integration;
    const accounts = await listAccounts(userId, integration);
    const auth = registry.getIntegration(integration)?.auth;
    if (auth?.type !== "cookie") return { accounts: accounts.map(accountView) };
    // listAccounts counts any stored jar as connected; for cookies the truth is
    // whether the jar is still usable, the same rule the Apps list uses.
    const valid = await validCookieRows(userId, integration, accounts.map((a) => a.id));
    // A cookie integration with an instance: each account's host, so the
    // portal can tell which instances already have an account (and show it on
    // the row). With a reconnect recipe: each account's own auto-reconnect
    // state, since bindings and outcomes live on the connection row.
    const rows = auth.instance
      ? await db.all<{ id: number; config: string | null }>(
          "SELECT id, config FROM connections WHERE user_id = ? AND integration = ?",
          [userId, integration]
        )
      : [];
    const hostOf = new Map(rows.map((r) => [r.id, auth.instance ? connectionHost(auth, r.config) : null]));
    const recipe = recipeOf(integration);
    return {
      accounts: await Promise.all(
        accounts.map(async (a) => ({
          ...accountView(a),
          connected: valid.get(a.id) ?? false,
          ...(auth.instance ? { instanceHost: hostOf.get(a.id) ?? null } : {}),
          ...(recipe
            ? { autoReconnect: reconnectView(recipe, await getReconnectState(userId, integration, { connectionId: a.id })) }
            : {}),
        }))
      ),
    };
  });

  const ownedAccountId = (raw: string): number | null => (/^\d{1,12}$/.test(raw) ? Number(raw) : null);

  app.put<{ Params: { integration: string; id: string } }>(
    "/api/connections/:integration/accounts/:id/default",
    async (request, reply) => {
      const userId = await authenticatePortal(request, reply, "Accounts are managed from the portal only.");
      if (!userId) return;
      if (!config.MULTI_ACCOUNT_ENABLED) return reply.status(404).send({ error: "Not found" });
      const id = ownedAccountId(request.params.id);
      if (id === null || !(await setDefaultAccount(userId, request.params.integration, id))) {
        return reply.status(404).send({ error: "Account not found" });
      }
      return { success: true };
    }
  );

  app.put<{ Params: { integration: string; id: string }; Body: { label?: unknown } }>(
    "/api/connections/:integration/accounts/:id",
    async (request, reply) => {
      const userId = await authenticatePortal(request, reply, "Accounts are managed from the portal only.");
      if (!userId) return;
      if (!config.MULTI_ACCOUNT_ENABLED) return reply.status(404).send({ error: "Not found" });
      const raw = request.body?.label;
      if (typeof raw !== "string") return reply.status(400).send({ error: "label must be a string" });
      // Display text only: no control characters, at most 60 characters. Empty clears it.
      const label = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
      if (label.length > 60) return reply.status(400).send({ error: "label must be 60 characters or fewer" });
      const id = ownedAccountId(request.params.id);
      if (id === null || !(await renameAccountLabel(userId, request.params.integration, id, label || null))) {
        return reply.status(404).send({ error: "Account not found" });
      }
      return { success: true, label: label || null };
    }
  );

  app.delete<{ Params: { integration: string; id: string } }>(
    "/api/connections/:integration/accounts/:id",
    async (request, reply) => {
      const userId = await authenticatePortal(request, reply, "Accounts are managed from the portal only.");
      if (!userId) return;
      if (!config.MULTI_ACCOUNT_ENABLED) return reply.status(404).send({ error: "Not found" });
      const id = ownedAccountId(request.params.id);
      const owned = id === null ? [] : (await listAccounts(userId, request.params.integration)).filter((a) => a.id === id);
      if (id === null || owned.length === 0) return reply.status(404).send({ error: "Account not found" });
      await deleteToken(userId, request.params.integration, { connectionId: id });
      return { success: true };
    }
  );

  // Start the provider OAuth flow for adding or reconnecting one account. The
  // legacy GET /api/auth/:integration stays the one-account path.
  app.post<{ Params: { integration: string }; Querystring: { intent?: string; instanceUrl?: string } }>(
    "/api/auth/plugin/:integration/start",
    async (request, reply) => {
      const userId = await authenticatePortal(request, reply, "Accounts are connected from the portal only.");
      if (!userId) return;
      if (!config.MULTI_ACCOUNT_ENABLED) return reply.status(404).send({ error: "Not found" });
      const { integration } = request.params;
      const integ = registry.getIntegration(integration);
      if (!integ || (integ.auth.type !== "oauth2" && integ.auth.type !== "cookie")) {
        return reply.status(404).send({ error: "OAuth or cookie integration not found" });
      }
      const intent = request.query.intent;
      if (!parseConnectIntent(intent)) return reply.status(400).send({ error: "intent must be add or reconnect:<id>" });
      const q = queryInstanceUrl(request.query, reply);
      if (!q) return reply;
      if (integ.auth.type === "cookie") {
        // The live view opens on this instance's login page; capture stores to
        // the new or chosen row (auth/cookie-connect.ts).
        try {
          return await startCookieConnect(userId, integration, integ.auth, { instanceUrl: q.value, intent });
        } catch (err) {
          if (err instanceof CookieConnectError) return sendCookieConnectError(reply, err);
          const retry = sendBrowserRetry(reply, err);
          if (retry) return retry;
          return reply.status(400).send({ error: err instanceof Error ? err.message : String(err) });
        }
      }
      try {
        const url = await startPluginOAuth(reply, userId, integration, { instanceUrl: q.value, intent });
        return { type: "oauth2", url };
      } catch (err) {
        return reply.status(503).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Bind vault entries to a recipe's credential slots. Portal session only:
  // which vault secret gets typed into a login form is a credential-routing
  // decision, so an API key / OAuth bearer (the agent's credential) is refused.
  app.put<{ Params: { integration: string }; Querystring: { connectionId?: string }; Body: { bindings?: unknown } }>(
    "/api/connections/:integration/reconnect",
    async (request, reply) => {
      const userId = await authenticatePortal(
        request,
        reply,
        "Reconnect bindings are changed from the portal only."
      );
      if (!userId) return;
      const { integration } = request.params;
      const r = recipeOf(integration);
      if (!r) return reply.status(404).send({ error: "Integration has no auto-reconnect recipe" });
      const raw = request.body?.bindings;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return reply.status(400).send({ error: "bindings must be an object" });
      }
      // Each account of a multi-account cookie integration keeps its own
      // bindings; ?connectionId= names one, omitted is the default row.
      let sel: { connectionId: number } | undefined;
      if (request.query.connectionId !== undefined) {
        const id = ownedAccountId(request.query.connectionId);
        if (id === null || !(await listAccounts(userId, integration)).some((a) => a.id === id)) {
          return reply.status(404).send({ error: "Account not found" });
        }
        sel = { connectionId: id };
      }
      const declared = new Set((r.credentials ?? []).map((c) => c.key));
      const owned = new Set((await listSecrets(userId)).map((s) => s.name));
      const current = (await getReconnectState(userId, integration, sel)).bindings ?? {};
      const next: Record<string, string> = { ...current };
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (!declared.has(k)) return reply.status(400).send({ error: `Unknown credential: ${k}` });
        if (v === "") {
          delete next[k];
          continue;
        }
        if (typeof v !== "string" || !owned.has(v)) {
          return reply.status(400).send({ error: `No vault entry named ${String(v)}` });
        }
        next[k] = v;
      }
      const row = await db.get(
        "SELECT 1 AS one FROM connections WHERE user_id = ? AND integration = ? ORDER BY is_default DESC, id ASC LIMIT 1",
        [userId, integration]
      );
      if (!row) {
        return reply.status(409).send({ error: "Connect the integration first" });
      }
      // New bindings deserve a try on the next call: a failure recorded under
      // the old ones no longer predicts anything, so drop its cooldown.
      const prev = await getReconnectState(userId, integration, sel);
      const changed = JSON.stringify(prev.bindings ?? {}) !== JSON.stringify(next);
      await updateReconnectState(
        userId,
        integration,
        {
          bindings: next,
          ...(changed ? { clearedAt: Date.now() } : {}),
          ...(changed && prev.last && !prev.last.ok ? { last: undefined } : {}),
        },
        sel
      );
      return { success: true };
    }
  );

  // Disconnect: drop stored creds (OAuth tokens or cookies) for one integration.
  app.delete<{ Params: { integration: string } }>(
    "/api/connections/:integration",
    async (request, reply) => {
      const user = await authenticate(request);
      if (!user) {
        return reply.status(401).send({ error: "Unauthorized" });
      }
      const { integration } = request.params;
      // Custom apps disconnect by dropping their stored OAuth token.
      const customId = idFromIntegrationKey(integration);
      if (customId) {
        const app = await getCustomApp(user.userId, customId);
        if (!app) return reply.status(404).send({ error: "Integration not found" });
        if (isHeadersApp(app)) {
          return reply.status(400).send({ error: "Headers apps have no connection to disconnect — delete the app instead" });
        }
        evictSession(user.userId, app.baseUrl);
        await deleteToken(user.userId, integration);
        invalidateIndex(user.userId);
        return { success: true };
      }
      const integ = registry.getIntegration(integration);
      if (!integ) {
        return reply.status(404).send({ error: "Integration not found" });
      }
      if (integ.auth.type === "none") {
        return reply.status(400).send({ error: "Built-in integration cannot be disconnected" });
      }
      if (await refusedWithoutPortal(request, reply, user.userId, integration)) return reply;
      // Both delete the same connections row; branch by auth type for clarity.
      if (integ.auth.type === "cookie") {
        // The row carries the reconnect cooldown, and import takes an API key:
        // an agent deleting then re-importing would reset it. Only a portal
        // session may clear a cooldown (the runner also remembers the run
        // in-process: auth/reconnect/runner.ts).
        if (
          recipeOf(integration) &&
          !canAttemptReconnect(await getReconnectState(user.userId, integration)) &&
          !(await isPortalSessionFor(request, user.userId))
        ) {
          return reply.status(409).send({
            error: "RECONNECT_COOLDOWN",
            message: "Auto-reconnect is cooling down after an attempt. Disconnect from the portal, or retry later.",
          });
        }
        await deleteCookies(user.userId, integration);
      } else {
        await deleteToken(user.userId, integration);
      }
      return { success: true };
    }
  );

  // --- Custom apps (per-user external MCP servers, exposed as apps) ---

  app.post<{ Body: { name?: string; baseUrl?: string; authType?: "oauth" | "headers"; headers?: unknown } }>("/api/custom-apps", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) return reply.status(401).send({ error: "Unauthorized" });
    if (!(await can(user.userId, "custom_apps.create"))) {
      return reply.status(403).send({ error: "custom_apps_disabled" });
    }

    if (request.body?.authType === "headers") {
      try {
        const created = await createHeadersApp({
          userId: user.userId,
          name: request.body.name ?? "",
          baseUrl: request.body.baseUrl ?? "",
          headers: request.body.headers,
        });
        invalidateIndex(user.userId);
        return {
          app: {
            id: created.id, name: created.name, baseUrl: created.baseUrl,
            integration: integrationKey(created.id), authType: "headers" as const,
            headerNames: (created.headers ?? []).map((h) => h.name),
          },
        };
      } catch (err) {
        if (err instanceof HeadersAppError) return reply.status(err.status).send({ error: err.message });
        throw err;
      }
    }

    const name = (request.body?.name ?? "").trim();
    const baseUrl = (request.body?.baseUrl ?? "").trim();
    if (!name || !baseUrl) return reply.status(400).send({ error: "name and baseUrl are required" });
    if (name.length > 64) return reply.status(400).send({ error: "name too long" });

    // Name is unique per user (it becomes the tool namespace); the UNIQUE
    // constraint backs this, but a friendly message beats a raw SQL error.
    if (await getCustomAppByName(user.userId, name)) {
      return reply.status(409).send({ error: `An app named "${name}" already exists` });
    }

    try {
      const normalized = normalizeBaseUrl(baseUrl);
      if (!normalized) return reply.status(400).send({ error: `Invalid or blocked URL: ${baseUrl}` });

      const id = crypto.randomUUID();
      const metadata = await discoverMetadata(normalized);
      const reg = await registerClient(metadata, id);
      const app = await createCustomApp({
        id,
        userId: user.userId,
        name,
        baseUrl: normalized,
        metadata: { ...metadata, authMethod: reg.authMethod },
        clientId: reg.clientId,
        clientSecret: reg.clientSecret,
      });
      return { app: { id: app.id, name: app.name, baseUrl: app.baseUrl, integration: integrationKey(app.id) } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      request.log.warn({ name, err: message }, "custom app register failed");
      return reply.status(400).send({ error: message });
    }
  });

  app.delete<{ Params: { id: string } }>("/api/custom-apps/:id", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) return reply.status(401).send({ error: "Unauthorized" });
    const app = await getCustomApp(user.userId, request.params.id);
    if (!app) return reply.status(404).send({ error: "Custom app not found" });
    evictSession(user.userId, app.baseUrl);
    await deleteCustomApp(user.userId, request.params.id);
    invalidateIndex(user.userId);
    return { success: true };
  });

  app.put<{ Params: { id: string }; Body: { headers?: unknown } }>("/api/custom-apps/:id", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) return reply.status(401).send({ error: "Unauthorized" });
    if (!(await can(user.userId, "custom_apps.create"))) {
      return reply.status(403).send({ error: "custom_apps_disabled" });
    }
    try {
      const updated = await updateHeadersApp({ userId: user.userId, id: request.params.id, headers: request.body?.headers });
      invalidateIndex(user.userId);
      return { app: { id: updated.id, name: updated.name, headerNames: (updated.headers ?? []).map((h) => h.name) } };
    } catch (err) {
      if (err instanceof HeadersAppError) return reply.status(err.status).send({ error: err.message });
      throw err;
    }
  });

  // Provider redirects here after the user authorizes. Lands on the same
  // /connected/:integration handshake page every other app uses.
  app.get<{ Params: { id: string } }>("/api/custom-apps/:id/callback", async (request, reply) => {
    const { id } = request.params;
    const { code, state, error } = request.query as Record<string, string>;
    const integration = integrationKey(id);
    const binding = readConnectBindingCookie(request, integration);
    // One-time: clear it on every exit so it can't be replayed.
    clearConnectBindingCookie(reply, integration, `/api/custom-apps/${id}/callback`);

    const result = (status: "ok" | "denied" | "expired" | "failed") => {
      const url = new URL(config.PORTAL_URL);
      url.pathname = `/connected/${encodeURIComponent(integration)}`;
      url.searchParams.set("status", status);
      return reply.redirect(url.toString());
    };

    if (error) return result(error === "access_denied" ? "denied" : "failed");
    if (!code || !state) return result("failed");

    const app = await getCustomAppById(id);
    if (!app) return result("failed");

    try {
      const { userId } = await handleCustomAppCallback(app, code, state, binding);
      await markConnected(userId, integration);
      invalidateIndex(userId);
      return result("ok");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      request.log.warn({ id, err: message }, "custom app oauth callback failed");
      return result(message === "Invalid state" ? "expired" : "failed");
    }
  });

  // Connected agents: MCP/OAuth clients the user has authorized to reach their
  // workbench. Distinct from /api/connections (workbench → SaaS). One row per
  // client_id.
  app.get("/api/agents", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) {
      return reply.status(401).send({ error: "Unauthorized" });
    }
    return { agents: await listAgents(user.userId) };
  });

  // How far back /api/stats looks. One value, not a query parameter: the
  // number is a product decision, and letting a caller widen it turns a
  // constant-cost summary into an unbounded scan.
  const STATS_WINDOW_DAYS = 30;

  // Tool-call history for the caller — the signed-in human, or an agent
  // holding their `x-workbench-api-key` (authenticate() accepts either, same
  // as every other route here); either way the user id comes from the
  // credential and is never read from input, so asking for someone else's
  // rows is not expressible.
  app.get("/api/activity", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) {
      return reply.status(401).send({ error: "Unauthorized" });
    }
    if (!auditStored()) {
      return { stored: false, events: [], next_cursor: null };
    }

    const raw = request.query as Record<string, string | string[] | undefined>;
    const q = {
      limit: firstQueryValue(raw.limit),
      cursor: firstQueryValue(raw.cursor),
      integration: firstQueryValue(raw.integration),
      status: firstQueryValue(raw.status),
    };

    const requested = Number(q.limit);
    const limit =
      q.limit === undefined || !Number.isFinite(requested)
        ? 50
        : Math.min(100, Math.max(1, Math.floor(requested)));

    let cursor: { createdAt: number; id: number } | undefined;
    if (q.cursor) {
      const decoded = decodeCursor(q.cursor);
      if (!decoded) {
        return reply.status(400).send({ error: "invalid_cursor" });
      }
      cursor = decoded;
    }

    const parsed = parseAuditFilters(raw, { person: true });
    if (!parsed.ok) return reply.status(400).send({ error: parsed.error });
    const { status, ...filters } = parsed.filters;

    // Fetch one extra row: its presence is what tells us another page exists,
    // without a second COUNT query.
    const rows = await listAuditEvents({
      userId: user.userId,
      limit: limit + 1,
      cursor,
      integration: q.integration,
      status,
      ...filters,
    });

    const events = rows.slice(0, limit);
    const last = events[events.length - 1];
    const next_cursor = rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null;

    return { stored: true, events, next_cursor };
  });

  app.get("/api/activity/people", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) {
      return reply.status(401).send({ error: "Unauthorized" });
    }
    if (!auditStored()) return { stored: false, people: [] };
    const range = parseAuditRange(request.query as Record<string, string | string[] | undefined>);
    if (!range.ok) return reply.status(400).send({ error: range.error });
    return { stored: true, people: await listActivityPeople(user.userId, range.since, range.until) };
  });

  app.get("/api/stats", async (request, reply) => {
    const user = await authenticate(request);
    if (!user) {
      return reply.status(401).send({ error: "Unauthorized" });
    }
    if (!auditStored()) {
      return {
        stored: false,
        window_days: STATS_WINDOW_DAYS,
        tool_calls: 0,
        success_rate: null,
        most_used_integration: null,
      };
    }
    const s = await summarizeAudit(user.userId, STATS_WINDOW_DAYS);
    return {
      stored: true,
      window_days: STATS_WINDOW_DAYS,
      tool_calls: s.toolCalls,
      success_rate: s.successRate,
      most_used_integration: s.mostUsedIntegration,
    };
  });

  // Revoke an agent: delete the user's refresh tokens for that client (soft
  // revoke — live access tokens lapse at their TTL). Idempotent: returns
  // { revoked: 0 } when there was nothing to remove.
  app.delete<{ Params: { clientId: string } }>(
    "/api/agents/:clientId",
    async (request, reply) => {
      const user = await authenticate(request);
      if (!user) {
        return reply.status(401).send({ error: "Unauthorized" });
      }
      const revoked = await revokeAgent(user.userId, request.params.clientId);
      return { revoked };
    }
  );
}
