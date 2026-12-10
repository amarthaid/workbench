/**
 * Who the remote account is, as the provider reports it. `remoteId` is the
 * stable identity used to recognise the same account again (it must not change
 * when the person renames or re-authorises); `label` is display text only.
 */
export interface IntegrationIdentity {
  remoteId: string;
  label: string;
}

/** The slice of the tool context an `identify` hook gets: the fresh token and nothing else. */
export interface IdentifyContext {
  userId: string;
  getToken(): Promise<string>;
  /** fetch with the fresh token as a Bearer header. */
  http(url: string, init?: RequestInit): Promise<Response>;
  getConfig(): Record<string, unknown>;
}

/** Extra facts from the token exchange (the provider's raw token response). */
export interface IdentifyInfo {
  tokenResponse: Record<string, unknown>;
}

export interface Integration {
  name: string;
  version: string;
  auth: OAuthConfig | ApiKeyConfig | CookieConfig | NoneConfig;
  /**
   * Optional. Runs right after a successful OAuth token exchange, before the
   * credential is stored, and says which remote account just connected. Return
   * null (or throw) when it cannot tell: the connect still succeeds, the
   * account just has no identity.
   */
  identify?: (ctx: IdentifyContext, info: IdentifyInfo) => Promise<IntegrationIdentity | null>;
  /**
   * false: a person can only ever use one account of this integration at a time.
   * The `account` argument is ignored and the default connection is always
   * used, however many rows exist. For plugins that write their own
   * credentials from a tool handler (clevertap) and so must never run against
   * a multi-account row. Omitted means true.
   */
  multiAccount?: boolean;
  // Optional presentation metadata (portal + agent UX). All backward-compatible.
  displayName?: string;
  description?: string;
  // Logo: either an https URL (used as-is) or a filename bundled in the plugin
  // dir (served via /api/integrations/:name/logo).
  logo?: string;
  categories?: string[];
  // When set, enables the curl proxy for this integration. The agent can call
  // curl_session to mint a short-lived token and then hit /c/<name>/... to
  // proxy arbitrary API calls with the user's stored credential injected.
  //
  // Either `baseUrl` (static) or `resolver` (dynamic, resolved server-side
  // from per-connection config at request time) must be set.
  proxy?: {
    // Static API base URL, e.g. "https://api.github.com". May also be a
    // template using "cloud-id" as a placeholder for Atlassian integrations
    // — ctx.http() resolves it automatically.
    baseUrl?: string;
    // Dynamic resolver name. The proxy resolves the real base URL at request
    // time using per-connection config stored at connect time.
    resolver?: "instance-url" | "newrelic-region";
    // Path suffix appended to the resolved instance URL (used with
    // resolver: "instance-url"), e.g. "/api/v4".
    pathPrefix?: string;
  };
}

export interface OAuthConfig {
  type: "oauth2";
  authorizationUrl: string;
  tokenUrl: string;
  scopes: string[];
  // Self-hosted support. When set, the integration accepts a user-supplied
  // instance base URL at connect time (e.g. a private GitLab at
  // https://gitlab.acme.com). The authorize/token URLs above act as the
  // cloud default; for a custom instance the server keeps their *paths* and
  // swaps in the user's origin. The chosen instance origin is persisted on the
  // connection and exposed to tools via ctx.getConfig().instanceUrl so they can
  // build the right API base. Cloud-only integrations omit this block.
  instance?: {
    // Portal field label, e.g. "GitLab instance URL".
    label: string;
    // Placeholder shown in the portal input, e.g. "https://gitlab.example.com".
    placeholder?: string;
    // Prefilled default origin, e.g. "https://gitlab.com" (the cloud host).
    default: string;
  };
}

export interface ApiKeyConfig {
  type: "apikey";
  // Header the credential is sent in, e.g. "Api-Key" (New Relic) or
  // "Authorization". The value is the secret field below, sent verbatim (no
  // "Bearer " prefix — bake any scheme into the value if one is needed).
  headerName: string;
  // Connect-time form fields shown in the portal. Exactly one field marks the
  // credential with `secret: true` — it's stored encrypted as the connection's
  // access token and attached to ctx.http() as `headerName`. Any remaining
  // fields (e.g. an account region) are stored as per-connection config and
  // surfaced to tools via ctx.getConfig()[field.key].
  fields: ApiKeyField[];
  // Hosts ctx.http() is allowed to send the API key to. When set, the server
  // rejects any request to a host not in this list (exact match or a subdomain)
  // before attaching the credential — the apikey analogue of cookieDomains.
  //
  // PLUGIN CONTRACT: unlike the cookie/oauth branches, ctx.http() for apikey
  // auth performs NO host validation when this is omitted. A plugin that passes
  // a user- or tool-supplied URL to ctx.http() MUST set allowedHosts (or guard
  // the host itself) or it will forward the API key to whatever host it's given.
  allowedHosts?: string[];
}

