import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { effectOf } from "@a-workbench/shared";
import { noteRequestAuth, currentAuditContext, runWithAuditContext } from "../audit/context";
import { auditLogger } from "../audit/logger";
import { db } from "../db";
import { verifySession, verifySessionJwt } from "../auth/session";
import { getUserById } from "../auth/users";
import { getToken } from "../auth/tokens";
import { hasValidCookies } from "../auth/cookie";
import { registry } from "../plugins/registry";
import {
  approvalEditable,
  approvalFor,
  autoSet,
  checkConsent,
  delegatedFor,
  defaultMode,
  getApprovalRows,
  isInternalTool,
  policyRows,
  recordApprovalChange,
  recordSpaceDelete,
  shownConsentHash,
  writeApprovals,
  type ApprovalMode,
  type ApprovalRows,
} from "./approvals";
import { executeDelegated, executeSingle } from "../mcp/meta-tools";
import { buildViewerIdentity, identityStale } from "../identity/viewer";
import { precheckAction, runAction } from "./actions/run";
import { runCanary, type CanaryReport } from "./actions/canary";
import { normaliseEmail } from "../identity/viewer";
import { referencedViewerPaths, referencesIdentityAttributes } from "./actions/refs";
import { validateSpaceActions } from "./actions/wiring";
import type { ActionDef, Executor } from "./actions/types";
import { can } from "../permissions/store";
import { canView, type Viewer } from "./access";
import { delegationFor, mayEnableDelegation, recordDelegationChange, recordModeReset, type DelegationState } from "./delegation";
import {
  changeShares,
  delegationSuspended,
  getShares,
  getSpace,
  distinctOpeners,
  favoriteCounts,
  grantConsent,
  hasFiles,
  refreshConsentVersion,
  isValidKvKey,
  kvDelete,
  kvGet,
  kvKeys,
  kvPut,
  listAllSpaces,
  ownerEmailOf,
  OPENERS_FLOOR,
  parseEmails,
  recordOpen,
  revokeConsent,
  deleteSpace,
  isStaticSpace,
  setFavorite,
  spaceContractHash,
  userSpaceStates,
  updateSpaceMeta,
  type DelegatePins,
  type Space,
  type Visibility,
} from "./store";
import { pendingRequestCounts } from "../approvals/kinds";
import { mintSig } from "./sig";
import { pinnedConnection, pinsValid, resolveOwnerPins, runsAsFor, viewerAccountFor } from "./pins";
import { config } from "../config";
import { takeOwnerToken, takeToken } from "./rate-limit";
import { getSettings } from "../settings/instance-settings";
import { registerRoomRoutes } from "./rooms/routes";
import { kickRoom as kickRoomDefault } from "./rooms/kick";
import type { RoomHub } from "./rooms/hub";
import type { SpaceOriginUse } from "../settings/space-origins";

// The portal API behind the Space shell. Portal session only: the shell is the
// one place a human drives a Space, and an agent credential (API key, OAuth
// token) must not be able to act as a Space's viewer. See the admin scope
// (src/api/admin-scope.ts) for the same pattern, and
// docs/findings/2026-11-07-spaces-bridge.md for why the session itself is
// never handed to the Space.

const viewers = new WeakMap<object, Viewer>();

function viewerOf(request: object): Viewer {
  const v = viewers.get(request);
  if (!v) throw new Error("viewerOf called outside the spaces scope");
  return v;
}

const OPENED_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
function openersShown(visibility: Visibility, n: number | undefined): boolean {
  return n !== undefined && (visibility === "org" || n >= OPENERS_FLOOR);
}

const MAX_TITLE = 120;
const MAX_DESCRIPTION = 1000;

interface ErrorBody {
  code: string;
  message: string;
  integration?: string;
  tool?: string;
  retryAfterMs?: number;
  // The account a call will run as, when the person (or the owner) has several.
  runsAs?: Array<{ integration: string; integrationName: string; label: string | null }>;
  // DELEGATION_OFF: why ("turned_off" | "tools_changed"); OWNER_NOT_CONNECTED
  // on a call: "owner_not_connected", the same reason the detail shows.
  reason?: string;
  // NOT_CONNECTED on a delegated call: the owner must reconnect, not the viewer.
  delegated?: boolean;
  // Space actions: the action asked for, and the parameter an INVALID_PARAMS names.
  action?: string;
  param?: string;
  // CANARY_FAILED: the actions that returned rows for a viewer who does not exist.
  // CANARY_UNCHECKED: the actions the canary could not check, with the reason.
  actions?: Array<{ action: string; rows: number } | { action: string; reason: string }>;
}

/** The viewer values the preview shows: only what the action references. */
function previewViewer(def: ActionDef, identity: { email: string | null; groups: string[]; attrs: Record<string, string | string[]> }) {
  const paths = referencedViewerPaths(def);
  const attrs: Record<string, string | string[]> = {};
  for (const p of paths) {
    if (p.startsWith("attrs.") && Object.hasOwn(identity.attrs, p.slice(6))) attrs[p.slice(6)] = identity.attrs[p.slice(6)];
  }
  return { email: identity.email, ...(paths.includes("groups") ? { groups: identity.groups } : {}), attrs };
}

function fail(reply: FastifyReply, status: number, body: ErrorBody) {
  return reply.code(status).send(body);
}

function notFound(reply: FastifyReply) {
  return fail(reply, 404, { code: "NOT_FOUND", message: "This Space does not exist or was not shared with you." });
}

/**
 * The Space when the viewer may open it, else null (always answered as 404,
 * so names cannot be probed). A Space whose first upload has not landed is
 * not visible to anyone yet.
 */
async function openable(name: string, viewer: Viewer): Promise<Space | null> {
  const space = await getSpace(name);
  if (!space || !hasFiles(space.name)) return null;
  return (await canView(space, viewer)) ? space : null;
}

// `pinned`: a delegated Space's connection for this integration. Without it the
// default account answers (getToken never picks a non-default one), so a
// connected-but-not-default account does not count as connected.
async function isConnected(integration: string, userId: string, pinned?: number): Promise<boolean> {
  const integ = registry.getIntegration(integration);
  if (!integ) return false;
  if (integ.auth.type === "none") return true;
  if (integ.auth.type === "cookie") return hasValidCookies(userId, integration);
  return !!(await (pinned !== undefined ? getToken(userId, integration, { connectionId: pinned }) : getToken(userId, integration)));
}

const isInternal = isInternalTool;

/**
 * The tool list the portal shows for a Space: effect, connection state, and for
 * each usable non-read tool its approval mode (from `rows`, the one policy read
 * of the request) and whether the viewer may change it.
 */
async function buildToolList(space: Space, viewerId: string, connectedAs: string, rows: ApprovalRows, usePins = false) {
  const tools = [];
  for (const name of space.tools) {
    const tool = registry.getTool(name);
    const integ = tool ? registry.getIntegration(tool.integration) : undefined;
    if (!tool || !integ || isInternal(tool)) {
      tools.push({
        name,
        integration: "",
        integrationName: "",
        effect: "destructive" as const,
        connected: false,
        description: "",
        missing: true,
        delegable: false,
        approval: "ask" as const,
        approvalEditable: false,
      });
      continue;
    }
    // A tool that is not delegable never runs for a delegated viewer, so a mode would only mislead.
    const neverRuns = delegatedFor(space, viewerId) && tool.delegable === false;
    const approval = neverRuns ? null : approvalFor(space, viewerId, name, rows);
    tools.push({
      name,
      integration: tool.integration,
      integrationName: integ.displayName ?? tool.integration,
      effect: effectOf(tool),
      connected: await isConnected(tool.integration, connectedAs, usePins ? pinnedConnection(space, tool.integration) : undefined),
      description: tool.description ?? "",
      delegable: tool.delegable !== false,
      ...(approval ? { approval, approvalEditable: approvalEditable(space, viewerId, name) } : {}),
    });
  }
  return tools;
}

/**
 * Display names of the integrations the Space's tools need that the viewer has
 * not connected. Tools that no longer exist are ignored: they cannot run, so
 * there is nothing to connect for them.
 */
async function unconnectedIntegrations(space: Space, userId: string, usePins = false): Promise<string[]> {
  const seen = new Map<string, string>();
  for (const name of space.tools) {
    const tool = registry.getTool(name);
    const integ = tool ? registry.getIntegration(tool.integration) : undefined;
    if (!tool || !integ || isInternal(tool) || seen.has(tool.integration)) continue;
    if (!(await isConnected(tool.integration, userId, usePins ? pinnedConnection(space, tool.integration) : undefined))) seen.set(tool.integration, integ.displayName ?? tool.integration);
  }
  return [...seen.values()];
}

