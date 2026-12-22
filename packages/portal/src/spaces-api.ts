// Portal client for /api/spaces. These routes accept the portal session only
// (an API key or OAuth token gets a 401), so every request carries the
// viewer's Bearer token and nothing else.

import type { RoomOp, RoomOpResult } from "./spaces/room-client";

const API_URL = import.meta.env.VITE_API_URL || "";

export type ToolEffect = "read" | "write" | "destructive";
export type SpaceVisibility = "private" | "org" | "users";

export interface SpaceSummary {
  name: string;
  title: string;
  description: string | null;
  ownerEmail: string;
  visibility: SpaceVisibility;
  /** Epoch ms. */
  updatedAt: number;
  mine: boolean;
  /** I marked it as a favorite. */
  favorited: boolean;
  /**
   * How many people have, among those who can still open it. Always 0 for a
   * private Space, where only its owner could have.
   */
  favorite_count: number;
  /** Epoch ms I last opened it, null when I never have. */
  last_opened_at: number | null;
  /** Owner only: people other than you who opened it in the last 30 days. Absent when it could point at individuals. */
  viewers_30d?: number;
  /** Owner: the stored setting. Anyone else: whether it is in effect. */
  delegate_access?: boolean;
  /** On, but paused until the owner confirms a changed tool list. */
  delegation_suspended?: boolean;
  /** Owner only: the stored mode is on but the owner lacks the permission. */
  delegation_blocked?: "no_permission";
  /** Owner only: open requests from people who asked for access. */
  pending_requests?: number;
}

export interface SpaceTool {
  name: string;
  integration: string;
  integrationName: string;
  /** Absent or unrecognised means the shell treats it as destructive. */
  effect?: ToolEffect | string;
  connected?: boolean;
  description?: string;
  /** The tool no longer exists in the registry. */
  missing?: boolean;
  /** False: refused when the Space runs with delegated access. */
  delegable?: boolean;
  /** How a call runs for this viewer. Absent on a read tool. */
  approval?: "auto" | "ask";
  /** The viewer may change `approval` (false for a delegated viewer or a missing tool). */
  approvalEditable?: boolean;
}

export type ApprovalMode = "auto" | "ask";

/**
 * Why a delegated Space cannot run calls right now. "owner_not_connected" is
 * only shown to viewers: delegation is in effect, but the owner has not
 * connected every integration the Space uses.
 */
export interface DelegationOff {
  reason: "turned_off" | "tools_changed" | "owner_not_connected" | "account_changed" | "actions_required";
  message: string;
}

/**
 * "Runs as <label>" for one integration. Present only where the person (or, for
 * a delegated Space, the owner) has two or more accounts. `label` null: a
 * delegated Space whose owner never named the account, shown as "the owner's
 * <Integration> account".
 */
export interface RunsAsEntry {
  integration: string;
  integrationName: string;
  label: string | null;
}

/** What the server's validator flags on an action, in this order. */
export type SpaceActionFlag = "no_when" | "all_viewers" | "param_in_query" | "write_without_fail_if" | "free_text";

export interface SpaceActionParam {
  type: string;
  optional?: boolean;
  values?: string[];
  min?: number;
  max?: number;
  maxLength?: number;
}

/** A named operation a Space declares: the page asks for it by name and the server runs the tool. */
export interface SpaceAction {
  name: string;
  description?: string;
  params?: Record<string, SpaceActionParam>;
  /** Fully-qualified tool the action runs. */
  tool: string;
  integration: string;
  integrationName: string;
  effect: ToolEffect;
  scope?: "result" | "query" | "all_viewers";
  approval?: "auto" | "ask" | null;
  flags: SpaceActionFlag[];
  /** Owner only. */
  definition?: unknown;
}