export interface ApiKeyField {
  // Form name + config/getConfig() key, e.g. "apiKey" or "region".
  key: string;
  // Portal field label, e.g. "New Relic User API Key".
  label: string;
  // Helper text shown under the label.
  description?: string;
  // Placeholder shown in the input.
  placeholder?: string;
  // The credential itself — stored encrypted, rendered as a masked input.
  // Exactly one field per integration should set this.
  secret?: boolean;
  // Optional fixed choices — rendered as a <select> instead of a text input.
  options?: string[];
  // When true the field may be left blank at connect time (e.g. a default
  // account id tools fall back to). Non-optional fields are required.
  optional?: boolean;
  // When true renders a multiline textarea (e.g. for JSON arrays). Works with
  // secret fields as well — still encrypted but shown as a textbox.
  multiline?: boolean;
}

export type ReconnectStep =
  | { goto: string }
  | { click: string; optional?: boolean; timeoutMs?: number }
  | { fill: string; value: string; timeoutMs?: number }
  | { press: string }
  | { waitFor: string; timeoutMs?: number }
  | { waitUrl: string; timeoutMs?: number };

export interface ReconnectCredentialSlot {
  key: string;
  label: string;
  secret?: boolean;
}

export interface CookieSessionConfig {
  /** GET path on targetDomain that proves the session is alive. */
  probe?: { path: string; alive: number[] };
  /** A ctx.http response matching this means the session is dead. */
  dead: { status: number[]; redirectTo?: string };
  /**
   * Lightweight session renewal tried before the dead/reconnect path, e.g.
   * Grafana's token rotation. When a ctx.http response matches `when`, the
   * server sends this request on the connection's own origin with the same
   * cookies, keeps the cookies it sets, and on a 2xx retries the call once.
   */
  refresh?: CookieSessionRefresh;
}

export interface CookieSessionRefresh {
  /** Default "GET". */
  method?: "GET" | "POST";
  /** Path on the connection's origin; must start with "/". */
  path: string;
  /**
   * Which responses trigger it. `status` defaults to session.dead.status;
   * `bodyIncludes`, when given, must also appear in the response body text.
   */
  when?: { status?: number[]; bodyIncludes?: string };
}

export interface CookieReconnectConfig {
  credentials?: ReconnectCredentialSlot[];
  /** Hosts outside cookieDomains the recipe may visit (the identity provider). */
  allowHosts?: string[];
  steps: ReconnectStep[];
  timeoutMs?: number;
}

export interface CookieConfig {
  type: "cookie";
  loginUrl: string;
  targetDomain: string;
  cookieDomains?: string[];
  session?: CookieSessionConfig;
  reconnect?: CookieReconnectConfig;
  // Per-connection instance (e.g. one Grafana per environment). When set, the
  // portal asks for an https origin at connect time and the connection keeps
  // it as config.instanceUrl. The fields above then describe the default
  // instance: targetDomain and cookieDomains become the chosen host, and
  // absolute URLs on the default host (loginUrl, reconnect goto/waitUrl) get
  // the chosen origin. reconnect.allowHosts (the identity provider) is kept.
  instance?: {
    // Portal field label, e.g. "Grafana URL".
    label: string;
    // Placeholder shown in the portal input.
    placeholder?: string;
    // Prefilled default origin, e.g. "https://grafana.example.com".
    default: string;
  };
}

export interface NoneConfig {
  type: "none";
}

// Side-effect label for a tool, used to decide whether a call can run silently
// or needs user confirmation:
//   read        changes nothing (list, get, search, download, query).
//   write       creates or edits in a recoverable or additive way (create an
//               issue, comment, upload, create a draft, update a field).
//   destructive deletes, trashes, overwrites wholesale, merges, closes,
//               cancels, sends or posts on the user's behalf, changes sharing
//               or permissions, or is otherwise irreversible or outward-facing.
export type ToolEffect = "read" | "write" | "destructive";

