import { config } from "../config";
import { normalizeBaseUrl, assertSafeUrl, safeFetch } from "./ssrf";
import { isOwnResource } from "./loop-guard";
import { CustomApp, CustomAppMetadata, integrationKey, setCustomAppAuthMethod } from "./store";
import {
  createAuthState,
  verifyAuthState,
  generateCodeVerifier,
  codeChallengeS256,
  bindingMatches,
} from "../auth/oauth";
import { storeToken, getToken } from "../auth/tokens";

const TOKEN_EXPIRY_SKEW_SECONDS = 30;

export function customAppCallbackUrl(appId: string): string {
  return `${config.SERVER_PUBLIC_URL}/api/custom-apps/${appId}/callback`;
}

async function fetchJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await safeFetch(url, init);
  if (!res.ok) throw new Error(`fetch ${url} -> ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

/** RFC 8414 §3.1: insert the well-known path after the HOST, before any issuer
 * path (issuer https://idp/oauth → https://idp/.well-known/…/oauth). */
function wellKnownUrl(issuer: string, wellKnown: string): string {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/$/, "");
  u.pathname = `${wellKnown}${path}`;
  return u.toString();
}

/**
 * Discover the OAuth authorization-server and protected-resource metadata for
 * a app base URL (MCP auth spec). Well-known paths are host-rooted, so
 * they're built from the origin, not the (possibly path-qualified) base URL.
 */
export async function discoverMetadata(baseUrl: string): Promise<CustomAppMetadata> {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) throw new Error(`Invalid or blocked app URL: ${baseUrl}`);
  const origin = new URL(normalized).origin;
  // Why each discovery fetch failed. Without this a blocked or unreachable host
  // surfaces only as "did not advertise an authorization server".
  const failures: string[] = [];
  const note = (e: unknown) => {
    const m = e instanceof Error ? e.message : String(e);
    if (!failures.includes(m)) failures.push(m);
  };

  // 1. Protected-resource metadata (PRM). Prefer the URL the server advertises
  // in a 401 WWW-Authenticate challenge (resource_metadata=...) — it may be
  // path-qualified or on a separate IdP host. Fall back to origin-root
  // well-known. Also capture the challenge's scope= when present.
  let prmUrl = `${origin}/.well-known/oauth-protected-resource`;
  let challengeScope: string | undefined;
  try {
    const probe = await safeFetch(normalized, { method: "GET" });
    if (probe.status === 401) {
      const www = probe.headers.get("www-authenticate") ?? "";
      const rm = www.match(/resource_metadata="([^"]+)"/);
      if (rm) prmUrl = assertSafeUrl(rm[1], "resource_metadata");
      const sm = www.match(/(?:^|[,\s])scope="([^"]+)"/);
      if (sm) challengeScope = sm[1];
    }
  } catch (e) {
    note(e); // probe is best-effort
  }
  const resourceMeta = await fetchJson(prmUrl).catch((e) => {
    note(e);
    return {} as Record<string, unknown>;
  });
  // This instance's own /mcp, under whatever hostname was typed: its tools are
  // the meta-tools, so execute_tools would call itself through the app. The
  // metadata names what the server is; the URL only names how it was reached.
  if (typeof resourceMeta.resource === "string" && isOwnResource(resourceMeta.resource)) {
    throw new Error("That URL is this workbench's own MCP endpoint. A custom app must be a different MCP server.");
  }

  // 2. Authorization-server metadata: PRM's authorization_servers list (a
  // separate IdP), falling back to the app's own origin.
  const asServers = Array.isArray(resourceMeta.authorization_servers)
    ? (resourceMeta.authorization_servers as unknown[]).filter((s): s is string => typeof s === "string")
    : [];
  let asMeta: Record<string, unknown> = {};
  for (const asUrl of [...asServers, origin]) {
    try {
      const as = assertSafeUrl(asUrl, "authorization_server");
      // RFC 8414 §3.1: the well-known path is inserted after the HOST, not
      // appended to the issuer's own path (issuer https://idp/oauth →
      // https://idp/.well-known/oauth-authorization-server/oauth).
      // OIDC-only IdPs expose openid-configuration instead — fall back.
      try {
        asMeta = await fetchJson(wellKnownUrl(as, "/.well-known/oauth-authorization-server"));
      } catch (e) {
        note(e);
        asMeta = await fetchJson(wellKnownUrl(as, "/.well-known/openid-configuration"));
      }
      if (asMeta.authorization_endpoint || asMeta.token_endpoint) break;
    } catch (e) {
      note(e); // try the next authorization server
    }
  }

  // Scope to request: the PRM's scopes_supported, then the 401 challenge's
  // scope, then the AS's scopes_supported — never blindly every AS scope.
  const scopes = (() => {
    const from = (v: unknown) =>
      Array.isArray(v) ? (v as unknown[]).filter((s): s is string => typeof s === "string") : [];
    const prm = from(resourceMeta.scopes_supported);
    if (prm.length) return prm;
    if (challengeScope) return challengeScope.split(" ").filter(Boolean);
    return from(asMeta.scopes_supported);
  })();

  const metadata: CustomAppMetadata = {
    authorizationEndpoint: typeof asMeta.authorization_endpoint === "string" ? asMeta.authorization_endpoint : undefined,
    tokenEndpoint: typeof asMeta.token_endpoint === "string" ? asMeta.token_endpoint : undefined,
    registrationEndpoint: typeof asMeta.registration_endpoint === "string" ? asMeta.registration_endpoint : undefined,
    resourceUrl: typeof resourceMeta.resource === "string" ? resourceMeta.resource : undefined,
    scopes: scopes.length ? scopes : undefined,
  };

  if (!metadata.authorizationEndpoint || !metadata.tokenEndpoint) {
    throw new Error(
      `CustomApp at ${baseUrl} did not advertise an OAuth authorization server (/.well-known/oauth-authorization-server)` +
        (failures.length ? `. Discovery errors: ${failures.join("; ")}` : "")
    );
  }
  // The AS metadata is attacker-influenced: every endpoint the server will
  // later fetch (registration, token) — or hand to the browser — must be a
  // safe, non-private URL, or a hostile server points us at 169.254.169.254.
  assertSafeUrl(metadata.authorizationEndpoint, "authorization_endpoint");
  assertSafeUrl(metadata.tokenEndpoint, "token_endpoint");
  if (metadata.registrationEndpoint) assertSafeUrl(metadata.registrationEndpoint, "registration_endpoint");
  return metadata;
}

interface Registration {
  clientId: string;
  clientSecret?: string;
  authMethod?: CustomAppMetadata["authMethod"];
}

/**
 * RFC 7591 dynamic client registration. A server that returns no
 * `client_secret` (or none at all) is a public client — PKCE carries the flow.
 */
export async function registerClient(
  metadata: CustomAppMetadata,
  appId: string
): Promise<Registration> {
  if (!metadata.registrationEndpoint) {
    throw new Error("CustomApp's authorization server does not support dynamic client registration");
  }
  const body = {
    // Shown on the provider's consent screen — identify as the workbench app,
    // not "workbench:<app name>".
    client_name: "Workbench",
    client_uri: config.SERVER_PUBLIC_URL,
    redirect_uris: [customAppCallbackUrl(appId)],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
  const res = await safeFetch(metadata.registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Dynamic client registration failed: ${res.status}`);
  }
  const data = (await res.json()) as Record<string, unknown>;
  if (typeof data.client_id !== "string") {
    throw new Error("Registration response missing client_id");
  }
  // RFC 7591: omitted token_endpoint_auth_method defaults to client_secret_basic.
  const authMethod =
    data.token_endpoint_auth_method === "none"
      ? "none"
      : data.token_endpoint_auth_method === "client_secret_post"
        ? "client_secret_post"
        : "client_secret_basic";
  return {
    clientId: data.client_id,
    clientSecret: typeof data.client_secret === "string" ? data.client_secret : undefined,
    authMethod,
  };
}