export interface SpaceDetail {
  name: string;
  title: string;
  description: string | null;
  ownerEmail: string;
  mine: boolean;
  visibility: SpaceVisibility;
  /** Only returned to the owner. */
  users?: string[];
  /** Epoch ms. */
  updatedAt: number;
  tools: SpaceTool[];
  /** True when the page declares actions: it then reaches tools only through them. */
  has_actions?: boolean;
  /** True for a Space with no tools and no actions: nothing to approve, so it opens without the approval screen. */
  static?: boolean;
  actions?: SpaceAction[];
  consented: boolean;
  /** What approving this screen approves; sent back with the approval. */
  consent_hash?: string;
  appUrl: string;
  /**
   * Calls run with the owner's connections. The owner gets the stored
   * setting; anyone else whether it is in effect.
   */
  delegate_access?: boolean;
  /** On, but paused until the owner confirms the changed tool list. */
  delegation_suspended?: boolean;
  /** Owner only: the stored mode is on but the owner lacks the permission. */
  delegation_blocked?: "no_permission";
  /** Set when delegated access is on but cannot run calls (or, for a viewer, the owner must connect first). */
  delegation_off?: DelegationOff | null;
  /** Owner only: the hash of this tool list, sent back to confirm it. */
  tools_hash?: string;
  /** Owner only: an admin allowed this user to delegate access. */
  can_delegate?: boolean;
  /** Which account each integration runs as, when there is a choice. Absent for single-account people. */
  runsAs?: RunsAsEntry[];
  /** Owner only: the accounts a delegated Space is pinned to. */
  delegatedAs?: RunsAsEntry[];
  /** Set with consented false when the viewer had approved before: why they are asked again. */
  reconsent_reason?: "tools" | "approvals" | "page";
  /** The Space declared a room: viewers who have it open share presence and messages. */
  room?: boolean;
}

/**
 * Error codes the Space routes answer with that the portal maps to its own
 * copy. Others (CONSENT_REQUIRED, NOT_CONNECTED, ...) are handled where they
 * occur.
 */
// DELEGATION_PORTAL_ONLY is intentionally not here: only an agent credential
// gets it (an agent may not turn delegation on), and the portal never sends
// one, so the portal has nothing to show for it.
export const DELEGATION_ERROR_CODES = {
  /** PATCH sharing: no admin grant, or an "Only me" audience. */
  NOT_ALLOWED: "DELEGATION_NOT_ALLOWED",
  /** PATCH sharing: the tool list changed since the owner reviewed it. */
  TOOLS_CHANGED: "TOOLS_CHANGED",
  /** POST call: delegation is on but turned off or paused. */
  OFF: "DELEGATION_OFF",
  /** POST call: this tool never runs with someone else's access. */
  TOOL_NOT_DELEGABLE: "TOOL_NOT_DELEGABLE",
} as const;

export interface SpaceErrorBody {
  code: string;
  message: string;
  integration?: string;
  tool?: string;
  /** DELEGATION_OFF: why. */
  reason?: string;
  /** NOT_CONNECTED on a delegated call: the owner must reconnect, not the viewer. */
  delegated?: boolean;
  /** INVALID_PARAMS: the parameter at fault. */
  param?: string;
  /** Action errors: the action that was asked for. */
  action?: string;
  /** CANARY_FAILED: the actions that returned rows the viewer should not see (`rows`). CANARY_UNCHECKED: the actions that could not be checked (`reason`). */
  actions?: SpaceCanaryAction[];
  /** RATE_LIMITED: how long to wait before trying again. */
  retryAfterMs?: number;
}

/** One action named in a CANARY_FAILED (`rows`) or CANARY_UNCHECKED (`reason`) refusal. */
export type SpaceCanaryAction = { action: string; rows?: number; reason?: string };