export interface ToolDefinition {
  name: string;
  description: string;
  integration: string;
  inputSchema: unknown;
  // Optional for backward compatibility with third-party plugins. An
  // unlabelled tool is treated as "destructive" (see effectOf).
  effect?: ToolEffect;
  // false: refused when a Space runs with its owner's access (delegated
  // access), e.g. tools that rewrite their own stored credential. Unset means
  // delegable.
  delegable?: boolean;
  // Space actions: how a viewer- or param-derived string is made safe inside a
  // text this tool writes into another system. "formula": a leading =, +, -, @,
  // tab or carriage return gets a leading apostrophe (spreadsheets). "slack":
  // & < > become entities. Unset means no encoding unless the action asks.
  textSink?: "formula" | "slack";
}

/** A tool's effective side-effect label: unlabelled tools count as destructive. */
export function effectOf(tool: { effect?: ToolEffect }): ToolEffect {
  return tool.effect ?? "destructive";
}

export interface Connection {
  userId: string;
  integration: string;
  connectedAt: number;
  scopes: string[];
}

export interface AuditEvent {
  /** Unique per event, set by the audit logger. What a consumer de-duplicates on. */
  event_id?: string;
  user_id: string;
  integration?: string;
  tool?: string;
  action:
    | "EXECUTE"
    | "CONNECT"
    | "DISCONNECT"
    | "REFRESH"
    | "ADMIN_USER_DISABLE"
    | "ADMIN_USER_ENABLE"
    | "ADMIN_KEY_REVOKE"
    | "ADMIN_PERMISSION_SET"
    | "ADMIN_PERMISSION_CLEAR"
    | "ADMIN_INTEGRATION_SET"
    | "ADMIN_CUSTOM_APPS_POLICY"
    | "ADMIN_BROWSER_BLOCKLIST"
    | "ADMIN_SESSION_TRANSFER_SET"
    | "SPACE_ORIGIN_ADD"
    | "SPACE_ORIGIN_REMOVE"
    | "SPACE_ORIGIN_UPDATE"
    | "CURL_SESSION"
    | "CURL_REQUEST"
    | "ADMIN_AUDIT_PAYLOAD_VIEW"
    | "SPACE_DELEGATION_ON"
    | "SPACE_DELEGATION_OFF"
    | "APPROVAL_REQUEST"
    | "APPROVAL_APPROVE"
    | "APPROVAL_REJECT"
    | "APPROVAL_CANCEL"
    | "SPACE_APPROVAL_CHANGE"
    | "SPACE_DELETE"
    | "ADMIN_IDENTITY_ATTR_SET"
    | "ADMIN_IDENTITY_ATTR_DELETE"
    | "ADMIN_IDENTITY_SET"
    | "SPACE_ACTION_PREVIEW";
  success: boolean;
  error?: string;
  /** The user's email when the event was written (null if unknown). */
  user_email?: string | null;
  /** Request origin, when the event came from a request (see server src/audit/context.ts). */
  source_ip?: string;
  user_agent?: string;
  /** How the request authenticated: api_key, oauth, session (portal) or curl_token. */
  auth_method?: string;
  /** OAuth client, for auth_method "oauth". The name is self-declared at registration. */
  client_id?: string;
  client_name?: string;
  /**
   * Who triggered the call when it ran on someone else's access (a delegated
   * Space): user_id is whose access ran, actor_user_id is the viewer. Absent
   * on ordinary calls.
   */
  actor_user_id?: string;
  actor_email?: string | null;
  /** The Space action that ran (an EXECUTE row from a Space's action route). Absent otherwise. */
  space_action?: string;
  /** Which account (alias) of the integration the call ran as, when one was resolved. */
  account?: string;
  /** AUDIT_PAYLOAD: sanitised JSON text of the arguments the agent sent, capped. */
  args?: string;
  args_truncated?: boolean;
  /** Size of the full sanitised arguments before any cut (UTF-8 bytes). */
  args_bytes?: number;
  /** AUDIT_PAYLOAD=full: sanitised JSON text of the result, capped. */
  result?: string;
  result_truncated?: boolean;
  /** Size of the full sanitised result before any cut (UTF-8 bytes). */
  result_bytes?: number;
  duration_ms?: number;
  timestamp: string;
}
