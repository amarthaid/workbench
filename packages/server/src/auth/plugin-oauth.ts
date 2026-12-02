import { config } from "../config";
import { registry } from "../plugins/registry";
import {
  createAuthState,
  verifyAuthState,
  exchangeCode,
  generateCodeVerifier,
  codeChallengeS256,
  bindingMatches,
} from "./oauth";
import { storeToken, addAccount, listAccounts, resolveConnectionId, type TokenData } from "./tokens";
import type { IdentifyContext, IntegrationIdentity } from "@a-workbench/shared";

interface ClientCreds {
  clientId: string;
  // Absent for public (PKCE-only) clients — e.g. a Keycloak client with
  // "Client authentication" off. The flow then relies on PKCE alone.
  clientSecret?: string;
}

/**
 * Per-integration OAuth client credentials.
 *
 * Today only Google plugin is wired. Lookup falls back to the SSO client
 * if the plugin-specific pair is unset — this is allowed but logged as a
 * warning at startup, since SSO and plugin grants live on the same OAuth
 * app and share consent screen scope lists.
 *
 * To add a new provider: extend the switch with its env var pair.
 */
/**
 * Each plugin owns its own OAuth client — no sharing, no fallback.
 *
 * Env var naming convention:
 *   plugin name `google-gmail` → `GOOGLE_GMAIL_CLIENT_ID` / `_SECRET`
 *   plugin name `atlassian-jira` → `ATLASSIAN_JIRA_CLIENT_ID` / `_SECRET`
 *
 * Transform: kebab → upper snake.
 */
export function envVarPrefix(integration: string): string {
  return integration.replace(/-/g, "_").toUpperCase();
}

export function getPluginOAuthCreds(integration: string): ClientCreds | null {
  const prefix = envVarPrefix(integration);
  const id = process.env[`${prefix}_CLIENT_ID`];
  const secret = process.env[`${prefix}_CLIENT_SECRET`];
  if (!id) return null;
  // Empty/unset secret means a public client: configured, but PKCE-only.
  return { clientId: id, clientSecret: secret || undefined };
}

export function getPluginCallbackUrl(integration: string): string {
  return `${config.SERVER_PUBLIC_URL}/api/auth/plugin/${integration}/callback`;
}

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

/**
 * A user picks the instance origin at connect time, and the server then POSTs
 * the shared OAuth client secret to that origin's /oauth/token. Without a guard,
 * any authenticated user could point that at an attacker host and steal the
 * secret (or SSRF an internal service). So the origin must be allowlisted:
 *  - the manifest's cloud default (e.g. https://gitlab.com) is always allowed;
 *  - additional self-hosted origins come from <PREFIX>_ALLOWED_INSTANCES
 *    (comma-separated), set by the deployment admin who controls those hosts.
 * With no env allowlist, only the cloud default is permitted.
 */
export function isInstanceAllowed(
  integration: string,
  instanceDefault: string,
  origin: string
): boolean {
  if (origin === normalizeInstanceUrl(instanceDefault)) return true;
  const env = process.env[`${envVarPrefix(integration)}_ALLOWED_INSTANCES`];
  if (!env) return false;
  const allowed = env
    .split(",")
    .map((s) => normalizeInstanceUrl(s))
    .filter((o): o is string => Boolean(o));
  return allowed.includes(origin);
}

/**
 * Resolve the authorize/token URLs for an OAuth integration, honoring a
 * self-hosted instance origin when the integration declares `instance` support.
 * The manifest's authorizationUrl/tokenUrl are the cloud default; for a custom
 * instance we keep their path and swap in the user's origin.
 */
export function resolveOAuthUrls(
  auth: { authorizationUrl: string; tokenUrl: string; instance?: { default: string } },
  configJson?: string
): { authorizationUrl: string; tokenUrl: string } {
  if (!auth.instance) {
    return { authorizationUrl: auth.authorizationUrl, tokenUrl: auth.tokenUrl };
  }
  let instanceUrl: string | undefined;
  if (configJson) {
    try {
      instanceUrl = JSON.parse(configJson)?.instanceUrl;
    } catch {
      /* fall through to default */
    }
  }
  const origin = normalizeInstanceUrl(instanceUrl ?? auth.instance.default) ?? auth.instance.default;
  const swap = (defaultUrl: string): string => {
    const d = new URL(defaultUrl);
    const o = new URL(origin);
    o.pathname = d.pathname;
    o.search = d.search;
    return o.toString();
  };
  return { authorizationUrl: swap(auth.authorizationUrl), tokenUrl: swap(auth.tokenUrl) };
}