/** A non-200 from /api/spaces, or a network failure (UPSTREAM_ERROR, status 0). */
export class SpaceApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly integration?: string;
  readonly tool?: string;
  readonly retryAfterMs?: number;
  readonly reason?: string;
  readonly delegated?: boolean;
  readonly param?: string;
  readonly action?: string;
  readonly actions?: SpaceCanaryAction[];

  constructor(status: number, body: Partial<SpaceErrorBody> & { retryAfterMs?: number }) {
    super(body.message || body.code || "Request failed");
    this.name = "SpaceApiError";
    this.status = status;
    this.code = body.code || (status === 401 ? "UNAUTHENTICATED" : "UPSTREAM_ERROR");
    if (body.integration) this.integration = body.integration;
    if (body.tool) this.tool = body.tool;
    if (typeof body.retryAfterMs === "number") this.retryAfterMs = body.retryAfterMs;
    if (typeof body.reason === "string") this.reason = body.reason;
    if (body.delegated === true) this.delegated = true;
    if (typeof body.param === "string") this.param = body.param;
    if (typeof body.action === "string") this.action = body.action;
    if (Array.isArray(body.actions)) this.actions = body.actions;
  }

  /** The shape the bridge sends back to a Space. */
  toBody(): SpaceErrorBody {
    return {
      code: this.code,
      message: this.message,
      ...(this.integration ? { integration: this.integration } : {}),
      ...(this.tool ? { tool: this.tool } : {}),
      ...(this.reason ? { reason: this.reason } : {}),
      ...(this.delegated ? { delegated: true } : {}),
      ...(this.param ? { param: this.param } : {}),
      ...(this.action ? { action: this.action } : {}),
      ...(this.actions ? { actions: this.actions } : {}),
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
    };
  }
}