export async function buildCustomAppAuthUrl(
  userId: string,
  app: CustomApp,
  binding?: string
): Promise<string> {
  if (!app.clientId) throw new Error("CustomApp has no registered OAuth client");
  const { authorizationEndpoint, scopes, resourceUrl } = app.metadata;
  if (!authorizationEndpoint) throw new Error("CustomApp has no authorization endpoint");

  const codeVerifier = generateCodeVerifier();
  // See plugin-oauth.ts: `nonce` carries the originating-browser binding here
  // too — without it a second workbench user can start this flow under their
  // own account and have a victim's provider approval stored there.
  const state = await createAuthState(userId, integrationKey(app.id), codeVerifier, undefined, binding);

  const url = new URL(authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", app.clientId);
  url.searchParams.set("redirect_uri", customAppCallbackUrl(app.id));
  url.searchParams.set("code_challenge", codeChallengeS256(codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  if (scopes?.length) url.searchParams.set("scope", scopes.join(" "));
  if (resourceUrl) url.searchParams.set("resource", resourceUrl);
  return url.toString();
}

type AuthMethod = "client_secret_basic" | "client_secret_post" | "none";

/**
 * One token-endpoint POST with the client authenticated by `method`. Basic keeps
 * the credentials only in the header (client_id must NOT also be in the body, or
 * strict servers such as Notion reject it as "multiple authentication
 * methods"); post and public clients put client_id (and the secret, for post)
 * in the body.
 */
async function postToken(
  app: CustomApp,
  tokenEndpoint: string,
  params: Record<string, string>,
  method: AuthMethod
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  const body = new URLSearchParams(params);
  if (app.clientSecret && method === "client_secret_basic") {
    headers.Authorization = `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}`;
  } else {
    body.set("client_id", app.clientId!);
    if (app.clientSecret) body.set("client_secret", app.clientSecret);
  }
  if (app.metadata.resourceUrl) body.set("resource", app.metadata.resourceUrl);
  return safeFetch(tokenEndpoint, { method: "POST", headers, body });
}

/**
 * Some servers advertise client_secret_basic but read the client only from the
 * form body (n8n answers 400 invalid_request, client_id expected a string).
 * Only a client-authentication complaint on a Basic request is worth one retry
 * with the credentials in the body.
 */
function isClientAuthRejection(status: number, text: string): boolean {
  return (status === 400 || status === 401) && /client_id|invalid_client/i.test(text);
}

/**
 * Token request with the app's recorded auth method; when a Basic request is
 * refused for client authentication, retry once with post and remember that
 * method so later refreshes go straight to it. Returns the response to read.
 */
async function postTokenWithFallback(
  app: CustomApp,
  tokenEndpoint: string,
  params: Record<string, string>
): Promise<Response> {
  const method: AuthMethod = app.metadata.authMethod ?? "client_secret_basic";
  const first = await postToken(app, tokenEndpoint, params, method);
  if (first.ok || !app.clientSecret || method !== "client_secret_basic") return first;
  const text = await first.clone().text();
  if (!isClientAuthRejection(first.status, text)) return first;
  const second = await postToken(app, tokenEndpoint, params, "client_secret_post");
  if (second.ok) {
    app.metadata = { ...app.metadata, authMethod: "client_secret_post" };
    await setCustomAppAuthMethod(app.id, "client_secret_post");
  }
  return second.ok ? second : first;
}

async function exchangeCustomAppToken(
  app: CustomApp,
  code: string,
  codeVerifier: string
): Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number; scopes: string }> {
  const { tokenEndpoint } = app.metadata;
  if (!tokenEndpoint) throw new Error("CustomApp has no token endpoint");

  const res = await postTokenWithFallback(app, tokenEndpoint, {
    grant_type: "authorization_code",
    code,
    redirect_uri: customAppCallbackUrl(app.id),
    code_verifier: codeVerifier,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token exchange failed ${res.status}: ${text.slice(0, 200)}`);
  }
  const tokens = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  };
  if (!tokens.access_token) throw new Error("Token response missing access_token");
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: tokens.expires_in ? Math.floor(Date.now() / 1000) + tokens.expires_in : undefined,
    scopes: tokens.scope ?? (app.metadata.scopes ?? []).join(" "),
  };
}

export async function handleCustomAppCallback(
  app: CustomApp,
  code: string,
  state: string,
  binding?: string
): Promise<{ userId: string }> {
  const authState = await verifyAuthState(state);
  if (!authState || authState.integration !== integrationKey(app.id)) {
    throw new Error("Invalid state");
  }
  if (!authState.codeVerifier) throw new Error("Missing code verifier");
  // See plugin-oauth.ts: checked last, right before we'd actually spend the
  // code — every earlier check is a configuration/request-shape error that
  // exists independent of this.
  if (!bindingMatches(authState.nonce, binding)) {
    throw new Error("Connect binding mismatch");
  }

  const tokens = await exchangeCustomAppToken(app, code, authState.codeVerifier);
  await storeToken(authState.userId, integrationKey(app.id), {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
    scopes: tokens.scopes,
  });
  return { userId: authState.userId };
}

/**
 * Return a valid access token for a app, refreshing (and re-storing)
 * when the stored one is within the expiry skew. Throws NOT_CONNECTED when the
 * user has no stored token.
 */
// Single-flight refresh: concurrent tool calls on an expired token must not
// fire N refresh requests with the same refresh_token (rotation rejects the
// extras / revokes the family). One refresh, everyone awaits it.
const refreshLocks = new Map<string, Promise<string>>();

export async function ensureCustomAppToken(userId: string, app: CustomApp): Promise<string> {
  const data = await getToken(userId, integrationKey(app.id));
  if (!data) throw new Error("NOT_CONNECTED");
  const now = Math.floor(Date.now() / 1000);
  if (data.expiresAt && data.expiresAt - TOKEN_EXPIRY_SKEW_SECONDS <= now) {
    if (!data.refreshToken) throw new Error("Token expired and no refresh_token stored");
    const key = `${userId}:${app.id}`;
    let refresh = refreshLocks.get(key);
    if (!refresh) {
      refresh = doRefresh(userId, app, data.refreshToken, data.scopes, data.config);
      refreshLocks.set(key, refresh);
      // .finally() chains a second promise; swallow its rejection or a failed
      // refresh becomes an unhandled rejection and kills the process.
      void refresh.finally(() => refreshLocks.delete(key)).catch(() => {});
    }
    return refresh;
  }
  return data.accessToken;
}

async function doRefresh(
  userId: string,
  app: CustomApp,
  refreshToken: string,
  scopes: string,
  config: string | undefined
): Promise<string> {
  const refreshed = await refreshCustomAppToken(app, refreshToken);
  await storeToken(userId, integrationKey(app.id), {
    accessToken: refreshed.accessToken,
    // Many ASes omit refresh_token on refresh (rotation windows, opaque
    // tokens) — falling back to the stored one keeps the connection alive
    // instead of wiping it to NULL and forcing a reconnect next expiry.
    refreshToken: refreshed.refreshToken ?? refreshToken,
    expiresAt: refreshed.expiresAt,
    scopes,
    config,
  });
  return refreshed.accessToken;
}

/** Refresh a app's access token (called from the tool context). */
export async function refreshCustomAppToken(
  app: CustomApp,
  refreshToken: string
): Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number }> {
  const { tokenEndpoint } = app.metadata;
  if (!tokenEndpoint) throw new Error("CustomApp has no token endpoint");
  if (!app.clientId) throw new Error("CustomApp has no registered OAuth client");

  const res = await postTokenWithFallback(app, tokenEndpoint, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Refresh failed ${res.status}: ${text.slice(0, 200)}`);
  }
  const tokens = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!tokens.access_token) throw new Error("Refresh response missing access_token");
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: tokens.expires_in ? Math.floor(Date.now() / 1000) + tokens.expires_in : undefined,
  };
}