/**
 * For a viewer of a delegated Space (delegation in effect, viewer not the
 * owner): why they cannot enter it yet, when the owner is missing a connection
 * for any integration the Space uses (same rule as unconnectedIntegrations).
 * It names the missing integrations, which a viewer needs to understand why
 * they are held; it says nothing of the owner's permission or account.
 */
async function ownerNotConnectedMessage(space: Space, ownerId: string): Promise<string | null> {
  const missing = await unconnectedIntegrations(space, ownerId, true);
  if (missing.length === 0) return null;
  const ownerEmail = (await ownerEmailOf(space.ownerId)) ?? "The owner";
  return `${ownerEmail} needs to reconnect ${missing.join(", ")} before this Space can be used.`;
}

/**
 * Resolve a requested tool to one of the Space's declared tools. Accepts the
 * fully-qualified name, or a bare suffix like /rest: with an integration hint,
 * `<integration>_<tool>` or a declared tool of that integration ending in
 * `_<tool>` (so `atlassian-bitbucket` + `list_prs` finds `bitbucket_list_prs`);
 * without one, the single declared tool ending in `_<tool>`. Never lands
 * outside the declared list.
 */
export function resolveDeclaredTool(declared: readonly string[], tool: unknown, integration?: unknown): string | null {
  if (typeof tool !== "string" || tool === "") return null;
  const hint = typeof integration === "string" && integration !== "" ? integration : undefined;
  const ofHint = (name: string) => !hint || registry.getTool(name)?.integration === hint;

  if (declared.includes(tool) && ofHint(tool)) return tool;
  if (hint && declared.includes(`${hint}_${tool}`)) return `${hint}_${tool}`;
  const suffix = `_${tool}`;
  const matches = declared.filter((d) => d.endsWith(suffix) && (hint ? registry.getTool(d)?.integration === hint : true));
  return matches.length === 1 ? matches[0] : null;
}

/** True when any string (or object key) anywhere in `value` contains `{{vault:`. */
export function containsVaultRef(value: unknown, depth = 0): boolean {
  if (depth > 64) return true; // absurd nesting: refuse rather than recurse forever
  if (typeof value === "string") return value.includes("{{vault:");
  if (Array.isArray(value)) return value.some((v) => containsVaultRef(v, depth + 1));
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.includes("{{vault:")) return true;
      if (containsVaultRef(v, depth + 1)) return true;
    }
  }
  return false;
}

type Refuse = (status: number, err: ErrorBody) => Promise<FastifyReply>;

/**
 * Refusals of a delegated call from the delegation step on are audited as the
 * owner's row with the viewer as actor, so "every call is audited" holds for
 * refusals too. The actor goes in a copy of the request's audit context, scoped
 * to this write (the AsyncLocalStorage scope ends when it returns). A failed
 * write is logged and the refusal still answers, as with recordDelegationChange.
 * Shared by /call and /action; `spaceAction` marks the row for /action.
 */
function makeRefuser(
  reply: FastifyReply,
  space: Space,
  integration: string,
  toolName: string,
  actor: string | undefined,
  spaceAction?: string
): Refuse {
  return async (status, err) => {
    if (actor) {
      try {
        await runWithAuditContext(
          {
            ...(currentAuditContext() ?? {}),
            client_name: `space:${space.name}`,
            actor_user_id: actor,
            ...(spaceAction !== undefined ? { space_action: spaceAction } : {}),
          },
          () =>
            auditLogger.log({
              user_id: space.ownerId,
              integration,
              tool: toolName,
              action: "EXECUTE",
              success: false,
              error: err.code,
            })
        );
      } catch (e) {
        console.error(
          `[spaces] audit of refused delegated call failed: space=${space.name} tool=${toolName} code=${err.code}: ` +
            (e instanceof Error ? e.message : String(e))
        );
      }
    }
    return fail(reply, status, err);
  };
}

/** The viewer's rate limit, taken before anything that can be refused and audited. Null: allowed. */
function viewerRateRefusal(reply: FastifyReply, viewerId: string, space: Space, integration: string, toolName: string, extra: Partial<ErrorBody> = {}) {
  const r = takeToken(viewerId, space.name);
  if (r.ok) return null;
  return fail(reply, 429, {
    code: "RATE_LIMITED",
    message: "Too many calls. Try again shortly.",
    retryAfterMs: r.retryAfterMs,
    integration,
    tool: toolName,
    ...extra,
  });
}

/**
 * Delegation, decided per call: an owner mode that is no longer valid is
 * refused, never run with the viewer's own access instead. The owner opening
 * their own Space is never delegation, so it costs no lookup.
 */
async function delegationOf(space: Space, viewerId: string): Promise<{ delegation: DelegationState; actor: string | undefined }> {
  const delegation: DelegationState = space.ownerId === viewerId ? { mode: "viewer" } : await delegationFor(space);
  return { delegation, actor: delegation.mode === "viewer" ? undefined : viewerId };
}

/**
 * The delegation refusals shared by both call routes: off or paused, the owner
 * missing a connection (the Space is closed to viewers whichever tool was
 * asked for), and a tool that cannot run with someone else's access. Null:
 * nothing refused.
 */
async function delegationRefusal(
  space: Space,
  delegation: DelegationState,
  actor: string | undefined,
  tool: PluginToolLike,
  toolName: string,
  refuse: Refuse,
  extra: Partial<ErrorBody> = {}
): Promise<{ reply: FastifyReply } | null> {
  if (delegation.mode === "off") {
    return { reply: await refuse(403, { code: "DELEGATION_OFF", reason: delegation.reason, message: delegation.message, integration: tool.integration, tool: toolName, ...extra }) };
  }
  if (delegation.mode === "owner" && actor) {
    const held = await ownerNotConnectedMessage(space, delegation.runAs);
    if (held) {
      return { reply: await refuse(409, { code: "OWNER_NOT_CONNECTED", reason: "owner_not_connected", message: held, integration: tool.integration, tool: toolName, ...extra }) };
    }
  }
  if (actor && tool.delegable === false) {
    return { reply: await refuse(403, { code: "TOOL_NOT_DELEGABLE", message: `${toolName} cannot run with someone else's access.`, integration: tool.integration, tool: toolName, ...extra }) };
  }
  return null;
}

type PluginToolLike = NonNullable<ReturnType<typeof registry.getTool>>;

/** When delegated, the owner's bucket per Space too, so many viewers cannot exhaust the owner's upstream quota. Taken last, only for a call about to run. */
function ownerRateRefusal(reply: FastifyReply, space: Space, actor: string | undefined, integration: string, toolName: string, extra: Partial<ErrorBody> = {}) {
  if (!actor) return null;
  const r = takeOwnerToken(space.ownerId, space.name);
  if (r.ok) return null;
  return fail(reply, 429, {
    code: "RATE_LIMITED",
    message: "Too many calls. Try again shortly.",
    retryAfterMs: r.retryAfterMs,
    integration,
    tool: toolName,
    ...extra,
  });
}

/**
 * A viewer's own call runs as their default account, reads and writes alike.
 * With several accounts and none chosen it is held, in words that name no
 * account: the page sees only that a choice is needed.
 */
async function viewerAccountOrRefusal(
  reply: FastifyReply,
  viewerId: string,
  integration: string,
  toolName: string,
  extra: Partial<ErrorBody> = {}
): Promise<{ account: string | undefined } | { reply: FastifyReply }> {
  const v = await viewerAccountFor(viewerId, integration);
  if (v.kind === "ambiguous") {
    return {
      reply: fail(reply, 409, { code: "ACCOUNT_REQUIRED", message: "Choose a default account in Settings.", integration, tool: toolName, ...extra }),
    };
  }
  return { account: v.kind === "default" ? v.account : undefined };
}