/**
 * Provider-specific authorization URL parameters.
 * Google needs access_type=offline + prompt=consent to issue refresh tokens.
 */
function providerExtraParams(integration: string): Record<string, string> {
  // Google needs access_type=offline + prompt=consent for refresh tokens.
  if (integration.startsWith("google-")) {
    return {
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
    };
  }
  return {};
}

/** What a connect flow is for. Absent means the legacy overwrite-the-default. */
export type ConnectIntent = "add" | `reconnect:${number}`;

export function parseConnectIntent(raw: string | undefined | null): { kind: "add" } | { kind: "reconnect"; id: number } | null {
  if (raw === "add") return { kind: "add" };
  const m = typeof raw === "string" ? raw.match(/^reconnect:(\d{1,12})$/) : null;
  return m ? { kind: "reconnect", id: Number(m[1]) } : null;
}

/** A reconnect came back as a different remote account than the one stored. Nothing was written. */
export class AccountMismatchError extends Error {
  readonly code = "ACCOUNT_MISMATCH";
  constructor(
    readonly integration: string,
    readonly connectionId: number
  ) {
    super("The account that signed in is not the account being reconnected");
    this.name = "AccountMismatchError";
  }
}

export interface TenantMismatchEvent {
  userId: string;
  integration: string;
  connectionId: number;
  expected: string | null;
  got: string | null;
}
type MismatchHandler = (e: TenantMismatchEvent) => void | Promise<void>;
const mismatchHandlers: MismatchHandler[] = [];

/** Spaces wire in here to pause delegated Spaces pinned to the account. */
export function setAccountTenantMismatchHandler(fn: MismatchHandler | null): void {
  mismatchHandlers.length = 0;
  if (fn) mismatchHandlers.push(fn);
}

/** Called when a reconnect is refused for a tenant mismatch. A failing handler never changes the refusal. */
export async function onAccountTenantMismatch(e: TenantMismatchEvent): Promise<void> {
  for (const h of mismatchHandlers) {
    try {
      await h(e);
    } catch (err) {
      console.warn("[accounts] tenant mismatch handler failed:", err instanceof Error ? err.message : err);
    }
  }
}

const IDENTIFY_TIMEOUT_MS = 8000;

/**
 * Ask the plugin who just connected, with the fresh token and before anything is
 * stored. Never throws and never blocks the connect for long: no hook, a slow
 * or failing provider, or a malformed answer all mean "no identity".
 */