function bearer(): Record<string, string> {
  const token = localStorage.getItem("awb_token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// The existing portal 401 handling, plus the return path so the viewer lands
// back on the Space they were using after signing in again.
export function redirectToLogin(): void {
  try {
    sessionStorage.setItem("awb_return_to", window.location.pathname + window.location.search);
  } catch {
    // Storage can be unavailable; the redirect still matters more.
  }
  localStorage.removeItem("awb_token");
  window.location.href = "/login";
}

async function request<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const hasBody = init.body !== undefined;
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: init.method ?? "GET",
      // Bodyless requests carry no Content-Type: Fastify rejects an empty
      // application/json body (FST_ERR_CTP_EMPTY_JSON_BODY).
      headers: hasBody ? { ...bearer(), "Content-Type": "application/json" } : bearer(),
      ...(hasBody ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch {
    throw new SpaceApiError(0, { code: "UPSTREAM_ERROR", message: "Network request failed" });
  }
  if (res.status === 401) {
    // REAUTH_REQUIRED is not an expired session: the token is fine but the
    // identity it carries is stale for this action. The shell shows a banner
    // instead of leaving the Space.
    const body = (await res.json().catch(() => ({}))) as Partial<SpaceErrorBody>;
    if (body && typeof body === "object" && body.code === "REAUTH_REQUIRED") throw new SpaceApiError(401, body);
    redirectToLogin();
    throw new SpaceApiError(401, { code: "UNAUTHENTICATED", message: "Sign in again to continue" });
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as Partial<SpaceErrorBody> & { retryAfterMs?: number };
    throw new SpaceApiError(res.status, body && typeof body === "object" ? body : {});
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const seg = encodeURIComponent;

export async function fetchSpaces(): Promise<SpaceSummary[]> {
  const data = await request<{ spaces: SpaceSummary[] }>("/api/spaces");
  return data.spaces ?? [];
}

export function fetchSpace(name: string): Promise<SpaceDetail> {
  return request<SpaceDetail>(`/api/spaces/${seg(name)}`);
}

export interface SpaceSharing {
  visibility: SpaceVisibility;
  users: string[];
  delegate_access: boolean;
  delegation_suspended: boolean;
}

export interface SpaceSharingChange {
  visibility?: SpaceVisibility;
  add_users?: string[];
  remove_users?: string[];
  /** true needs tools_hash: the hash of the tool list the owner reviewed. */
  delegate_access?: boolean;
  tools_hash?: string;
  /** Every action the canary could not check, acknowledged by the owner after a CANARY_UNCHECKED. */
  canary_ack?: string[];
}

/** Owner only. add_users / remove_users leave everyone else on the list. */
export interface SpaceDetailsChange {
  title?: string;
  /** Empty clears it. */
  description?: string;
}

/** Owner only: the title and description, without opening the Space. */
export function updateSpaceDetails(
  name: string,
  change: SpaceDetailsChange
): Promise<{ title: string; description: string | null; updatedAt: number }> {
  return request(`/api/spaces/${seg(name)}`, { method: "PATCH", body: change });
}

/** Owner only: remove the Space and everything stored in it. Cannot be undone. */
export async function deleteSpace(name: string): Promise<void> {
  await request<unknown>(`/api/spaces/${seg(name)}`, { method: "DELETE" });
}

/** Mark or unmark a Space as a favorite; answers the new state and how many people have. */
export function setSpaceFavorite(name: string, on: boolean): Promise<{ favorited: boolean; favorite_count: number }> {
  return request(`/api/spaces/${seg(name)}/favorite`, { method: on ? "PUT" : "DELETE" });
}

/** Tell the server the shell opened this Space. Best effort: a failure changes nothing for the viewer. */
export async function recordSpaceOpen(name: string): Promise<void> {
  try {
    await request(`/api/spaces/${seg(name)}/open`, { method: "POST" });
  } catch {
    /* only used to order the gallery */
  }
}

/** Owner: what the canary run checked when sharing was saved. */
export interface SpaceCanaryResult {
  checked: string[];
  unchecked: Array<{ action: string; reason: string }>;
}

export function updateSpaceSharing(
  name: string,
  change: SpaceSharingChange
): Promise<SpaceSharing & { canary?: SpaceCanaryResult }> {
  return request<SpaceSharing & { canary?: SpaceCanaryResult }>(`/api/spaces/${seg(name)}/sharing`, {
    method: "PATCH",
    body: change,
  });
}

/**
 * Approve the tools as shown: `consentHash` is the detail's `consent_hash`. A
 * Space that changed since answers 409 CONSENT_CHANGED.
 */
export async function grantSpaceConsent(name: string, consentHash: string | undefined): Promise<void> {
  await request<{ ok: true }>(`/api/spaces/${seg(name)}/consent`, {
    method: "POST",
    body: { consent_hash: consentHash },
  });
}

/**
 * Set the viewer's approval modes (only the tools that change). Answers the
 * Space's tool list as it now stands for this viewer.
 */
export function setToolApprovals(name: string, tools: Record<string, ApprovalMode>): Promise<{ tools: SpaceTool[] }> {
  return request<{ tools: SpaceTool[] }>(`/api/spaces/${seg(name)}/tool-approvals`, { method: "PUT", body: { tools } });
}

export async function revokeSpaceConsent(name: string): Promise<void> {
  await request<{ ok: true }>(`/api/spaces/${seg(name)}/consent`, { method: "DELETE" });
}

export interface SpaceCallBody {
  tool: string;
  args?: unknown;
  confirmed?: true;
}

export async function callSpaceTool(name: string, body: SpaceCallBody): Promise<unknown> {
  const data = await request<{ result: unknown }>(`/api/spaces/${seg(name)}/call`, { method: "POST", body });
  return data.result;
}

export interface SpaceActionCall {
  action: string;
  params?: Record<string, unknown>;
  confirmed?: true;
}

/** What an action answers with: rows, one result object, or a bare ok. */
export type SpaceActionResult = { rows: unknown[] } | { result: Record<string, unknown> } | { ok: true };

export function callSpaceAction(name: string, body: SpaceActionCall): Promise<SpaceActionResult> {
  return request<SpaceActionResult>(`/api/spaces/${seg(name)}/action`, { method: "POST", body });
}

export interface SpaceActionPreview {
  outcome: { ok: true; body: unknown } | { ok: false; code: string; message: string; param?: string };
  stats?: { scanned: number; returned: number };
  /** `matches`: whether the filter's own typed comparison matched (decided by the server). */
  compared?: Array<{ field: string; row_value: unknown; viewer_value: unknown; matches: boolean }>;
  /** Only what the action references: `groups` only when it reads them, `attrs` only the referenced keys. */
  viewer: { email: string; groups?: string[]; attrs: Record<string, string | string[]> };
}

/** Owner: run an action as another person, without a side effect, to see what they would get. */
export function previewSpaceAction(
  name: string,
  body: { action: string; params?: Record<string, unknown>; as: string }
): Promise<SpaceActionPreview> {
  return request<SpaceActionPreview>(`/api/spaces/${seg(name)}/actions/preview`, { method: "POST", body });
}

/** Origins an admin has allowed for the `embed` use: the only hosts the portal's video player will show. */
/** Trusted origins a Space may use from the shell: `origins` for video and embeds, `link_origins` for links. */
export interface SpaceShellOrigins {
  origins: string[];
  link_origins: string[];
}

export async function fetchSpaceEmbedOrigins(): Promise<SpaceShellOrigins> {
  const data = await request<{ origins?: string[]; link_origins?: string[] }>("/api/spaces/embed-origins");
  return {
    origins: Array.isArray(data.origins) ? data.origins : [],
    link_origins: Array.isArray(data.link_origins) ? data.link_origins : [],
  };
}

export async function fetchSpaceKvKeys(name: string): Promise<string[]> {
  const data = await request<{ keys: string[] }>(`/api/spaces/${seg(name)}/kv`);
  return data.keys ?? [];
}

/**
 * `undefined` when the key is not set (404 KEY_NOT_FOUND). A Space-level 404
 * (NOT_FOUND: gone, or no longer shared) is an error, not a missing key.
 */
export async function fetchSpaceKv(name: string, key: string): Promise<unknown> {
  try {
    const data = await request<{ value: unknown }>(`/api/spaces/${seg(name)}/kv/${seg(key)}`);
    return data.value;
  } catch (e) {
    if (e instanceof SpaceApiError && e.status === 404 && e.code === "KEY_NOT_FOUND") return undefined;
    throw e;
  }
}

export async function putSpaceKv(name: string, key: string, value: unknown): Promise<void> {
  await request<unknown>(`/api/spaces/${seg(name)}/kv/${seg(key)}`, { method: "PUT", body: { value } });
}

export async function deleteSpaceKv(name: string, key: string): Promise<void> {
  await request<unknown>(`/api/spaces/${seg(name)}/kv/${seg(key)}`, { method: "DELETE" });
}

/**
 * Open the tab's room stream (GET .../room/events). Read through fetch, not
 * EventSource, because EventSource cannot send the Authorization header. The
 * caller reads the status and body; a 401 still sends the viewer to sign in.
 */
export async function openRoomStream(name: string, query: string, signal: AbortSignal): Promise<Response> {
  const res = await fetch(`${API_URL}/api/spaces/${seg(name)}/room/events${query ? `?${query}` : ""}`, {
    headers: { Accept: "text/event-stream", ...bearer() },
    cache: "no-store",
    signal,
  });
  if (res.status === 401) redirectToLogin();
  return res;
}

/** Send a batch of room ops for this tab's conn. One result per op, in order. */
export async function postRoomOps(name: string, conn: string, ops: RoomOp[]): Promise<RoomOpResult[]> {
  const data = await request<{ results?: RoomOpResult[] }>(`/api/spaces/${seg(name)}/room`, {
    method: "POST",
    body: { conn, ops },
  });
  return Array.isArray(data.results) ? data.results : [];
}