/** NOT_CONNECTED as the page sees it: a delegated call names the owner, never a connect action for the viewer. */
async function notConnectedBody(
  space: Space,
  actor: string | undefined,
  tool: PluginToolLike,
  toolName: string,
  upstream: { message?: string; integration?: string },
  extra: Partial<ErrorBody> = {}
): Promise<ErrorBody> {
  if (actor) {
    const ownerEmail = (await ownerEmailOf(space.ownerId)) ?? "The owner";
    const integrationName = registry.getIntegration(tool.integration)?.displayName ?? tool.integration;
    return {
      code: "NOT_CONNECTED",
      delegated: true,
      message: `${ownerEmail} needs to reconnect ${integrationName}.`,
      integration: tool.integration,
      tool: toolName,
      ...extra,
    };
  }
  return {
    code: "NOT_CONNECTED",
    message: upstream.message ?? `${tool.integration} is not connected.`,
    integration: upstream.integration ?? tool.integration,
    tool: toolName,
    ...extra,
  };
}

/** The Space's actions as the detail shows them. */
async function buildActionList(space: Space, viewerId: string, rows: ApprovalRows, owner: boolean) {
  if (!space.actions) return [];
  const checked = await validateSpaceActions(space.actions);
  const flags = checked.ok ? checked.flags : {};
  const out = [];
  for (const [name, def] of Object.entries(space.actions)) {
    const toolName = def.steps[0].tool;
    const tool = registry.getTool(toolName);
    const integ = tool ? registry.getIntegration(tool.integration) : undefined;
    const usable = !!tool && !!integ && !isInternal(tool);
    out.push({
      name,
      description: def.description ?? "",
      params: def.params ?? {},
      tool: toolName,
      integration: usable ? tool.integration : "",
      integrationName: usable ? (integ?.displayName ?? tool.integration) : "",
      effect: usable ? effectOf(tool) : ("destructive" as const),
      scope: def.scope ?? null,
      approval: usable ? approvalFor(space, viewerId, toolName, rows) : ("ask" as const),
      flags: flags[name] ?? [],
      ...(owner ? { definition: def } : {}),
    });
  }
  return out;
}