async function identifyAccount(
  userId: string,
  integration: string,
  tokenData: TokenData,
  tokenResponse: Record<string, unknown>
): Promise<IntegrationIdentity | null> {
  // No identity, and so no extra provider call, while multiple accounts are off.
  if (!config.MULTI_ACCOUNT_ENABLED) return null;
  const integ = registry.getIntegration(integration);
  if (!integ?.identify) return null;
  let parsedConfig: Record<string, unknown> = {};
  try {
    if (tokenData.config) parsedConfig = JSON.parse(tokenData.config) as Record<string, unknown>;
  } catch {
    /* none */
  }
  const ctx: IdentifyContext = {
    userId,
    getConfig: () => parsedConfig,
    getToken: async () => tokenData.accessToken,
    http: (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${tokenData.accessToken}`);
      return fetch(url, { signal: AbortSignal.timeout(IDENTIFY_TIMEOUT_MS), ...init, headers });
    },
  };
  try {
    const out = await Promise.race([
      integ.identify(ctx, { tokenResponse }),
      new Promise<null>((r) => setTimeout(() => r(null), IDENTIFY_TIMEOUT_MS + 500).unref?.()),
    ]);
    if (!out || typeof out.remoteId !== "string" || !out.remoteId.trim()) return null;
    return {
      remoteId: out.remoteId.trim().slice(0, 200),
      label: (typeof out.label === "string" ? out.label : out.remoteId).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60),
    };
  } catch (err) {
    console.warn(`[accounts] identify failed for ${integration}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

export async function buildPluginAuthUrl(
  userId: string,
  integration: string,
  instanceUrl?: string,
  binding?: string,
  intent?: ConnectIntent | string,
  connectId?: string
): Promise<string> {
  const integ = registry.getIntegration(integration);
  if (!integ) throw new Error(`Integration not found: ${integration}`);
  if (integ.auth.type !== "oauth2") {
    throw new Error(`Integration ${integration} is not oauth2`);
  }

  const creds = getPluginOAuthCreds(integration);
  if (!creds) {
    throw new Error(`OAuth client not configured for ${integration}`);
  }

  // Self-hosted instance: validate + persist the chosen origin through the flow.
  let configJson: string | undefined;
  if (integ.auth.instance) {
    const raw = instanceUrl?.trim() || integ.auth.instance.default;
    const origin = normalizeInstanceUrl(raw);
    if (!origin) {
      throw new Error(`Invalid instance URL for ${integration}: ${raw}`);
    }
    // Guard the shared client secret: the chosen origin receives the token POST,
    // so it must be the cloud default or an admin-allowlisted self-hosted host.
    if (!isInstanceAllowed(integration, integ.auth.instance.default, origin)) {
      throw new Error(
        `Instance not allowed for ${integration}: ${origin}. Add it to ${envVarPrefix(integration)}_ALLOWED_INSTANCES.`
      );
    }
    configJson = JSON.stringify({ instanceUrl: origin });
  }

  const { authorizationUrl } = resolveOAuthUrls(integ.auth, configJson);

  // PKCE on every flow, confidential clients included (OAuth 2.1 baseline).
  // Providers that don't support it ignore the extra params per RFC 6749.
  const codeVerifier = generateCodeVerifier();
  // `nonce` is otherwise unused on this flow (it's an OIDC-replay guard for the
  // SSO flows only) — repurposed here to carry the originating-browser binding,
  // mirroring awb_oauth_binding on the MCP authorization server: nothing else
  // ties the provider's redirect back to the workbench user who started it, so
  // without this an attacker can start the flow under their own account and
  // have a victim's approval stored there (finding: connect-flow CSRF).
  // The intent only exists while multiple accounts are on; off, every flow is
  // the legacy overwrite of the one row.
  let flowIntent: string | undefined;
  let hasAccount = false;
  if (config.MULTI_ACCOUNT_ENABLED) {
    const accounts = await listAccounts(userId, integration);
    hasAccount = accounts.length > 0;
    if (intent !== undefined) {
      const parsed = parseConnectIntent(intent);
      if (!parsed) throw new Error(`Invalid connect intent: ${intent}`);
      if (parsed.kind === "reconnect" && !accounts.some((a) => a.id === parsed.id)) {
        throw new Error("Account not found");
      }
      flowIntent = intent;
    }
  }
  const state = await createAuthState(userId, integration, codeVerifier, configJson, binding, {
    intent: flowIntent,
    connectId,
  });
  const url = new URL(authorizationUrl);
  url.searchParams.set("client_id", creds.clientId);
  url.searchParams.set("redirect_uri", getPluginCallbackUrl(integration));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("code_challenge", codeChallengeS256(codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");
  // Slack splits scopes: `scope` issues a bot token, `user_scope` a user
  // token acting as the authorizing user. We always want the user token.
  const scopeParam = integration === "slack" ? "user_scope" : "scope";
  url.searchParams.set(scopeParam, integ.auth.scopes.join(" "));
  url.searchParams.set("state", state);
  for (const [k, v] of Object.entries(providerExtraParams(integration))) {
    url.searchParams.set(k, v);
  }
  if (config.MULTI_ACCOUNT_ENABLED && integration.startsWith("google-")) {
    // Identity is the account email, which needs this scope on top of the
    // product scopes (include_granted_scopes keeps earlier grants).
    url.searchParams.set("scope", `${integ.auth.scopes.join(" ")} https://www.googleapis.com/auth/userinfo.email`);
    // Adding or reconnecting next to an existing account: make Google show the
    // chooser instead of silently re-granting the signed-in one.
    if (hasAccount) url.searchParams.set("prompt", "select_account consent");
  }
  return url.toString();
}

export interface PluginCallbackResult {
  userId: string;
  integration: string;
  /** The pending connect-link record this flow completes, when it came from one. */
  connectId?: string;
  connectionId: number;
  account: string;
  label: string | null;
  isDefault: boolean;
  /** The remote account was already connected: its row was refreshed, not duplicated. */
  existing: boolean;
  /** A reconnect that could not verify the remote account: delegated Spaces pinned to it should pause. */
  needsSpacePause: boolean;
}

export async function handlePluginCallback(
  integration: string,
  code: string,
  state: string,
  binding?: string
): Promise<PluginCallbackResult> {
  const authState = await verifyAuthState(state);
  if (!authState || authState.integration !== integration) {
    throw new Error("Invalid state");
  }

  const integ = registry.getIntegration(integration);
  if (!integ || integ.auth.type !== "oauth2") {
    throw new Error("Integration not configured for OAuth");
  }

  const creds = getPluginOAuthCreds(integration);
  if (!creds) {
    throw new Error(`OAuth client not configured for ${integration}`);
  }

  // Require the originating-browser binding to match (prevents a second
  // workbench user from starting the flow and having a victim's provider
  // approval stored under the attacker's account). Checked last, right
  // before we'd actually spend the code — every earlier check is a
  // configuration/request-shape error that exists independent of this.
  if (!bindingMatches(authState.nonce, binding)) {
    throw new Error("Connect binding mismatch");
  }

  const { tokenUrl } = resolveOAuthUrls(integ.auth, authState.config);
  const tokens = await exchangeCode(
    tokenUrl,
    creds.clientId,
    creds.clientSecret,
    code,
    getPluginCallbackUrl(integration),
    authState.codeVerifier
  );

  // Slack wraps errors in a 200 {ok:false} envelope and nests the user
  // token under authed_user (top-level access_token is the bot token).
  let accessToken = tokens.access_token;
  let refreshToken = tokens.refresh_token;
  let expiresIn = tokens.expires_in;
  if (integration === "slack") {
    if (tokens.ok === false) {
      throw new Error(`Slack token exchange failed: ${tokens.error}`);
    }
    if (!tokens.authed_user?.access_token) {
      throw new Error("Slack response missing user token (authed_user.access_token)");
    }
    accessToken = tokens.authed_user.access_token;
    refreshToken = tokens.authed_user.refresh_token;
    expiresIn = tokens.authed_user.expires_in;
  }

  const expiresAt = expiresIn
    ? Math.floor(Date.now() / 1000) + expiresIn
    : undefined;

  const tokenData: TokenData = {
    accessToken,
    refreshToken,
    expiresAt,
    scopes: integ.auth.scopes.join(" "),
    config: authState.config,
  };
  const userId = authState.userId;
  const identity = await identifyAccount(userId, integration, tokenData, tokens as unknown as Record<string, unknown>);

  let connectionId: number;
  let existing = false;
  let needsSpacePause = false;

  if (!config.MULTI_ACCOUNT_ENABLED) {
    // Legacy: overwrite the one row. Identity, when known, is recorded too.
    connectionId = identity
      ? await storeToken(userId, integration, tokenData, { remoteId: identity.remoteId, label: identity.label })
      : await storeToken(userId, integration, tokenData);
  } else {
    const rows = await listAccounts(userId, integration);
    let intent = parseConnectIntent(authState.intent);
    if (!intent) {
      // No explicit intent: the first account is an add, afterwards the default is reconnected.
      if (rows.length === 0) intent = { kind: "add" };
      else {
        const def = await resolveConnectionId(userId, integration);
        if (def === null) throw new Error("ACCOUNT_REQUIRED");
        intent = { kind: "reconnect", id: def };
      }
    }
    if (intent.kind === "add") {
      const added = await addAccount(userId, integration, tokenData, {
        remoteId: identity?.remoteId,
        label: identity?.label,
      });
      connectionId = added.id;
      existing = added.existing;
    } else {
      const row = rows.find((r) => r.id === intent.id);
      if (!row) throw new Error("Account not found");
      const clash = identity ? rows.find((r) => r.id !== row.id && r.remoteId === identity.remoteId) : undefined;
      if ((row.remoteId && identity && identity.remoteId !== row.remoteId) || clash) {
        await onAccountTenantMismatch({
          userId,
          integration,
          connectionId: row.id,
          expected: row.remoteId,
          got: identity?.remoteId ?? null,
        });
        throw new AccountMismatchError(integration, row.id);
      }
      needsSpacePause = !(row.remoteId && identity && identity.remoteId === row.remoteId);
      connectionId = await storeToken(userId, integration, tokenData, {
        connectionId: row.id,
        // Identity is learned once; a person's own label edit is never overwritten.
        remoteId: row.remoteId ? undefined : identity?.remoteId,
        label: row.label ? undefined : identity?.label,
      });
    }
  }

  const saved = (await listAccounts(userId, integration)).find((a) => a.id === connectionId);
  return {
    userId,
    integration,
    connectId: authState.connectId,
    connectionId,
    account: saved?.account ?? "default",
    label: saved?.label ?? null,
    isDefault: saved?.isDefault ?? true,
    existing,
    needsSpacePause,
  };
}
