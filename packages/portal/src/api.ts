const API_URL = import.meta.env.VITE_API_URL || "";
// The server's own absolute origin, ONLY for the one case that needs a real
// cross-origin browser navigation rather than a fetch (see AuthorizeChoose's
// resume form) — same "" = same-origin default as API_URL, but this value
// must come from build-time config alone, never from a URL query param: it
// becomes a POST target for a live session token, and attacker-controlled
// input must never decide where a credential gets sent.
export const SERVER_URL = import.meta.env.VITE_SERVER_URL || "";

function getHeaders(): HeadersInit {
  const token = localStorage.getItem("awb_token");
  return {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

// Auth header WITHOUT Content-Type — for bodyless requests. Fastify rejects a
// POST/DELETE that declares application/json but sends no body
// (FST_ERR_CTP_EMPTY_JSON_BODY).
function authHeaders(): HeadersInit {
  const token = localStorage.getItem("awb_token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// ─── Browser-session routing key ──────────────────────────────────────────
// A per-user key the server mints on demand. It is NOT a credential — the
// bearer still authorizes every request and the server always resolves the
// session from that bearer, never from this key. It exists so that in a
// multi-replica deployment an L7 proxy can hash it and land every request
// that touches this user's Chromium on the one replica that owns it. See
// docs/findings/2026-09-10-browser-session-pod-affinity.md.
//
// Kept in memory only: it is cheap to re-mint, and persisting it would strand
// a stale key across a change of user in the same browser.
const BROWSER_SESSION_HEADER = "X-Browser-Session";
let browserSessionKey: string | null = null;

export function setBrowserSessionKey(key: string): void {
  browserSessionKey = key;
}

export function clearBrowserSessionKey(): void {
  browserSessionKey = null;
}

// Mint the key. Deliberately unrouted — the caller has no key to route on yet
// — which is why the endpoint starts no browser and holds no state.
export async function ensureBrowserSessionKey(): Promise<string | null> {
  if (browserSessionKey) return browserSessionKey;
  const res = await fetch(`${API_URL}/api/browser-session/cdp/attach`, {
    method: "POST",
    headers: authHeaders(),
  });
  if (!res.ok) return null;
  const { sessionKey } = (await res.json()) as { sessionKey?: string };
  browserSessionKey = sessionKey ?? null;
  return browserSessionKey;
}

// Spread into any request that reaches a browser session: cookie capture, the
// live view, reset, and the connect flows that warm one.
export function browserSessionHeaders(): Record<string, string> {
  return browserSessionKey ? { [BROWSER_SESSION_HEADER]: browserSessionKey } : {};
}

export async function fetchIntegrations() {
  const res = await fetch(`${API_URL}/api/integrations`, { headers: getHeaders() });
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  if (!res.ok) throw new Error("Failed to fetch");
  return res.json();
}

export interface InstanceConfig {
  label: string;
  placeholder?: string;
  default: string;
}

export interface ApiKeyField {
  key: string;
  label: string;
  description?: string;
  placeholder?: string;
  secret?: boolean;
  options?: string[];
  optional?: boolean;
  multiline?: boolean;
}

export interface IntegrationSummary {
  name: string;
  version: string;
  displayName?: string;
  description?: string;
  categories?: string[];
  logo?: string;
  // Null for a custom app whose tools the server has not discovered yet: the
  // list never waits on a live tools/list, so the count is shown when known.
  toolCount: number | null;
  configured?: boolean;
  authType?: string;
  // True for a per-user custom app (external MCP server).
  custom?: boolean;
  // Present when the integration supports a self-hosted instance URL prompt.
  instance?: InstanceConfig;
  // Present for apikey integrations: the connect-time form field spec.
  apikeyFields?: ApiKeyField[];
  // Custom headers apps: the configured header names (never the values).
  headerNames?: string[];
}

export interface ReconnectCredential {
  key: string;
  label: string;
  secret?: boolean;
}

// Per-connection auto-reconnect state; `last.at` is epoch ms.
export interface ReconnectStatus {
  bindings: Record<string, string>;
  missing: string[];
  last?: { at: number; ok: boolean; error?: string };
  dead: boolean;
}

export interface IntegrationDetail extends IntegrationSummary {
  authType: string;
  autoReconnect?: { credentials: ReconnectCredential[] };
  /** `effect` is read, write or destructive; absent from an older server, which the UI treats as destructive. */
  tools: { name: string; description: string; effect?: string }[];
}

export async function fetchIntegration(name: string): Promise<IntegrationDetail> {
  const res = await fetch(`${API_URL}/api/integrations/${name}`, { headers: getHeaders() });
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  if (!res.ok) throw new Error("Failed to fetch integration");
  return res.json();
}

export async function fetchProviders(): Promise<{ providers: string[] }> {
  const res = await fetch(`${API_URL}/api/auth/providers`);
  if (!res.ok) return { providers: [] };
  return res.json();
}

function ssoQuery(ticket?: string, nonce?: string): string {
  const params = new URLSearchParams();
  if (ticket) params.set("ticket", ticket);
  if (nonce) params.set("nonce", nonce);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

// `ticket` carries an in-flight agent /authorize request through SSO so its
// callback knows which pending flow to resume, instead of a normal portal
// login. `nonce` is this tab's login-ceremony value (see login-nonce.ts) —
// the server echoes it back on the #token= redirect so the portal can tell
// a login it actually started apart from a token someone else's link supplies.
export async function fetchAuthUrl(ticket?: string, nonce?: string): Promise<{ url: string }> {
  const res = await fetch(`${API_URL}/api/auth/google${ssoQuery(ticket, nonce)}`);
  if (!res.ok) throw new Error("SSO not configured");
  return res.json();
}

export async function fetchKeycloakAuthUrl(ticket?: string, nonce?: string): Promise<{ url: string }> {
  const res = await fetch(`${API_URL}/api/auth/keycloak${ssoQuery(ticket, nonce)}`);
  if (!res.ok) throw new Error("Keycloak SSO not configured");
  return res.json();
}

// The waiting room's poll. No bearer: the server reads its signed awb_waiting
// cookie. It answers only a coarse state and the provider the person used.
export type WaitingState = "pending" | "declined" | "active" | "none";
export async function fetchWaitingState(): Promise<{ state: WaitingState; provider: "google" | "keycloak" | null }> {
  const res = await fetch(`${API_URL}/api/auth/waiting`, { cache: "no-store" });
  if (!res.ok) throw new Error("Waiting state unavailable");
  return res.json();
}

// Read-only: names the client and destination for the consent screen.
// Never consumes the ticket (resume does that).
export interface AuthorizeInfo { clientName: string | null; redirectOrigin: string; scope: string }
export async function fetchAuthorizeInfo(ticket: string): Promise<AuthorizeInfo> {
  const res = await fetch(`${API_URL}/authorize/info?ticket=${encodeURIComponent(ticket)}`);
  if (!res.ok) throw new Error("Invalid or expired link");
  return res.json();
}

export interface HeaderRow { name: string; value: string }

export async function createCustomApp(
  name: string,
  baseUrl: string,
  headers?: HeaderRow[]
): Promise<{ app: { id: string; name: string; baseUrl: string; integration: string; authType?: string; headerNames?: string[] } }> {
  const res = await fetch(`${API_URL}/api/custom-apps`, {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify(headers ? { name, baseUrl, authType: "headers", headers } : { name, baseUrl }),
  });
  if (!res.ok) {
    const detail = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(detail.error || "Failed to register custom app");
  }
  return res.json();
}

// A blank or omitted value keeps the stored one; header names left out are removed.
export async function updateCustomAppHeaders(
  id: string,
  headers: { name: string; value?: string }[]
): Promise<{ app: { id: string; name: string; headerNames: string[] } }> {
  const res = await fetch(`${API_URL}/api/custom-apps/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: getHeaders(),
    body: JSON.stringify({ headers }),
  });
  if (!res.ok) {
    const detail = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(detail.error || "Failed to update headers");
  }
  return res.json();
}

export async function removeCustomApp(id: string): Promise<{ success: boolean }> {
  const res = await fetch(`${API_URL}/api/custom-apps/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error("Failed to delete custom app");
  return res.json();
}

export async function fetchConnections() {
  const res = await fetch(`${API_URL}/api/connections`, { headers: getHeaders() });
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  if (!res.ok) throw new Error("Failed to fetch connections");
  return res.json();
}

export async function saveReconnectBindings(
  integration: string,
  bindings: Record<string, string>,
  /** One account of a multi-account app; omitted is the default account. */
  connectionId?: number
): Promise<{ success: boolean }> {
  const query = connectionId === undefined ? "" : `?connectionId=${connectionId}`;
  const res = await fetch(`${API_URL}/api/connections/${encodeURIComponent(integration)}/reconnect${query}`, {
    method: "PUT",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ bindings }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `Save failed (${res.status})`);
  return res.json();
}

export async function disconnectIntegration(integration: string): Promise<{ success: boolean }> {
  const res = await fetch(`${API_URL}/api/connections/${integration}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    throw new Error(detail.error || "Failed to disconnect");
  }
  return res.json();
}

export interface ConnectedAgent {
  client_id: string;
  client_name?: string;
  scopes: string[];
  connected_since: number;
  expires_at: number;
}

export async function fetchAgents(): Promise<{ agents: ConnectedAgent[] }> {
  const res = await fetch(`${API_URL}/api/agents`, { headers: getHeaders() });
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  if (!res.ok) throw new Error("Failed to fetch agents");
  return res.json();
}

export async function revokeAgent(clientId: string): Promise<{ revoked: number }> {
  const res = await fetch(`${API_URL}/api/agents/${encodeURIComponent(clientId)}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    throw new Error(detail.error || "Failed to revoke agent");
  }
  return res.json();
}
// ─── Retryable browser starts ─────────────────────────────────────────────
// A request that starts this user's browser can fail for a reason that passes
// on its own: BROWSER_BUSY_ELSEWHERE (409: the browser is still open on
// another server, which has been asked to close it; usually done within a
// second or two, for example right after a deploy or a scale event) and
// BROWSER_SHUTTING_DOWN (503: the server that got the request is draining).
// The server already waited a few seconds before answering, so retry a few
// times with a growing pause before showing an error.
const RETRYABLE_BROWSER_ERRORS = new Set(["BROWSER_BUSY_ELSEWHERE", "BROWSER_SHUTTING_DOWN"]);

export const BROWSER_BUSY_MESSAGE =
  "Your browser is still open on another server. Try again in a few seconds.";

export async function fetchRetryingBrowserStart(
  doFetch: () => Promise<Response>,
  opts: { attempts?: number; sleep?: (ms: number) => Promise<void> } = {}
): Promise<Response> {
  const attempts = opts.attempts ?? 3;
  const pause = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    const res = await doFetch();
    if ((res.status !== 409 && res.status !== 503) || attempt >= attempts) return res;
    const body = (await res.clone().json().catch(() => null)) as { error?: string } | null;
    if (!body?.error || !RETRYABLE_BROWSER_ERRORS.has(body.error)) return res;
    const after = Number(res.headers.get("Retry-After"));
    await pause((after > 0 ? after * 1000 : 1000) * attempt);
  }
}

/** The text to show for a failed browser start: a plain sentence for the retryable codes. */
function browserStartError(detail: { error?: string; retryable?: boolean }, fallback: string): string {
  if (detail.retryable && detail.error && RETRYABLE_BROWSER_ERRORS.has(detail.error)) return BROWSER_BUSY_MESSAGE;
  return detail.error || fallback;
}

export type StartAuthResult =
  | {
      type: "cookie";
      status: "login_required";
      cdpProxyUrl: string;
      loginUrl: string;
    }
  | { type: "oauth2"; url: string }
  | { type: "apikey"; fields: ApiKeyField[] }
  | { type: "manual"; state: string };

export async function startIntegrationAuth(
  integration: string,
  instanceUrl?: string
): Promise<StartAuthResult> {
  const qs = instanceUrl ? `?instanceUrl=${encodeURIComponent(instanceUrl)}` : "";
  // A cookie integration warms the browser inside this very call, so mint the
  // routing key first — the auth type isn't known until the response, and one
  // extra POST on a connect click is cheaper than a session on a stray replica.
  await ensureBrowserSessionKey();
  const res = await fetchRetryingBrowserStart(() =>
    fetch(`${API_URL}/api/auth/${integration}${qs}`, {
      headers: { ...getHeaders(), ...browserSessionHeaders() },
    })
  );
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    throw new Error(browserStartError(detail, "Failed to start integration auth"));
  }
  const data = await res.json();
  if (data.type) return data as StartAuthResult;
  if (data.state) return { type: "manual", state: data.state };
  throw new Error("Unknown auth response");
}

/** @deprecated use startIntegrationAuth */
export const startCookieAuth = startIntegrationAuth;

// Submit the apikey connect form: the user-entered field values (credential +
// any config such as region) are stored server-side as the connection.
export async function submitApiKey(
  integration: string,
  values: Record<string, string>
): Promise<{ success: boolean }> {
  const res = await fetch(`${API_URL}/api/auth/apikey/${integration}`, {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({ values }),
  });
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    throw new Error(detail.error || "Failed to connect");
  }
  return res.json();
}

export async function captureCookies(integration: string): Promise<{ success: boolean; cookieCount: number }> {
  const res = await fetch(`${API_URL}/api/auth/cookie/${integration}/capture`, {
    method: "POST",
    headers: { ...authHeaders(), ...browserSessionHeaders() },
  });
  if (!res.ok) {
    // The server says why (no cookies yet, that instance already has an account).
    const detail = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(detail.error || "Failed to capture cookies");
  }
  return res.json();
}

export async function cancelCookieAuth(integration: string): Promise<void> {
  await fetch(`${API_URL}/api/auth/cookie/${integration}/cancel`, {
    method: "POST",
    headers: { ...authHeaders(), ...browserSessionHeaders() },
  });
}

export type RedeemResult =
  | { type: "cookie"; integration: string; loginUrl: string; cdpProxyUrl: string }
  | { type: "oauth2"; url: string }
  | { type: "browser"; cdpProxyUrl: string };

export type ConnectLinkCode =
  | "AUTH_REQUIRED" | "LINK_INVALID" | "LINK_CONSUMED" | "ACCOUNT_MISMATCH" | "UNKNOWN";

export class ConnectLinkError extends Error {
  code: ConnectLinkCode;
  integration?: string;
  constructor(code: ConnectLinkCode, integration?: string) {
    super(code);
    this.code = code;
    this.integration = integration;
  }
}

async function connectLinkError(res: Response): Promise<ConnectLinkError> {
  const body = await res.json().catch(() => ({}));
  const known: ConnectLinkCode[] = ["AUTH_REQUIRED", "LINK_INVALID", "LINK_CONSUMED", "ACCOUNT_MISMATCH"];
  const code = known.includes(body.error) ? (body.error as ConnectLinkCode) : "UNKNOWN";
  return new ConnectLinkError(code, body.integration);
}

export async function redeemConnectLink(token: string): Promise<RedeemResult> {
  // Redeeming a cookie or browser link warms the browser inside this call.
  await ensureBrowserSessionKey();
  const res = await fetch(`${API_URL}/api/connect/redeem`, {
    method: "POST",
    headers: { ...getHeaders(), ...browserSessionHeaders() },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) throw await connectLinkError(res);
  return res.json();
}

export async function connectCapture(token: string) {
  const res = await fetch(`${API_URL}/api/connect/capture`, {
    method: "POST",
    headers: { ...getHeaders(), ...browserSessionHeaders() },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) throw await connectLinkError(res);
  return res.json() as Promise<{ success: boolean; cookieCount: number }>;
}

// Export a cookie-auth session bundle (to move a working capture to another
// workbench whose egress IP the provider would block).
export async function exportSession(integration: string): Promise<{ integration: string; session: unknown }> {
  const res = await fetch(`${API_URL}/api/integrations/${integration}/session/export`, { headers: getHeaders() });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Export failed");
  return res.json();
}

// Import a cookie-auth session bundle captured elsewhere.
export async function importSession(integration: string, session: unknown): Promise<{ success: boolean; cookieCount: number }> {
  const res = await fetch(`${API_URL}/api/integrations/${integration}/session/import`, {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({ session }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Import failed");
  return res.json();
}

export async function getApiKeyStatus(): Promise<{ hasKey: boolean }> {
  const res = await fetch(`${API_URL}/api/keys`, { headers: getHeaders() });
  if (!res.ok) throw new Error("Failed to read key status");
  return res.json();
}

export async function mintApiKey(): Promise<{ apiKey: string }> {
  const res = await fetch(`${API_URL}/api/keys`, {
    method: "POST",
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error("Failed to mint key");
  return res.json();
}

export async function revealApiKey(): Promise<{ apiKey: string }> {
  const res = await fetch(`${API_URL}/api/keys/reveal`, { headers: getHeaders() });
  if (!res.ok) throw new Error("Failed to reveal key");
  return res.json();
}

export async function revokeApiKey(): Promise<{ success: boolean }> {
  const res = await fetch(`${API_URL}/api/keys`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error("Failed to revoke key");
  return res.json();
}

export async function resetBrowserSession(): Promise<{ success: boolean }> {
  const res = await fetch(`${API_URL}/api/browser-session/reset`, {
    method: "POST",
    headers: { ...authHeaders(), ...browserSessionHeaders() },
  });
  if (!res.ok) {
    const msg = (await res.json().catch(() => ({}))).error || "Reset failed";
    throw new Error(msg);
  }
  return res.json();
}

// User-initiated browser live view. Optional url navigates the warm session
// there first. Returns a short-lived /browser?t= link to open in a new tab.
export async function openBrowserLiveUrl(url?: string): Promise<{ url: string }> {
  const res = await fetchRetryingBrowserStart(() =>
    fetch(`${API_URL}/api/browser-session/live-url`, {
      method: "POST",
      headers: getHeaders(),
      body: JSON.stringify(url ? { url } : {}),
    })
  );
  if (!res.ok) {
    throw new Error(browserStartError(await res.json().catch(() => ({})), "Failed to open live view"));
  }
  return res.json();
}

export async function fetchMe() {
  const res = await fetch(`${API_URL}/api/auth/me`, { headers: getHeaders() });
  if (!res.ok) return null;
  return res.json();
}

export async function logout() {
  await fetch(`${API_URL}/api/auth/logout`, {
    method: "POST",
    headers: getHeaders(),
  });
  localStorage.removeItem("awb_token");
  // The key is derived from the user — never carry one across a sign-out.
  clearBrowserSessionKey();
}

export interface ActivityEvent {
  id: number;
  integration: string | null;
  tool: string | null;
  action: string;
  success: boolean;
  error: string | null;
  duration_ms: number | null;
  /** Unix seconds. */
  created_at: number;
  /**
   * A Space call that ran with delegated access. `for_me`: someone used my
   * access; `by_me`: I used someone else's. Null for an ordinary call.
   */
  delegation?: ActivityDelegation | null;
  /**
   * Request origin and credential. Null on a delegated row where the reader is
   * the owner (someone else's call on my access).
   */
  auth_method?: string | null;
  client_name?: string | null;
  source_ip?: string | null;
  user_agent?: string | null;
}

export type ActivityAuth = "api_key" | "oauth" | "session" | "curl_token" | "space";

/** Filters both Activity endpoints take (`person` is personal-only). */
export interface ActivityFilterOpts {
  /** Unix seconds on created_at. */
  since?: number;
  until?: number;
  delegated?: boolean;
  space?: string;
  auth?: ActivityAuth;
}

function setFilterParams(qs: URLSearchParams, opts: ActivityFilterOpts) {
  if (opts.since !== undefined) qs.set("since", String(opts.since));
  if (opts.until !== undefined) qs.set("until", String(opts.until));
  if (opts.delegated) qs.set("delegated", "1");
  if (opts.space) qs.set("space", opts.space);
  if (opts.auth) qs.set("auth", opts.auth);
}

export interface ActivityDelegation {
  direction: "by_me" | "for_me";
  other_email: string | null;
  space: string | null;
}

export interface ActivityPage {
  /** False when this deployment routes audit events somewhere other than the database. */
  stored: boolean;
  events: ActivityEvent[];
  next_cursor: string | null;
}

// Shown wherever a page renders `stored: false` — describes the same API
// state, so it lives beside the type rather than in whichever page rendered
// it first.
export const UNSTORED_MESSAGE =
  "This deployment sends audit events somewhere other than its database, so there is nothing to show here. Add db to AUDIT_LOG_DEST (the default) to record them.";

export interface Stats {
  stored: boolean;
  window_days: number;
  tool_calls: number;
  success_rate: number | null;
  most_used_integration: string | null;
}

export async function fetchActivity(opts: ActivityFilterOpts & {
  limit?: number;
  cursor?: string;
  integration?: string;
  status?: "success" | "error";
  /** Other party's email on a delegated row. */
  person?: string;
} = {}): Promise<ActivityPage> {
  const qs = new URLSearchParams();
  if (opts.limit) qs.set("limit", String(opts.limit));
  if (opts.cursor) qs.set("cursor", opts.cursor);
  if (opts.integration) qs.set("integration", opts.integration);
  if (opts.status) qs.set("status", opts.status);
  if (opts.person) qs.set("person", opts.person);
  setFilterParams(qs, opts);
  const suffix = qs.toString() ? `?${qs}` : "";

  const res = await fetch(`${API_URL}/api/activity${suffix}`, { headers: getHeaders() });
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  if (!res.ok) throw new Error("Failed to fetch activity");
  return res.json();
}

export interface ActivityPerson {
  email: string;
  count: number;
}

/** Distinct other parties on the caller's delegated rows in a date range. */
export async function fetchActivityPeople(opts: { since?: number; until?: number } = {}): Promise<{
  stored: boolean;
  people: ActivityPerson[];
}> {
  const qs = new URLSearchParams();
  if (opts.since !== undefined) qs.set("since", String(opts.since));
  if (opts.until !== undefined) qs.set("until", String(opts.until));
  const suffix = qs.toString() ? `?${qs}` : "";
  const res = await fetch(`${API_URL}/api/activity/people${suffix}`, { headers: getHeaders() });
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  if (!res.ok) throw new Error("Failed to fetch people");
  return res.json();
}

export async function fetchStats(): Promise<Stats> {
  const res = await fetch(`${API_URL}/api/stats`, { headers: getHeaders() });
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  if (!res.ok) throw new Error("Failed to fetch stats");
  return res.json();
}

// ─── Agent file workspace ────────────────────────────────────────────────
// The per-user scratch area: browser downloads land here, uploads are read
// from here. Retention is age only — a file is deleted 24h after it is
// written, whether or not anything is using it, and reading does not extend
// that. The UI surfaces the countdown because that is the part people are
// surprised by.

export interface WorkspaceFile {
  name: string;
  bytes: number;
  mtime: string;
  expiresAt: string;
}

export interface WorkspaceListing {
  files: WorkspaceFile[];
  usedBytes: number;
  quotaBytes: number;
  maxFileBytes: number;
  ttlHours: number;
}

export async function fetchWorkspaceFiles(): Promise<WorkspaceListing> {
  const res = await fetch(`${API_URL}/api/files`, { headers: authHeaders() });
  if (!res.ok) throw new Error("Failed to load files");
  return res.json();
}

/**
 * Download a workspace file in the browser.
 *
 * Not an <a href>: the portal authenticates with a bearer from its own token
 * store, and a top-level navigation cannot carry an Authorization header —
 * the same constraint as docs/findings/2026-09-04-oauth-authorize-cross-origin-cookie.md.
 * So the bytes come back through fetch and are handed to the browser as a blob.
 *
 * The portal deliberately does NOT mint itself a presigned URL here. It already
 * holds a credential, and a blob keeps the bytes out of the URL bar and out of
 * every access log between here and the server.
 *
 * The cost is that the whole file is buffered in memory before it is saved,
 * which is fine at the 100MB per-file cap and irrelevant at CSV sizes.
 */
export async function downloadWorkspaceFile(name: string): Promise<void> {
  const res = await fetch(`${API_URL}/api/files/${encodeURIComponent(name)}`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error("Download failed");
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function uploadWorkspaceFile(file: File): Promise<WorkspaceFile> {
  const res = await fetch(`${API_URL}/api/files/${encodeURIComponent(file.name)}`, {
    method: "POST",
    // Raw body, not multipart: the server streams the request straight to disk.
    headers: { ...authHeaders(), "Content-Type": "application/octet-stream" },
    body: file,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? "Upload failed");
  }
  return res.json();
}

export async function deleteWorkspaceFile(name: string): Promise<void> {
  const res = await fetch(`${API_URL}/api/files/${encodeURIComponent(name)}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error("Delete failed");
}

// ─── Vault ────────────────────────────────────────────────────────────────
// Write-only from every surface: the list never carries a value and there is
// no read endpoint. To rotate, overwrite.

export interface VaultSecret {
  name: string;
  description: string | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

export async function fetchVaultSecrets(): Promise<VaultSecret[]> {
  const res = await fetch(`${API_URL}/api/vault`, { headers: authHeaders() });
  if (!res.ok) throw new Error("Failed to load vault");
  return (await res.json()).secrets;
}

export async function putVaultSecret(input: {
  name: string;
  value: string;
  description?: string;
}): Promise<void> {
  const body: { value: string; description?: string | null } = { value: input.value };
  if (input.description !== undefined) body.description = input.description;
  const res = await fetch(`${API_URL}/api/vault/${encodeURIComponent(input.name)}`, {
    method: "PUT",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const code = (await res.json().catch(() => ({}))).error;
    throw new Error(
      code === "INVALID_NAME"
        ? "Names are lowercase letters, digits, and _ . - (max 64)."
        : code === "TOO_LARGE"
          ? "Value is too large (8 KB max)."
          : code === "EMPTY_VALUE"
            ? "Value cannot be empty."
            : "Save failed"
    );
  }
}

/**
 * Mint a one-time link for a value that is never stored in the vault. The
 * URL works exactly once and dies at `expires_at` (unix seconds) if unused.
 */
export async function mintVaultOneTimeLink(input: {
  value: string;
  ttl_seconds?: number;
}): Promise<{ url: string; expires_at: number }> {
  const res = await fetch(`${API_URL}/api/vault/otl`, {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  if (!res.ok) {
    const code = (await res.json().catch(() => ({}))).error;
    throw new Error(
      code === "TOO_LARGE"
        ? "Value is too large (8 KB max)."
        : code === "EMPTY_VALUE"
          ? "Value cannot be empty."
          : code === "PORTAL_SESSION_REQUIRED"
            ? "Only a signed-in portal session can create a link."
            : "Could not create the link"
    );
  }
  return res.json();
}

export async function deleteVaultSecret(name: string): Promise<void> {
  const res = await fetch(`${API_URL}/api/vault/${encodeURIComponent(name)}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error("Delete failed");
}

// ─── Admin overview ──────────────────────────────────────────────────────
// Read-only cards on the Admin page. Each has its own endpoint so one failing
// card does not take the page down.
async function adminGet<T>(path: string, what: string): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, { headers: getHeaders() });
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  if (!res.ok) throw new Error(`Failed to fetch ${what}`);
  return res.json();
}

export interface AdminInstance {
  version: string;
  db_backend: "postgres";
  cluster_enabled: boolean;
  audit_log_dest: string;
  audit_stored: boolean;
  audit_writer: "inline" | "consumer";
  user_count: number;
  admin_count: number;
  scheduler_mode: "worker" | "inline";
  scheduler_last_run_seconds: number | null;
}

export interface AdminActivityEvent extends ActivityEvent {
  user_id: string;
  user_email: string | null;
  /** Arguments / result were captured for this event (AUDIT_PAYLOAD). */
  has_payload?: boolean;
  /** Request origin and credential; null for events not tied to a request. */
  source_ip?: string | null;
  user_agent?: string | null;
  auth_method?: string | null;
  client_id?: string | null;
  client_name?: string | null;
  /** Who triggered a delegated call (the owner's `user_email` is whose access ran). */
  actor_user_id?: string | null;
  actor_email?: string | null;
}

export interface AdminAuditPayload {
  audit_id: number;
  args: string | null;
  args_truncated: boolean;
  args_bytes: number | null;
  result: string | null;
  result_truncated: boolean;
  result_bytes: number | null;
}

/** One event's captured arguments / result. The server audits every read. */
export const fetchAdminActivityPayload = (id: number) =>
  adminGet<AdminAuditPayload>(`/api/admin/overview/activity/${encodeURIComponent(String(id))}/payload`, "payload");

export interface AdminActivityPage {
  /** False when audit events are routed somewhere other than the database. */
  stored: boolean;
  events: AdminActivityEvent[];
  next_cursor: string | null;
}

export interface AdminConnectionRow {
  integration: string;
  connected: number;
  needs_reconnect: number;
}

export interface AdminCustomApp {
  id: string;
  name: string;
  base_url: string;
  owner_email: string | null;
  /** Unix seconds. */
  created_at: number;
}

export interface AdminProfile {
  name: string;
  email: string | null;
  bytes: number;
  /** Unix seconds, or null when unknown. */
  last_used: number | null;
  live: boolean;
}

export interface AdminStats {
  /** False when audit events are routed somewhere other than the database. */
  stored: boolean;
  calls_24h: number;
  calls_prev_24h: number;
  errors_24h: number;
  active_users_7d: number;
  total_users: number;
  disabled_users: number;
  needs_reconnect: number;
}

export interface AdminTopTool {
  integration: string | null;
  tool: string | null;
  calls: number;
  errors: number;
  avg_ms: number | null;
}

export interface AdminVaultStats {
  secrets: number;
  users_with_secrets: number;
  stale: number;
  stale_days: number;
  pending_links: number;
  top_holders: { email: string | null; secrets: number }[];
}

export interface AdminFilesStats {
  files: number;
  bytes: number;
  users: number;
  oldest_age_seconds: number | null;
  top_users: { email: string | null; files: number; bytes: number }[];
  largest: { email: string | null; bytes: number; age_seconds: number }[];
}

export const fetchAdminStats = () => adminGet<AdminStats>("/api/admin/overview/stats", "usage stats");

export const fetchAdminTopTools = () =>
  adminGet<{ stored: boolean; tools: AdminTopTool[] }>("/api/admin/overview/top-tools", "top tools");

export const fetchAdminVault = () => adminGet<AdminVaultStats>("/api/admin/vault", "vault stats");

export const fetchAdminFiles = () => adminGet<AdminFilesStats>("/api/admin/files", "files stats");

export interface AdminSpaceOpener {
  email: string;
  /** Unix milliseconds. */
  last_opened_at: number;
}

export interface AdminSpaceItem {
  name: string;
  title: string;
  description: string | null;
  owner_email: string | null;
  visibility: "private" | "users" | "org" | string;
  /** Unix milliseconds. */
  updated_at: number;
  share_count: number;
  favorite_count: number;
  /** The true count; `openers` lists at most the 50 most recent. */
  openers_30d: number;
  openers: AdminSpaceOpener[];
}

export interface AdminSpacesPage {
  spaces: AdminSpaceItem[];
  has_more: boolean;
  next_cursor: string | null;
}

export const fetchAdminSpaces = ({ q, cursor }: { q?: string; cursor?: string } = {}) => {
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (cursor) params.set("cursor", cursor);
  const qs = params.toString();
  return adminGet<AdminSpacesPage>(`/api/admin/spaces${qs ? `?${qs}` : ""}`, "spaces");
};

export const fetchAdminInstance = () =>
  adminGet<AdminInstance>("/api/admin/overview/instance", "instance info");

export const fetchAdminConnections = () =>
  adminGet<{ integrations: AdminConnectionRow[] }>("/api/admin/overview/connections", "connections");

export const fetchAdminCustomApps = () =>
  adminGet<{ apps: AdminCustomApp[]; total: number }>("/api/admin/overview/custom-apps", "custom apps");

export const fetchAdminProfiles = () =>
  adminGet<{ profiles: AdminProfile[] }>(
    "/api/admin/overview/browser-profiles",
    "browser profiles"
  );

export function fetchAdminActivity(opts: ActivityFilterOpts & {
  limit?: number;
  cursor?: string;
  integration?: string;
  status?: "success" | "error";
  email?: string;
} = {}): Promise<AdminActivityPage> {
  const qs = new URLSearchParams();
  if (opts.limit) qs.set("limit", String(opts.limit));
  if (opts.cursor) qs.set("cursor", opts.cursor);
  if (opts.integration) qs.set("integration", opts.integration);
  if (opts.status) qs.set("status", opts.status);
  if (opts.email) qs.set("email", opts.email);
  setFilterParams(qs, opts);
  const suffix = qs.toString() ? `?${qs}` : "";
  return adminGet<AdminActivityPage>(`/api/admin/overview/activity${suffix}`, "activity");
}

// ─── Admin users ─────────────────────────────────────────────────────────
export type AdminUserStatus = "active" | "pending" | "disabled";

export interface AdminUser {
  id: string;
  email: string | null;
  /** Unix seconds. */
  created_at: number;
  /** Unix seconds when disabled, null when active. Kept for the dual-write release; read `status` through `userStatus`. */
  disabled_at: number | null;
  /** Absent from an older server: then `disabled_at` decides. */
  status?: AdminUserStatus;
  has_api_key: boolean;
  connection_count: number;
  custom_app_count: number;
  /** Unix seconds, null when the user has no recorded activity. */
  last_activity: number | null;
}

/**
 * The account state. `status` decides; an older server that sends none, and a
 * row with `disabled_at` set, both read as disabled (fail closed, as the server does).
 */
export function userStatus(u: Pick<AdminUser, "status" | "disabled_at">): AdminUserStatus {
  if (u.status === "pending") return "pending";
  if (u.status === "disabled" || u.disabled_at !== null) return "disabled";
  return "active";
}

export const fetchAdminUsers = () =>
  adminGet<{ users: AdminUser[]; total: number }>("/api/admin/users", "users");

/** One user's page: the list row plus what the Overview needs. */
export interface AdminUserDetail extends AdminUser {
  spaces_owned: number;
  delegated_spaces: number;
  /** How the person signs in, null when unknown. */
  provider: "google" | "keycloak" | null;
  /** Unix milliseconds of the last identity sync, null when never synced. */
  identity_synced_at: number | null;
}

/** GET /api/admin/users/:id. Null when the user does not exist. */
export async function fetchAdminUser(id: string): Promise<AdminUserDetail | null> {
  const res = await fetch(`${API_URL}/api/admin/users/${encodeURIComponent(id)}`, { headers: getHeaders() });
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("Failed to fetch user");
  return res.json();
}

export interface AdminUserConnection {
  integration: string;
  integration_name: string;
  /** "custom_app" for a custom OAuth app's connection. */
  kind: "integration" | "custom_app";
  status: "connected" | "needs_reconnect";
  /** Unix seconds. */
  connected_at: number;
}

/** GET /api/admin/users/:id/connections. No account identity and no token data. */
export const fetchAdminUserConnections = (id: string) =>
  adminGet<{ connections: AdminUserConnection[] }>(
    `/api/admin/users/${encodeURIComponent(id)}/connections`,
    "connections"
  );

export interface AdminUserSpace {
  name: string;
  title: string;
  visibility: "private" | "users" | "org";
  delegate_access: boolean;
  delegation_suspended: boolean;
  /** Unix milliseconds. */
  updated_at: number;
}

/** GET /api/admin/users/:id/spaces: the Spaces this user owns, newest first. `truncated` when the server stopped at 200. */
export const fetchAdminUserSpaces = (id: string) =>
  adminGet<{ spaces: AdminUserSpace[]; truncated: boolean }>(`/api/admin/users/${encodeURIComponent(id)}/spaces`, "Spaces");

const ADMIN_ACTION_MESSAGES: Record<string, string> = {
  cannot_disable_self: "You can't disable your own account.",
  cannot_disable_admin: "Admins named in ADMIN_EMAILS can't be disabled here.",
  user_not_found: "That user no longer exists.",
  unknown_integration: "That integration is not registered.",
  unknown_user: "One of the selected users no longer exists.",
  invalid_policy: "That policy is not valid.",
  invalid_body: "That request is not valid.",
  invalid_domains: "Some entries are not valid domains",
  unknown_capability: "That permission is not known to this server.",
  invalid_effect: "That permission can only be allowed or set back to the default.",
};

// Bodyless POST: auth header only. A Content-Type of application/json with no
// body is rejected by Fastify (FST_ERR_CTP_EMPTY_JSON_BODY).
async function adminPost(path: string): Promise<void> {
  const res = await fetch(`${API_URL}${path}`, { method: "POST", headers: authHeaders() });
  await throwIfAdminActionFailed(res);
}

async function adminPut(path: string, body: unknown): Promise<void> {
  const res = await fetch(`${API_URL}${path}`, { method: "PUT", headers: getHeaders(), body: JSON.stringify(body) });
  await throwIfAdminActionFailed(res);
}

async function throwIfAdminActionFailed(res: Response): Promise<void> {
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  if (res.ok) return;
  const body = (await res.json().catch(() => ({}))) as { error?: string; invalid?: unknown };
  const code = body.error ?? "";
  const message = ADMIN_ACTION_MESSAGES[code] ?? "Action failed";
  const invalid = Array.isArray(body.invalid) ? body.invalid.filter((x): x is string => typeof x === "string") : [];
  throw new Error(invalid.length ? `${message}: ${invalid.join(", ")}` : message);
}

export const disableAdminUser = (id: string) => adminPost(`/api/admin/users/${encodeURIComponent(id)}/disable`);
export const enableAdminUser = (id: string) => adminPost(`/api/admin/users/${encodeURIComponent(id)}/enable`);
export const revokeAdminUserKey = (id: string) => adminPost(`/api/admin/users/${encodeURIComponent(id)}/revoke-key`);

// ─── Admin user permissions ──────────────────────────────────────────────
export type PermissionEffect = "allow" | "deny";

export interface AdminPermission {
  capability: string;
  label: string;
  description: string;
  default: PermissionEffect;
  effect: PermissionEffect;
  /** "rule": an admin set it; "default": follows the instance setting. */
  source: "default" | "rule";
  grantedBy: string | null;
  grantedByEmail: string | null;
  /** Unix seconds, null when no rule is set. */
  grantedAt: number | null;
}

export interface AdminUserPermissions {
  permissions: AdminPermission[];
  /** Spaces this user currently shares with delegated access. */
  delegatedSpaces: number;
}

const permissionPath = (id: string, capability?: string) =>
  `/api/admin/users/${encodeURIComponent(id)}/permissions` +
  (capability === undefined ? "" : `/${encodeURIComponent(capability)}`);

export const getUserPermissions = (id: string) =>
  adminGet<AdminUserPermissions>(permissionPath(id), "permissions");

/** Only the opposite of the capability's default is accepted. */
export const setUserPermission = (id: string, capability: string, effect: PermissionEffect) =>
  adminPut(permissionPath(id, capability), { effect });

/** Back to the default. Bodyless: auth header only. */
export async function clearUserPermission(id: string, capability: string): Promise<void> {
  const res = await fetch(`${API_URL}${permissionPath(id, capability)}`, { method: "DELETE", headers: authHeaders() });
  await throwIfAdminActionFailed(res);
}

// ─── Admin identity (declared attributes, per-user groups and values) ────
export type IdentitySource = "idp" | "admin";

export interface IdentityAttributeDef {
  key: string;
  label: string;
  type: "string" | "string[]";
  allowed_values: string[] | null;
  idp_claim: string | null;
  created_by: string;
  created_at: number;
}

export interface IdentityAttributeInput {
  label: string;
  type: "string" | "string[]";
  allowed_values?: string[] | null;
  idp_claim?: string | null;
}

export interface UserIdentity {
  groups: { name: string; source: IdentitySource }[];
  attributes: { key: string; value: string | string[]; source: IdentitySource }[];
  definitions: IdentityAttributeDef[];
  /** Unix seconds of the last provider sync, or null. */
  synced_at: number | null;
}

export interface UserIdentityInput {
  groups: string[];
  attributes: Record<string, string | string[]>;
}

/** A refused identity request: the server's code, plus the attribute `key` or the `spaces` it names. */
export class AdminIdentityError extends Error {
  readonly status: number;
  readonly code: string;
  readonly key?: string;
  readonly spaces?: string[];
  constructor(status: number, body: { error?: string; key?: string; spaces?: unknown }) {
    const code = body.error ?? "";
    super(IDENTITY_MESSAGES[code] ?? "Action failed");
    this.name = "AdminIdentityError";
    this.status = status;
    this.code = code;
    if (typeof body.key === "string") this.key = body.key;
    if (Array.isArray(body.spaces)) this.spaces = body.spaces.filter((s): s is string => typeof s === "string");
  }
}

const IDENTITY_MESSAGES: Record<string, string> = {
  invalid_key: "The key must start with a lowercase letter and use only lowercase letters, digits and underscores (40 characters at most).",
  invalid_label: "Enter a label of up to a few words.",
  invalid_type: "Choose text or a list of text values.",
  invalid_allowed_values: "Allowed values must be a non-empty list of plain values.",
  invalid_idp_claim: "The provider claim must be a dot path such as department or resource_access.app.roles.",
  ATTRIBUTE_TYPE_LOCKED: "The type cannot change while any user has a value for this attribute.",
  ATTRIBUTE_IN_USE: "Spaces still use this attribute.",
  attribute_not_found: "That attribute no longer exists.",
  user_not_found: "That user no longer exists.",
  invalid_body: "That request is not valid.",
  invalid_group: "A group name is not valid.",
  unknown_attribute: "That attribute is not declared.",
  invalid_attribute_value: "That value is not allowed.",
};

async function identityRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: body === undefined ? authHeaders() : getHeaders(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  if (!res.ok) throw new AdminIdentityError(res.status, (await res.json().catch(() => ({}))) as { error?: string; key?: string; spaces?: unknown });
  return res.json() as Promise<T>;
}

const attrPath = (key: string) => `/api/admin/identity/attributes/${encodeURIComponent(key)}`;
const userIdentityPath = (id: string) => `/api/admin/users/${encodeURIComponent(id)}/identity`;

export const listIdentityAttributes = () =>
  identityRequest<{ attributes: IdentityAttributeDef[] }>("GET", "/api/admin/identity/attributes");

export const putIdentityAttribute = (key: string, input: IdentityAttributeInput) =>
  identityRequest<{ attribute: IdentityAttributeDef }>("PUT", attrPath(key), input);

export const deleteIdentityAttribute = (key: string) => identityRequest<{ ok: true }>("DELETE", attrPath(key));

export const getUserIdentity = (id: string) => identityRequest<UserIdentity>("GET", userIdentityPath(id));

export const putUserIdentity = (id: string, input: UserIdentityInput) =>
  identityRequest<{ ok: true }>("PUT", userIdentityPath(id), input);

// ─── Admin config ────────────────────────────────────────────────────────
export interface AdminConfig {
  integrations: { name: string; display_name: string; enabled: boolean }[];
  browser_blocked_domains: string[];
  browser_allowed_domains: string[];
  /** Hosts every Space may load from. Absent on an older server: treat as empty. */
  space_origins?: SpaceOrigin[];
  /** Show the session export/import section on cookie app pages. Absent on an older server: off. */
  session_transfer_enabled?: boolean;
}

export type SpaceOriginUse = "embed" | "media" | "code" | "link";

export interface SpaceOrigin {
  origin: string;
  uses: SpaceOriginUse[];
  added_by: string | null;
  /** Unix seconds. */
  added_at: number | null;
}

export const fetchAdminConfig = () => adminGet<AdminConfig>("/api/admin/config", "config");

export const setAdminIntegrationEnabled = (name: string, enabled: boolean) =>
  adminPut(`/api/admin/config/integrations/${encodeURIComponent(name)}`, { enabled });

export const setAdminSessionTransfer = (enabled: boolean) =>
  adminPut("/api/admin/config/session-transfer", { enabled });

export const setAdminBrowserBlockedDomains = (domains: string[], allowed?: string[]) =>
  adminPut("/api/admin/config/browser-blocked-domains", allowed === undefined ? { domains } : { domains, allowed });

/**
 * Replaces the whole list. A 400 carries a message the admin can act on
 * (`{ error }`), which is shown verbatim.
 */
export async function setAdminSpaceOrigins(origins: { origin: string; uses: SpaceOriginUse[] }[]): Promise<SpaceOrigin[]> {
  const res = await fetch(`${API_URL}/api/admin/space-origins`, {
    method: "PUT",
    headers: getHeaders(),
    body: JSON.stringify({ origins }),
  });
  if (res.status === 400) {
    // The server answers { error: "invalid_origins", message: "entry 2 ...: ..." }: the message is the readable part.
    const body = (await res.json().catch(() => ({}))) as { error?: unknown; message?: unknown };
    const text = [body.message, body.error].find((v): v is string => typeof v === "string" && v.length > 0);
    throw new Error(text ?? "Action failed");
  }
  await throwIfAdminActionFailed(res);
  const body = (await res.json().catch(() => ({}))) as
    | { space_origins?: SpaceOrigin[]; origins?: SpaceOrigin[] }
    | SpaceOrigin[];
  return Array.isArray(body) ? body : body.space_origins ?? body.origins ?? [];
}

// ─── Multiple accounts per integration ─────────────────────────────────────
// Portal session only on the server. Everything here is inert unless the
// server reports multiAccountEnabled (GET /api/auth/me).

/** One entry of GET /api/connections. `accounts` is 0 or 1 until a person adds a second. */
export interface ConnectionEntry {
  name: string;
  connected: boolean;
  autoReconnect?: ReconnectStatus;
  accounts?: number;
  /** Only with two or more accounts: the default one's label (or alias). */
  defaultLabel?: string | null;
}

export interface AccountInfo {
  id: number;
  account: string;
  /** Display text. Provider-derived until the person names the account (labelCustom). */
  label: string | null;
  labelCustom: boolean;
  /** What the provider calls this account (an email or login). Only the owner of the account sees it. */
  remoteId: string | null;
  isDefault: boolean;
  connected: boolean;
  /** Cookie integrations with an instance: the host this account is for. */
  instanceHost?: string | null;
  /** Cookie integrations with a reconnect recipe: this account's own auto-reconnect state. */
  autoReconnect?: ReconnectStatus;
}

export class AccountApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string
  ) {
    super(message);
    this.name = "AccountApiError";
  }
}

async function accountRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, init);
  if (res.status === 401) {
    localStorage.removeItem("awb_token");
    window.location.href = "/login";
    throw new AccountApiError(401, "Unauthorized");
  }
  if (!res.ok) {
    const detail = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new AccountApiError(res.status, detail.message || detail.error || "Request failed", detail.error);
  }
  return res.json() as Promise<T>;
}

const accountsPath = (integration: string) => `/api/connections/${encodeURIComponent(integration)}/accounts`;

export async function listAccounts(integration: string): Promise<{ accounts: AccountInfo[] }> {
  return accountRequest(accountsPath(integration), { headers: getHeaders() });
}

export async function setDefaultAccount(integration: string, id: number): Promise<{ success: boolean }> {
  return accountRequest(`${accountsPath(integration)}/${id}/default`, { method: "PUT", headers: authHeaders() });
}

export async function renameAccount(integration: string, id: number, label: string): Promise<{ success: boolean; label: string | null }> {
  return accountRequest(`${accountsPath(integration)}/${id}`, {
    method: "PUT",
    headers: getHeaders(),
    body: JSON.stringify({ label }),
  });
}

export async function deleteAccount(integration: string, id: number): Promise<{ success: boolean }> {
  return accountRequest(`${accountsPath(integration)}/${id}`, { method: "DELETE", headers: authHeaders() });
}

/** What an OAuth flow is for: a new account, or renewing one. */
export type AccountIntent = "add" | `reconnect:${number}`;

/**
 * Start the flow for one account. OAuth resolves with the consent URL to
 * navigate to; a cookie integration with the live view to log in through.
 */
export async function startAccountAuth(
  integration: string,
  intent: AccountIntent,
  instanceUrl?: string
): Promise<Extract<StartAuthResult, { type: "oauth2" | "cookie" }>> {
  const qs = new URLSearchParams({ intent });
  if (instanceUrl) qs.set("instanceUrl", instanceUrl);
  // A cookie integration warms the browser inside this call: route it to the
  // replica that owns this user's chromium, as startIntegrationAuth does.
  await ensureBrowserSessionKey();
  return accountRequest(`/api/auth/plugin/${encodeURIComponent(integration)}/start?${qs.toString()}`, {
    method: "POST",
    headers: { ...authHeaders(), ...browserSessionHeaders() },
  });
}