export async function registerSpaceApiRoutes(app: FastifyInstance, opts: { roomHub?: RoomHub } = {}): Promise<void> {
  // Open room streams recheck access after a change. Through the hub these
  // routes use (one per process, or the one a test passes in).
  const kickRoom = (name: string) => (opts.roomHub ? opts.roomHub.kick(name) : kickRoomDefault(name));
  await app.register(
    async (scope) => {
      // Authorization: Bearer <portal session JWT> only. The shared
      // authenticate() prefers x-workbench-api-key, so it is not used here and
      // that header is ignored. verifySession also refuses disabled users.
      scope.addHook("preHandler", async (request, reply) => {
        const auth = request.headers.authorization;
        // Room POSTs are the hot path of a live cursor: they verify the token
        // without the database. Their conn exists only while its stream does,
        // and the stream rechecks the full session every 60 s (rooms/routes.ts).
        const relay = (request.routeOptions.config as { roomRelay?: boolean } | undefined)?.roomRelay === true;
        let session: { userId: string; email: string } | null = null;
        if (typeof auth === "string" && auth.startsWith("Bearer ")) {
          try {
            session = relay ? await verifySessionJwt(auth.slice(7)) : await verifySession(auth.slice(7));
          } catch {
            session = null;
          }
        }
        if (!session) {
          return fail(reply, 401, { code: "UNAUTHENTICATED", message: "Sign in to the portal to open Spaces." });
        }
        if (relay) {
          viewers.set(request, { userId: session.userId, email: null });
          noteRequestAuth(request, "session");
          return;
        }
        // The email from the database, not the JWT: a token minted before an
        // email change must not keep matching the old share list.
        const user = await getUserById(session.userId);
        const email = user?.email ?? session.email ?? null;
        viewers.set(request, { userId: session.userId, email: email ? email.toLowerCase() : null });
        noteRequestAuth(request, "session");
      });

      // The hosts a Space may ask the portal to play video from: the admin's
      // trusted origins that carry the embed use. From the in-memory snapshot.
      scope.get("/embed-origins", async (_request, reply) => {
        reply.header("cache-control", "private, max-age=30");
        const list = getSettings().space_origins;
        const withUse = (use: SpaceOriginUse) => list.filter((e) => e.uses.includes(use)).map((e) => e.origin);
        return { origins: withUse("embed"), link_origins: withUse("link") };
      });

      scope.get("/", async (request) => {
        const viewer = viewerOf(request);
        const out = [];
        // One permission read per request, only when the viewer owns a delegated Space.
        let ownerCan: boolean | undefined;
        const [states, favoriteTotals, openers, requestCounts] = await Promise.all([
          userSpaceStates(viewer.userId),
          favoriteCounts(),
          distinctOpeners(viewer.userId, Date.now() - OPENED_WINDOW_MS),
          pendingRequestCounts(viewer.userId),
        ]);
        for (const s of await listAllSpaces()) {
          if (!hasFiles(s.name)) continue;
          if (!(await canView(s, viewer))) continue;
          const mine = s.ownerId === viewer.userId;
          // Same rule as the detail: the owner sees the stored mode, anyone
          // else only whether it is in effect. Viewer-mode Spaces skip the
          // permission read.
          const delegation = mine || s.accessMode !== "owner" ? null : await delegationFor(s);
          if (mine && s.accessMode === "owner" && ownerCan === undefined) {
            ownerCan = await can(viewer.userId, "spaces.delegate_access");
          }
          out.push({
            name: s.name,
            title: s.title,
            description: s.description,
            ownerEmail: s.ownerEmail,
            visibility: s.visibility,
            updatedAt: s.updatedAt,
            mine,
            favorited: states.get(s.name)?.favorited ?? false,
            favorite_count: favoriteTotals.get(s.name) ?? 0,
            last_opened_at: states.get(s.name)?.lastOpenedAt ?? null,
            // Owner only, and only when it cannot point at individuals.
            ...(mine && openersShown(s.visibility, openers.get(s.name))
              ? { viewers_30d: openers.get(s.name) as number }
              : {}),
            // Owner only: open access requests for this Space (people asking to be added).
            ...(mine ? { pending_requests: requestCounts.get(s.name) ?? 0 } : {}),
            delegate_access: mine ? s.accessMode === "owner" : delegation?.mode === "owner",
            delegation_suspended: mine
              ? delegationSuspended(s) || !(await pinsValid(s))
              : delegation?.mode === "off" && (delegation.reason === "tools_changed" || delegation.reason === "account_changed" || delegation.reason === "actions_required"),
            ...(mine && s.accessMode === "owner" && ownerCan === false ? { delegation_blocked: "no_permission" as const } : {}),
          });
        }
        return { spaces: out };
      });

      scope.get<{ Params: { name: string } }>("/:name", async (request, reply) => {
        const viewer = viewerOf(request);
        const space = await openable(request.params.name, viewer);
        if (!space) return notFound(reply);
        const mine = space.ownerId === viewer.userId;
        // Read the owner's permission once: for can_delegate and for the mode.
        const ownerCanDelegate = mine ? await can(viewer.userId, "spaces.delegate_access") : undefined;
        const delegation = await delegationFor(space, { ownerCanDelegate });
        // Delegated: the tools run with the owner's connections, so that is
        // what "connected" reports.
        const connectedAs = delegation.mode === "owner" ? delegation.runAs : viewer.userId;
        // A viewer of a delegated Space is held at a gate (not the consent
        // screen) until the owner has connected everything the Space uses.
        // The owner opening their own Space gets the ordinary connect gate.
        const ownerGate =
          !mine && delegation.mode === "owner" ? await ownerNotConnectedMessage(space, delegation.runAs) : null;

        // One policy read for the whole request: the tool list, the shown
        // hash and the consent state all come from the same rows.
        const rows = await policyRows(space, viewer.userId);
        const tools = await buildToolList(space, viewer.userId, connectedAs, rows, delegation.mode === "owner");
        const actions = await buildActionList(space, viewer.userId, rows, mine);
        const consent = await checkConsent(space, viewer.userId, rows);
        const runsAs = await runsAsFor(space, viewer.userId);
        const delegatedAs = mine && space.accessMode === "owner" ? await runsAsFor(space, "", undefined, true) : [];

        return {
          name: space.name,
          title: space.title,
          description: space.description,
          ownerEmail: await ownerEmailOf(space.ownerId),
          mine,
          visibility: space.visibility,
          users: mine ? await getShares(space.name) : [],
          updatedAt: space.updatedAt,
          tools,
          has_actions: space.actions !== null,
          // Viewers who have the Space open together share presence and messages.
          room: space.room,
          static: isStaticSpace(space),
          actions,
          consented: consent.consented,
          ...(consent.reason ? { reconsent_reason: consent.reason } : {}),
          // What the viewer approves when they approve this screen; sent back
          // with the approval.
          consent_hash: shownConsentHash(space, viewer.userId, autoSet(space, viewer.userId, rows)),
          appUrl: `/s/${space.name}/app/${mintSig(space.name, viewer.userId)}/`,
          // The owner sees the stored mode; anyone else only whether it is in
          // effect. A viewer sees whether it is paused (tools changed) or off,
          // never the owner's permission or account state.
          delegate_access: mine ? space.accessMode === "owner" : delegation.mode === "owner",
          delegation_suspended: mine
            ? delegationSuspended(space) || (delegation.mode === "off" && delegation.reason === "account_changed")
            : delegation.mode === "off" && (delegation.reason === "tools_changed" || delegation.reason === "account_changed" || delegation.reason === "actions_required"),
          // "Runs as <label>": only for an integration where the viewer (or, for
          // a delegated Space, the owner) has two or more accounts. The label is
          // display text; never a login, email or remote id.
          ...(runsAs.length > 0 ? { runsAs } : {}),
          // Owner only: the accounts a delegated Space is pinned to.
          ...(delegatedAs.length > 0 ? { delegatedAs } : {}),
          // Owner only: the stored mode is on but the owner lacks the permission.
          ...(mine && space.accessMode === "owner" && ownerCanDelegate === false
            ? { delegation_blocked: "no_permission" as const }
            : {}),
          // Set when a viewer cannot use the Space: delegation off or paused,
          // or (viewers only) "owner_not_connected" while delegation is in effect.
          delegation_off:
            delegation.mode === "off"
              ? { reason: delegation.reason, message: delegation.message }
              : ownerGate
                ? { reason: "owner_not_connected" as const, message: ownerGate }
                : null,
          // Owner only: the hash of the list shown, sent back to confirm it.
          ...(mine ? { tools_hash: spaceContractHash(space), can_delegate: ownerCanDelegate === true } : {}),
        };
      });

      // Owner-only sharing settings, so the portal can change who can open a
      // Space without going through an agent. Same rules as update_space:
      // add_users / remove_users never touch anyone else on the list, and a
      // 'users' Space cannot be left with nobody on it. A viewer who is not the
      // owner gets the same 404 as for a Space they cannot see, or 403 when they
      // can open it but do not own it.
      // Favorites: one person's mark, used to order their own gallery. Anyone who
      // can open the Space may mark it; the count is how many people have.
      for (const on of [true, false]) {
        scope.route<{ Params: { name: string } }>({
          method: on ? "PUT" : "DELETE",
          url: "/:name/favorite",
          handler: async (request, reply) => {
            const viewer = viewerOf(request);
            const space = await openable(request.params.name, viewer);
            if (!space) return notFound(reply);
            await setFavorite(space.name, viewer.userId, on);
            return { favorited: on, favorite_count: (await favoriteCounts(space.name)).get(space.name) ?? 0 };
          },
        });
      }

      // The shell reports that it mounted the Space. This, not a request for the
      // Space's files, is what counts as an open: the files route only checks a
      // signature, cannot tell an open from a reload, and does not look at access
      // or consent. Only a person who has approved the tool list is recorded.
      scope.post<{ Params: { name: string } }>("/:name/open", async (request, reply) => {
        const viewer = viewerOf(request);
        const space = await openable(request.params.name, viewer);
        if (!space) return notFound(reply);
        if (!(await checkConsent(space, viewer.userId, await policyRows(space, viewer.userId))).consented) return { recorded: false };
        await recordOpen(space.name, viewer.userId);
        return { recorded: true };
      });

      // Owner-only delete. Same 404/403 shape as the other owner routes. The
      // audit row is written after the delete and never undoes it.
      scope.delete<{ Params: { name: string } }>("/:name", async (request, reply) => {
        const viewer = viewerOf(request);
        const space = await openable(request.params.name, viewer);
        if (!space) return notFound(reply);
        if (space.ownerId !== viewer.userId) {
          return fail(reply, 403, { code: "FORBIDDEN", message: "Only the owner can delete this Space." });
        }
        await deleteSpace(space.name);
        kickRoom(space.name);
        await recordSpaceDelete(space, viewer.userId);
        return { deleted: true };
      });

      // Owner-only title and description, so the portal can edit them without
      // opening the Space. The tool list stays with the agent: changing it asks
      // every viewer to approve again, which this route must not do silently.
      scope.patch<{ Params: { name: string }; Body: { title?: unknown; description?: unknown } }>("/:name", async (request, reply) => {
        const viewer = viewerOf(request);
        const space = await openable(request.params.name, viewer);
        if (!space) return notFound(reply);
        if (space.ownerId !== viewer.userId) {
          return fail(reply, 403, { code: "FORBIDDEN", message: "Only the owner can edit this Space." });
        }
        const body = (request.body ?? {}) as { title?: unknown; description?: unknown };
        let title: string | undefined;
        if (body.title !== undefined) {
          if (typeof body.title !== "string" || body.title.trim() === "") {
            return fail(reply, 400, { code: "INVALID_TITLE", message: "A Space needs a title." });
          }
          if (body.title.trim().length > MAX_TITLE) {
            return fail(reply, 400, { code: "INVALID_TITLE", message: `Keep the title to ${MAX_TITLE} characters or fewer.` });
          }
          title = body.title.trim();
        }
        let description: string | null | undefined;
        if (body.description !== undefined) {
          if (body.description !== null && typeof body.description !== "string") {
            return fail(reply, 400, { code: "INVALID_DESCRIPTION", message: "description must be text." });
          }
          const text = typeof body.description === "string" ? body.description.trim() : "";
          if (text.length > MAX_DESCRIPTION) {
            return fail(reply, 400, { code: "INVALID_DESCRIPTION", message: `Keep the description to ${MAX_DESCRIPTION} characters or fewer.` });
          }
          description = text === "" ? null : text;
        }
        if (title === undefined && description === undefined) {
          return fail(reply, 400, { code: "INVALID_ARGS", message: "Send a title or a description." });
        }
        const updated = await updateSpaceMeta(space.name, viewer.userId, { title, description });
        if (updated === "conflict") {
          return fail(reply, 409, { code: "CONFLICT", message: "This Space changed meanwhile. Try again." });
        }
        if (!updated || updated === "tools_changed") {
          return fail(reply, 403, { code: "FORBIDDEN", message: "Only the owner can edit this Space." });
        }
        return { title: updated.space.title, description: updated.space.description, updatedAt: updated.space.updatedAt };
      });

      scope.patch<{
        Params: { name: string };
        Body: { visibility?: unknown; add_users?: unknown; remove_users?: unknown; delegate_access?: unknown; tools_hash?: unknown; canary_ack?: unknown };
      }>("/:name/sharing", async (request, reply) => {
        const viewer = viewerOf(request);
        const space = await openable(request.params.name, viewer);
        if (!space) return notFound(reply);
        if (space.ownerId !== viewer.userId) {
          return fail(reply, 403, { code: "FORBIDDEN", message: "Only the owner can change who can open this Space." });
        }
        const body = (request.body ?? {}) as {
          visibility?: unknown;
          add_users?: unknown;
          remove_users?: unknown;
          delegate_access?: unknown;
          tools_hash?: unknown;
          canary_ack?: unknown;
        };

        let visibility: Visibility = space.visibility;
        if (body.visibility !== undefined) {
          if (body.visibility !== "private" && body.visibility !== "org" && body.visibility !== "users") {
            return fail(reply, 400, { code: "INVALID_VISIBILITY", message: "visibility is private, org or users" });
          }
          visibility = body.visibility;
        }
        let add: string[] = [];
        let remove: string[] = [];
        if (body.add_users !== undefined) {
          const e = parseEmails(body.add_users);
          if (!e.ok) return fail(reply, 400, { code: e.error, message: e.message });
          add = e.emails;
        }
        if (body.remove_users !== undefined) {
          const e = parseEmails(body.remove_users);
          if (!e.ok) return fail(reply, 400, { code: e.error, message: e.message });
          remove = e.emails;
        }

        if (body.delegate_access !== undefined && typeof body.delegate_access !== "boolean") {
          return fail(reply, 400, { code: "INVALID_ARGS", message: "delegate_access must be true or false" });
        }
        if (body.tools_hash !== undefined && typeof body.tools_hash !== "string") {
          return fail(reply, 400, { code: "INVALID_ARGS", message: "tools_hash must be a string" });
        }
        // The owner's acknowledgement of actions the canary could not check.
        if (body.canary_ack !== undefined && (!Array.isArray(body.canary_ack) || !body.canary_ack.every((x) => typeof x === "string"))) {
          return fail(reply, 400, { code: "INVALID_ARGS", message: "canary_ack must be a list of action names." });
        }
        const canaryAck = (body.canary_ack as string[] | undefined) ?? [];
        const delegate = body.delegate_access as boolean | undefined;
        const reviewedHash = body.tools_hash as string | undefined;
        if (delegate === true && reviewedHash === undefined) {
          return fail(reply, 400, { code: "INVALID_ARGS", message: "tools_hash is required to turn on delegated access." });
        }

        // Validate the outcome before writing anything.
        if (delegate === true) {
          const check = await mayEnableDelegation(viewer.userId, visibility);
          if (!check.ok) return fail(reply, 403, { code: check.code, message: check.message });
          // A delegated Space lends exactly its actions (unless raw delegated
          // calls are kept on for a migration).
          if (!space.actions && !config.SPACES_DELEGATED_RAW_CALLS) {
            return fail(reply, 409, {
              code: "ACTIONS_REQUIRED",
              message: "This Space needs actions before it can run with shared access.",
            });
          }
        }
        if (visibility === "users") {
          const removed = new Set(remove);
          const projected = new Set([...(await getShares(space.name)), ...add].filter((x) => !removed.has(x)));
          if (projected.size === 0) {
            return fail(reply, 400, { code: "USERS_REQUIRED", message: "Add at least one person to share with specific people." });
          }
        }

        // Write when the audience or the mode changes, or on a confirm (true
        // while already on is the re-confirm after a tool change).
        let current: Space = space;
        const modeOff = delegate === false && space.accessMode === "owner";
        // Widening the audience while the stored mode is on but the owner lost
        // the permission: the mode would start running for more people, so
        // turn it off instead (the owner cannot confirm it again).
        const audienceRank = { private: 0, users: 1, org: 2 } as const;
        const widened = audienceRank[visibility] > audienceRank[space.visibility];
        const forcedOff =
          widened &&
          delegate === undefined &&
          space.accessMode === "owner" &&
          !(await can(viewer.userId, "spaces.delegate_access"));
        // true on a Space already on, unpaused, for the same list: nothing to
        // confirm (a double submit), so no confirm and no second ON row.
        // A pin that is no longer valid (its account was removed, replaced or
        // reconnected as someone else) is also something to confirm again.
        const pinBroken = config.MULTI_ACCOUNT_ENABLED && space.accessMode === "owner" && !(await pinsValid(space));
        const reconfirm =
          delegate === true &&
          (pinBroken || !(space.accessMode === "owner" && !delegationSuspended(space) && reviewedHash === spaceContractHash(space)));
        // Turning delegation on, or confirming it again, pins the owner's
        // current default (or only) account per integration, in the same write.
        // Two or more accounts with none chosen is refused: nothing is guessed.
        let pins: DelegatePins | undefined;
        if (reconfirm && config.MULTI_ACCOUNT_ENABLED) {
          const resolved = await resolveOwnerPins(viewer.userId, space.tools);
          if (!resolved.ok) {
            return fail(reply, 409, {
              code: "ACCOUNT_REQUIRED",
              message: `You have ${resolved.accounts} ${resolved.displayName} accounts and none is the default. Choose a default in Settings, then turn on delegated access.`,
              integration: resolved.integration,
            });
          }
          pins = resolved.pins;
        }
        // The canary: every query-scoped read action runs once as a viewer who
        // does not exist, on the owner's own access. Rows mean the query does not
        // restrict to the viewer. Runs after every other check and before the write.
        let canary: Pick<CanaryReport, "checked" | "unchecked"> | undefined;
        let acked: string[] = [];
        if (reconfirm) {
          const report = await runCanary(space, viewer.userId);
          if (report.failed.length > 0) {
            return fail(reply, 409, {
              code: "CANARY_FAILED",
              message: `These actions returned rows for a viewer who does not exist: ${report.failed.map((f) => f.action).join(", ")}. Their query does not restrict rows to the viewer.`,
              actions: report.failed,
            });
          }
          // An action that could not be checked is not a pass: the owner must
          // acknowledge each one by name. A failure is never overridable.
          const ackSet = new Set(canaryAck);
          if (report.unchecked.some((u) => !ackSet.has(u.action))) {
            return fail(reply, 409, {
              code: "CANARY_UNCHECKED",
              message: `These actions could not be checked: ${report.unchecked.map((u) => u.action).join(", ")}. Review them and confirm to enable anyway.`,
              actions: report.unchecked,
            });
          }
          canary = { checked: report.checked, unchecked: report.unchecked };
          acked = report.unchecked.map((u) => u.action);
        }
        if (visibility !== space.visibility || reconfirm || modeOff || forcedOff) {
          const updated = await updateSpaceMeta(space.name, viewer.userId, {
            visibility,
            ...(reconfirm
              ? { accessMode: "owner" as const, confirmDelegation: true, expectedToolsHash: reviewedHash, ...(pins ? { delegateAccounts: pins } : {}) }
              : delegate === false || forcedOff
                ? { accessMode: "viewer" as const }
                : {}),
          });
          if (updated === "conflict") {
            return fail(reply, 409, { code: "CONFLICT", message: "This Space changed meanwhile. Try again." });
          }
          if (updated === "tools_changed") {
            return fail(reply, 409, { code: "TOOLS_CHANGED", message: "The tool list changed. Review it again." });
          }
          if (!updated) return fail(reply, 403, { code: "FORBIDDEN", message: "Only the owner can change who can open this Space." });
          current = updated.space;
          if (reconfirm) {
            await recordDelegationChange(current, viewer.userId, "on", undefined, acked);
          } else if (updated.modeReset) {
            if (forcedOff) {
              await recordDelegationChange(current, viewer.userId, "off", "audience widened without permission");
            } else {
              await recordModeReset(current, viewer.userId, delegate === false);
            }
          }
        }
        let users = await getShares(space.name);
        if (add.length > 0 || remove.length > 0) {
          const changed = await changeShares(space.name, viewer.userId, { add, remove }, visibility === "users");
          if (changed === "forbidden") {
            return fail(reply, 403, { code: "FORBIDDEN", message: "Only the owner can change who can open this Space." });
          }
          if (changed === "empty") {
            return fail(reply, 409, { code: "USERS_REQUIRED", message: "The share list changed meanwhile and would be left empty." });
          }
          users = changed;
        }
        // Someone removed from the list must not keep listening to the room.
        kickRoom(space.name);
        return {
          visibility,
          users,
          delegate_access: current.accessMode === "owner",
          delegation_suspended: delegationSuspended(current),
          ...(current.accessMode === "owner" && !(await can(viewer.userId, "spaces.delegate_access"))
            ? { delegation_blocked: "no_permission" as const }
            : {}),
          // A double submit (nothing to confirm) runs no canary and answers the same shape.
          ...(delegate === true ? { canary: canary ?? { checked: [], unchecked: [] } } : {}),
        };
      });

      // The approval names what the viewer was shown (`consent_hash` from the
      // detail). If the Space changed since (tools, mode, owner), the screen
      // they approved is not this Space any more: refuse, and the portal
      // shows the new one.
      // Per-tool approval modes, set in the portal only (the scope accepts only
      // a portal session). Validated whole before anything is written. A
      // delegated viewer follows the owner's policy and cannot set their own:
      // that is decided by the stored mode, so it holds while delegation is paused.
      scope.put<{ Params: { name: string }; Body: { tools?: unknown } }>("/:name/tool-approvals", async (request, reply) => {
        const viewer = viewerOf(request);
        const space = await openable(request.params.name, viewer);
        if (!space) return notFound(reply);
        const invalid = (message: string) => fail(reply, 400, { code: "INVALID_APPROVAL", message });
        const body = request.body as { tools?: unknown } | null | undefined;
        const input = body && typeof body === "object" && !Array.isArray(body) ? body.tools : undefined;
        if (!input || typeof input !== "object" || Array.isArray(input)) return invalid("tools must be an object of tool to auto or ask.");
        const next: Record<string, ApprovalMode> = {};
        const defaults: Record<string, ApprovalMode> = {};
        for (const [name, mode] of Object.entries(input as Record<string, unknown>)) {
          if (mode !== "auto" && mode !== "ask") return invalid(`${name}: mode must be "auto" or "ask".`);
          if (!space.tools.includes(name)) return invalid(`This Space did not declare ${name}.`);
          const tool = registry.getTool(name);
          if (!tool || !registry.getIntegration(tool.integration) || isInternal(tool)) return invalid(`${name} is not available.`);
          const def = defaultMode(tool);
          if (def === null) return invalid(`${name} is a read tool and never asks.`);
          next[name] = mode;
          defaults[name] = def;
        }
        if (delegatedFor(space, viewer.userId)) {
          return fail(reply, 403, {
            code: "APPROVAL_SET_BY_OWNER",
            message: "The owner of this Space decides which tools ask first.",
          });
        }
        // A person who is consented now must not be asked again for their own
        // change: judge that on the rows before the write, and after it record
        // the Space version they read as the one they approved. A page upload
        // landing in between still differs and asks.
        const wasConsented = (await checkConsent(space, viewer.userId, await getApprovalRows(space.name, viewer.userId))).consented;
        const changes = await writeApprovals(space.name, viewer.userId, next, defaults);
        if (wasConsented) await refreshConsentVersion(space.name, viewer.userId, space.updatedAt);
        // The mode can change while the write runs (the owner turns sharing on
        // or off), so audit when either the read before or the read after says
        // owner: a change that landed under the owner policy is never skipped.
        if (space.ownerId === viewer.userId && changes.length > 0) {
          const after = space.accessMode === "owner" ? space : await getSpace(space.name);
          if (space.accessMode === "owner" || after?.accessMode === "owner") {
            await recordApprovalChange(space, viewer.userId, changes);
          }
        }
        const rows = await policyRows(space, viewer.userId);
        return { tools: await buildToolList(space, viewer.userId, viewer.userId, rows) };
      });

      scope.post<{ Params: { name: string }; Body: { consent_hash?: unknown } }>("/:name/consent", async (request, reply) => {
        const viewer = viewerOf(request);
        const space = await openable(request.params.name, viewer);
        if (!space) return notFound(reply);
        // A static Space has nothing to approve: succeed without a row, and
        // without checking the hash (the portal never sends one).
        if (isStaticSpace(space)) return { ok: true };
        const shown = (request.body as { consent_hash?: unknown } | undefined)?.consent_hash;
        // One policy read: the set the shown hash is checked against is the
        // set that is granted, so a change after this read is never recorded
        // as approved.
        const rows = await policyRows(space, viewer.userId);
        const auto = autoSet(space, viewer.userId, rows);
        if (typeof shown !== "string" || shown !== shownConsentHash(space, viewer.userId, auto)) {
          return fail(reply, 409, { code: "CONSENT_CHANGED", message: "This Space changed. Review it again." });
        }
        // A delegated Space runs with the owner's connections, so the viewer has
        // nothing to connect; the consent they give is for that mode (the hash
        // covers it). While delegation is in effect the owner must have
        // connected everything the Space uses, or nobody else may approve it.
        // Ordinary Spaces (and the owner's own view) need the viewer's
        // connections instead.
        const delegatedForViewer = delegatedFor(space, viewer.userId);
        if (delegatedForViewer) {
          const delegation = await delegationFor(space);
          const held = delegation.mode === "owner" ? await ownerNotConnectedMessage(space, delegation.runAs) : null;
          if (held) return fail(reply, 409, { code: "OWNER_NOT_CONNECTED", message: held });
        }
        const unconnected = delegatedForViewer ? [] : await unconnectedIntegrations(space, viewer.userId);
        if (unconnected.length > 0) {
          return fail(reply, 409, {
            code: "INTEGRATION_NOT_CONNECTED",
            message: `Connect ${unconnected.join(", ")} before approving this Space.`,
          });
        }
        await grantConsent(space, viewer.userId, delegatedForViewer ? auto : null);
        return { ok: true };
      });

      scope.delete<{ Params: { name: string } }>("/:name/consent", async (request, reply) => {
        const viewer = viewerOf(request);
        const space = await openable(request.params.name, viewer);
        if (!space) return notFound(reply);
        await revokeConsent(space.name, viewer.userId);
        kickRoom(space.name);
        return { ok: true };
      });

      scope.post<{ Params: { name: string } }>("/:name/call", async (request, reply) => {
        const viewer = viewerOf(request);
        const body = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;

        // 1. Access.
        const space = await openable(request.params.name, viewer);
        if (!space) return notFound(reply);

        // 1a. A Space with actions is reached through them only, by everyone
        // (the owner included): a raw call would lend any input to the tool.
        if (space.actions) {
          return fail(reply, 403, {
            code: "ACTIONS_ONLY",
            message: "This Space uses actions. Call workbench.action(name, params) instead of workbench.call.",
          });
        }

        // 1b. A page never picks the account: whose account a call runs as is
        // decided by the person (their default) or the owner's pin, never by
        // page code. A top-level `account` is refused; `args.account` is the
        // tool's own argument and passes through untouched.
        if (config.MULTI_ACCOUNT_ENABLED && Object.prototype.hasOwnProperty.call(body, "account")) {
          return fail(reply, 400, { code: "ACCOUNT_NOT_ALLOWED", message: "A Space cannot choose which account a call runs as." });
        }

        // 2. Consent to the current tool list (and, when delegated, the
        // owner's auto set). The policy is read once; step 7 reuses it.
        const rows = await policyRows(space, viewer.userId);
        if (!(await checkConsent(space, viewer.userId, rows)).consented) {
          return fail(reply, 403, { code: "CONSENT_REQUIRED", message: "Approve this Space's tools first." });
        }

        // 3. Declared.
        const requested = typeof body.tool === "string" ? body.tool : undefined;
        const toolName = resolveDeclaredTool(space.tools, body.tool, body.integration);
        if (!toolName) {
          return fail(reply, 403, {
            code: "TOOL_NOT_DECLARED",
            message: `This Space did not declare ${requested ? `"${requested}"` : "that tool"}.`,
            ...(requested ? { tool: requested } : {}),
          });
        }

        // 4. Exists (plugin removed or integration disabled since deploy).
        const tool = registry.getTool(toolName);
        if (!tool || isInternal(tool)) {
          return fail(reply, 404, { code: "TOOL_UNAVAILABLE", message: `${toolName} is not available.`, tool: toolName });
        }

        // 5. The viewer's rate limit, before anything that can be refused and
        // audited: a page looping on a refusal (a paused delegated Space)
        // is held to the same 60 a minute, so it cannot flood the owner's
        // audit log. Rate limiting itself is never audited; it is what bounds
        // the log.
        const limited = viewerRateRefusal(reply, viewer.userId, space, tool.integration, toolName);
        if (limited) return limited;

        // 6. Delegation (see delegationOf and makeRefuser).
        const { delegation, actor } = await delegationOf(space, viewer.userId);
        const refuse = makeRefuser(reply, space, tool.integration, toolName, actor);
        const refused = await delegationRefusal(space, delegation, actor, tool, toolName, refuse);
        if (refused) return refused.reply;

        // 7. A tool whose mode is "ask" needs the shell's own confirmation.
        if (approvalFor(space, viewer.userId, toolName, rows) === "ask" && body.confirmed !== true) {
          const runsAs = await runsAsFor(space, viewer.userId, tool.integration);
          return refuse(428, {
            code: "CONFIRMATION_REQUIRED",
            message: `${toolName} needs your confirmation.`,
            integration: tool.integration,
            tool: toolName,
            ...(runsAs.length > 0 ? { runsAs } : {}),
          });
        }

        // 8. Arguments: an object, with no vault reference anywhere. Vault
        // references are never resolved for a Space (step 10 passes an empty
        // pre-substituted map, and a delegated call never reads a vault);
        // refusing them outright makes that loud.
        const args = body.args === undefined ? {} : body.args;
        if (!args || typeof args !== "object" || Array.isArray(args)) {
          return refuse(400, { code: "INVALID_ARGS", message: "args must be an object.", integration: tool.integration, tool: toolName });
        }
        if (containsVaultRef(args)) {
          return refuse(400, {
            code: "INVALID_ARGS",
            message: "Vault references are not allowed in a Space.",
            integration: tool.integration,
            tool: toolName,
          });
        }

        // 9. When delegated, the owner's bucket per Space too. Like the
        // viewer's, not audited.
        const ownerLimited = ownerRateRefusal(reply, space, actor, tool.integration, toolName);
        if (ownerLimited) return ownerLimited;

        // 10. Run as the viewer, or as the owner with the viewer as actor,
        // attributed to the Space in the audit log.
        const audit = currentAuditContext();
        if (audit) audit.client_name = `space:${space.name}`;
        let viewerAccount: string | undefined;
        if (!actor) {
          const v = await viewerAccountOrRefusal(reply, viewer.userId, tool.integration, toolName);
          if ("reply" in v) return v.reply;
          viewerAccount = v.account;
        }
        const pin = actor ? pinnedConnection(space, tool.integration) : undefined;
        const outcome = actor
          ? pin !== undefined
            ? await executeDelegated(space.ownerId, actor, toolName, args as Record<string, unknown>, { connectionId: pin })
            : await executeDelegated(space.ownerId, actor, toolName, args as Record<string, unknown>)
          : viewerAccount !== undefined
            ? await executeSingle(viewer.userId, toolName, args as Record<string, unknown>, new Map(), { account: viewerAccount })
            : await executeSingle(viewer.userId, toolName, args as Record<string, unknown>, new Map());
        if ("result" in outcome) return { result: outcome.result };
        if (outcome.error === "NOT_CONNECTED") {
          return fail(reply, 409, await notConnectedBody(space, actor, tool, toolName, outcome));
        }
        if (outcome.error.startsWith("Invalid arguments for ")) {
          return fail(reply, 400, { code: "INVALID_ARGS", message: outcome.error, integration: tool.integration, tool: toolName });
        }
        return fail(reply, 502, {
          code: "UPSTREAM_ERROR",
          message: outcome.message ?? outcome.error,
          integration: tool.integration,
          tool: toolName,
        });
      });

      // A named action: the page sets only the parameters the action declares,
      // the server fixes every other argument and shapes the result. Spec:
      // docs/internal/superpowers/specs/2026-12-05-space-actions-design.md section 3.
      scope.post<{ Params: { name: string } }>("/:name/action", async (request, reply) => {
        const viewer = viewerOf(request);
        const body = (request.body && typeof request.body === "object" && !Array.isArray(request.body) ? request.body : {}) as Record<string, unknown>;

        // 1. Access.
        const space = await openable(request.params.name, viewer);
        if (!space) return notFound(reply);
        if (config.MULTI_ACCOUNT_ENABLED && Object.prototype.hasOwnProperty.call(body, "account")) {
          return fail(reply, 400, { code: "ACCOUNT_NOT_ALLOWED", message: "A Space cannot choose which account a call runs as." });
        }

        // 2. Consent to the current contract (tools, actions, mode, owner).
        const rows = await policyRows(space, viewer.userId);
        if (!(await checkConsent(space, viewer.userId, rows)).consented) {
          return fail(reply, 403, { code: "CONSENT_REQUIRED", message: "Approve this Space's tools first." });
        }

        if (typeof body.action !== "string") {
          return fail(reply, 400, { code: "INVALID_ARGS", message: "action must be the name of an action." });
        }
        if (body.confirmed !== undefined && typeof body.confirmed !== "boolean") {
          return fail(reply, 400, { code: "INVALID_ARGS", message: "confirmed must be true or false." });
        }
        const actionName = body.action;

        // 3a. The viewer's rate limit, before the action is looked up: an
        // unknown name costs a token like any other call.
        const bucket = takeToken(viewer.userId, space.name);
        if (!bucket.ok) {
          return fail(reply, 429, { code: "RATE_LIMITED", message: "Too many calls. Try again shortly.", retryAfterMs: bucket.retryAfterMs, action: actionName });
        }

        // 3. The action exists (the same answer for an unknown name and for a
        // Space without actions), and so does its tool.
        const def: ActionDef | undefined =
          space.actions && Object.prototype.hasOwnProperty.call(space.actions, actionName) ? space.actions[actionName] : undefined;
        if (!def) {
          return fail(reply, 403, { code: "ACTION_DENIED", message: "This action is not available.", action: actionName });
        }
        const toolName = def.steps[0].tool;
        const tool = registry.getTool(toolName);
        if (!tool || !registry.getIntegration(tool.integration) || isInternal(tool)) {
          return fail(reply, 404, { code: "TOOL_UNAVAILABLE", message: `${toolName} is not available.`, tool: toolName, action: actionName });
        }
        const ctxExtra = { action: actionName };

        // 5. Delegation (non-owner viewers only).
        const { delegation, actor } = await delegationOf(space, viewer.userId);
        const refuse = makeRefuser(reply, space, tool.integration, toolName, actor, actionName);
        const refused = await delegationRefusal(space, delegation, actor, tool, toolName, refuse, ctxExtra);
        if (refused) return refused.reply;

        // Attribute everything from here on to the Space and the action.
        const audit = currentAuditContext();
        if (audit) {
          audit.client_name = `space:${space.name}`;
          audit.space_action = actionName;
        }

        // 6. The viewer's identity. Provider-sourced groups and attributes can
        // be stale; only an action that reads them cares.
        const identity = await buildViewerIdentity(viewer.userId);
        // One body for every ACTION_DENIED (unknown action, `when`, no identity): no integration or tool.
        const denied = { code: "ACTION_DENIED", message: "This action is not available.", ...ctxExtra };
        if (!identity) return refuse(403, denied);
        if (referencesIdentityAttributes(def) && identityStale(identity)) {
          return refuse(401, {
            code: "REAUTH_REQUIRED",
            message: "Sign in again to refresh your access.",
            integration: tool.integration,
            tool: toolName,
            ...ctxExtra,
          });
        }

        // 7 and 8. `when`, params and arguments are checked before anything is
        // asked of the viewer: a viewer who fails `when` never sees a prompt.
        const pre = precheckAction(def, { viewer: identity, params: body.params === undefined ? {} : body.params, tool });
        if (!pre.ok) {
          if (pre.code === "ACTION_DENIED") return refuse(pre.status, denied);
          return refuse(pre.status, {
            code: pre.code,
            message: pre.message,
            ...(pre.param !== undefined ? { param: pre.param } : {}),
            integration: tool.integration,
            tool: toolName,
            ...ctxExtra,
          });
        }

        // 9. Confirmation: the tool's approval mode, and a destructive tool
        // always asks, whatever the stored mode.
        if ((approvalFor(space, viewer.userId, toolName, rows) === "ask" || effectOf(tool) === "destructive") && body.confirmed !== true) {
          const runsAs = await runsAsFor(space, viewer.userId, tool.integration);
          return refuse(428, {
            code: "CONFIRMATION_REQUIRED",
            message: `${actionName} needs your confirmation.`,
            integration: tool.integration,
            tool: toolName,
            ...ctxExtra,
            ...(runsAs.length > 0 ? { runsAs } : {}),
          });
        }

        // 10. The owner's bucket, when delegated.
        const ownerLimited = ownerRateRefusal(reply, space, actor, tool.integration, toolName, ctxExtra);
        if (ownerLimited) return ownerLimited;

        // 11. Execute with strict HTTP (an upstream error never reads as an
        // empty result). The audit row records the action's params, not the
        // resolved arguments.
        let viewerAccount: string | undefined;
        if (!actor) {
          const v = await viewerAccountOrRefusal(reply, viewer.userId, tool.integration, toolName, ctxExtra);
          if ("reply" in v) return v.reply;
          viewerAccount = v.account;
        }
        const pin = actor ? pinnedConnection(space, tool.integration) : undefined;
        const auditArgs = pre.paramValues;
        let notConnected: ErrorBody | undefined;
        const execute: Executor = async (name, args) => {
          const out = actor
            ? await executeDelegated(space.ownerId, actor, name, args, {
                ...(pin !== undefined ? { connectionId: pin } : {}),
                strictHttp: true,
                auditArgs,
              })
            : await executeSingle(viewer.userId, name, args, new Map(), {
                ...(viewerAccount !== undefined ? { account: viewerAccount } : {}),
                strictHttp: true,
                auditArgs,
              });
          if ("error" in out && out.error === "NOT_CONNECTED") {
            notConnected = await notConnectedBody(space, actor, tool, toolName, out, ctxExtra);
          }
          return out;
        };
        const outcome = await runAction(def, { viewer: identity, params: body.params === undefined ? {} : body.params, tool, execute });
        if (outcome.ok) return outcome.body;
        if (outcome.code === "NOT_CONNECTED" && notConnected) return fail(reply, 409, notConnected);
        return fail(reply, outcome.status, {
          code: outcome.code,
          message: outcome.message,
          ...(outcome.param !== undefined ? { param: outcome.param } : {}),
          integration: tool.integration,
          tool: toolName,
          ...ctxExtra,
        });
      });

      // Owner-only preview: run a read action with the owner's own access and
      // the identity of an existing user, and show what the viewer would get
      // plus what the filter compared. Never returned by the public route.
      scope.post<{ Params: { name: string } }>("/:name/actions/preview", async (request, reply) => {
        const viewer = viewerOf(request);
        const body = (request.body && typeof request.body === "object" && !Array.isArray(request.body) ? request.body : {}) as Record<string, unknown>;
        const space = await openable(request.params.name, viewer);
        if (!space) return notFound(reply);
        if (space.ownerId !== viewer.userId) {
          return fail(reply, 403, { code: "FORBIDDEN", message: "Only the owner can preview actions." });
        }
        if (typeof body.action !== "string" || typeof body.as !== "string" || (body.params !== undefined && (body.params === null || typeof body.params !== "object" || Array.isArray(body.params)))) {
          return fail(reply, 400, { code: "INVALID_ARGS", message: "action and as must be strings, params an object." });
        }
        const actionName = body.action;
        const email = normaliseEmail(body.as);
        const target = email ? await db.get<{ id: string; email: string | null }>("SELECT id, email FROM users WHERE lower(trim(email)) = ?", [email]) : undefined;
        // The same answer for an unknown email and for someone who cannot open the Space.
        const noOne = () => fail(reply, 404, { code: "USER_NOT_FOUND", message: "No one with that email can open this Space." });
        if (!target || !(await canView(space, { userId: target.id, email: target.email }))) return noOne();
        const def: ActionDef | undefined =
          space.actions && Object.prototype.hasOwnProperty.call(space.actions, actionName) ? space.actions[actionName] : undefined;
        if (!def) return fail(reply, 404, { code: "ACTION_NOT_FOUND", message: "This Space has no action with that name.", action: actionName });
        const toolName = def.steps[0].tool;
        const tool = registry.getTool(toolName);
        if (!tool || !registry.getIntegration(tool.integration) || isInternal(tool)) {
          return fail(reply, 404, { code: "TOOL_UNAVAILABLE", message: `${toolName} is not available.`, tool: toolName, action: actionName });
        }
        if (effectOf(tool) !== "read") {
          return fail(reply, 400, { code: "PREVIEW_READ_ONLY", message: "Preview runs read actions only.", action: actionName });
        }
        const limited = viewerRateRefusal(reply, viewer.userId, space, tool.integration, toolName, { action: actionName });
        if (limited) return limited;
        const identity = await buildViewerIdentity(target.id);
        if (!identity) return noOne();

        const ownerAccount = await viewerAccountOrRefusal(reply, viewer.userId, tool.integration, toolName, { action: actionName });
        if ("reply" in ownerAccount) return ownerAccount.reply;
        const params = body.params === undefined ? {} : body.params;
        const paramsForAudit = params as Record<string, unknown>;
        const execute: Executor = (name, args) =>
          runWithAuditContext(
            { ...(currentAuditContext() ?? {}), client_name: `space:${space.name}`, space_action: `${actionName} (preview)` },
            () =>
              executeSingle(viewer.userId, name, args, new Map(), {
                ...(ownerAccount.account !== undefined ? { account: ownerAccount.account } : {}),
                strictHttp: true,
                auditArgs: paramsForAudit,
              })
          );
        const outcome = await runAction(def, { viewer: identity, params, tool, execute, explain: def.scope === "result" });
        try {
          await auditLogger.log({
            user_id: viewer.userId,
            integration: "spaces",
            tool: `space.action.preview \u2192 ${space.name}/${actionName} as ${identity.email ?? target.id}`,
            action: "SPACE_ACTION_PREVIEW",
            success: outcome.ok,
            ...(outcome.ok ? {} : { error: outcome.code }),
          });
        } catch (e) {
          console.error(`[spaces] audit of preview failed: space=${space.name}: ` + (e instanceof Error ? e.message : String(e)));
        }
        return {
          outcome: outcome.ok
            ? { ok: true, body: outcome.body }
            : { ok: false, code: outcome.code, message: outcome.message, ...(outcome.param !== undefined ? { param: outcome.param } : {}) },
          ...(outcome.ok && outcome.stats ? { stats: outcome.stats } : {}),
          ...(outcome.ok && outcome.compared ? { compared: outcome.compared } : {}),
          viewer: previewViewer(def, identity),
        };
      });

      // ---- rooms: live presence and messages between viewers ----
      registerRoomRoutes(scope, {
        viewerOf,
        openable,
        consented: async (space, userId) => (await checkConsent(space, userId, await policyRows(space, userId))).consented,
        ...(opts.roomHub ? { hub: () => opts.roomHub as RoomHub } : {}),
      });

      // ---- per-viewer KV: access and consent required ----

      const kvGate = async (request: FastifyRequest<{ Params: { name: string } }> | FastifyRequest<{ Params: { name: string; "*": string } }>, reply: FastifyReply) => {
        const viewer = viewerOf(request);
        const space = await openable(request.params.name, viewer);
        if (!space) {
          notFound(reply);
          return null;
        }
        if (!(await checkConsent(space, viewer.userId, await policyRows(space, viewer.userId))).consented) {
          fail(reply, 403, { code: "CONSENT_REQUIRED", message: "Approve this Space's tools first." });
          return null;
        }
        // Same bucket as /call: a Space cannot hammer the database through
        // the store any more than through its tools.
        const rate = takeToken(viewer.userId, space.name);
        if (!rate.ok) {
          fail(reply, 429, { code: "RATE_LIMITED", message: "Too many calls. Try again shortly.", retryAfterMs: rate.retryAfterMs });
          return null;
        }
        return { space, viewer };
      };

      // The key is the wildcard tail, not a :param: find-my-way caps params at
      // 100 characters (414 beyond), and keys may be up to 128.
      type KvParams = { name: string; "*": string };
      const keyOf = (request: FastifyRequest<{ Params: KvParams }>) => request.params["*"] ?? "";

      const badKey = (reply: FastifyReply) =>
        fail(reply, 400, { code: "INVALID_ARGS", message: "key must be 1 to 128 characters." });

      scope.get<{ Params: { name: string } }>("/:name/kv", async (request, reply) => {
        const g = await kvGate(request, reply);
        if (!g) return reply;
        return { keys: await kvKeys(g.space.name, g.viewer.userId) };
      });

      scope.get<{ Params: KvParams }>("/:name/kv/*", async (request, reply) => {
        const g = await kvGate(request, reply);
        if (!g) return reply;
        if (!isValidKvKey(keyOf(request))) return badKey(reply);
        const raw = await kvGet(g.space.name, g.viewer.userId, keyOf(request));
        // KEY_NOT_FOUND, not NOT_FOUND: the shell maps a missing key to
        // undefined, and must not confuse it with a Space that is gone.
        if (raw === null) return fail(reply, 404, { code: "KEY_NOT_FOUND", message: "No value for that key." });
        return { value: JSON.parse(raw) };
      });

      scope.put<{ Params: KvParams }>("/:name/kv/*", async (request, reply) => {
        const g = await kvGate(request, reply);
        if (!g) return reply;
        if (!isValidKvKey(keyOf(request))) return badKey(reply);
        const body = request.body as Record<string, unknown> | undefined;
        if (!body || typeof body !== "object" || !("value" in body) || body.value === undefined) {
          return fail(reply, 400, { code: "INVALID_ARGS", message: 'Body must be { "value": <any JSON> }.' });
        }
        const res = await kvPut(g.space.name, g.viewer.userId, keyOf(request), JSON.stringify(body.value));
        if (res === "TOO_LARGE") {
          return fail(reply, 413, {
            code: "TOO_LARGE",
            message: "Values are limited to 64 KiB each and 256 KiB per Space.",
          });
        }
        return { ok: true };
      });

      scope.delete<{ Params: KvParams }>("/:name/kv/*", async (request, reply) => {
        const g = await kvGate(request, reply);
        if (!g) return reply;
        if (!isValidKvKey(keyOf(request))) return badKey(reply);
        await kvDelete(g.space.name, g.viewer.userId, keyOf(request));
        return { ok: true };
      });
    },
    { prefix: "/api/spaces" }
  );
}
