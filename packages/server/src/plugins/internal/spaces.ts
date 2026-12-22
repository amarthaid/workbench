// Spaces (live apps over the viewer's own integrations) as an internal
// registry plugin. Lives in server source for the same reason as jots: the
// handlers reach into the spaces store and filesystem, which must stay out of
// the plugin ToolContext.
import { z } from "zod";
import { Plugin, PluginTool } from "../registry";
import { registry } from "../registry";
import { isInternalIntegration } from "../internal-names";
import { config } from "../../config";
import { safeRelPath } from "../../jots/paths";
import { isAdminEmail } from "../../auth/admin";
import { getUserById } from "../../auth/users";
import { mint } from "../../spaces/pending";
import { validateSpaceActions } from "../../spaces/actions/wiring";
import type { Actions } from "../../spaces/actions/types";
import { delegationFor, recordModeReset } from "../../spaces/delegation";
import { kickRoom } from "../../spaces/rooms/kick";
import {
  changeShares,
  delegationSuspended,
  deleteSpace,
  getShares,
  getSpace,
  hasFiles,
  isValidSpaceName,
  listAllSpaces,
  listOwnedSpaces,
  listSpaceFiles,
  parseEmails,
  normalizeTools,
  setShares,
  spaceContractHash,
  type Space,
  updateSpaceMeta,
  upsertSpace,
  type Visibility,
} from "../../spaces/store";

export const SPACES_INTEGRATION_NAME = "spaces";

function spaceUrl(name: string): string {
  return `${config.PORTAL_URL}/s/${name}`;
}

function uploadUrl(token: string): string {
  return `${config.SERVER_PUBLIC_URL}/s/upload/${token}`;
}

async function isAdmin(userId: string): Promise<boolean> {
  const user = await getUserById(userId);
  return isAdminEmail(user?.email);
}

type ToolCheck = { ok: true; tools: string[] } | { ok: false; error: string; tool?: string; message: string };

// Each declared tool must be a registry tool of an external plugin: never an
// internal one (decided by the tool's integration, not its name) and never a
// custom app (custom-app tools are not in the registry at all).
function checkTools(tools: unknown): ToolCheck {
  if (!Array.isArray(tools) || tools.some((t) => typeof t !== "string" || t === "")) {
    return { ok: false, error: "INVALID_TOOLS", message: "tools must be an array of tool names" };
  }
  for (const name of tools as string[]) {
    const tool = registry.getTool(name);
    if (!tool) {
      return {
        ok: false,
        error: "TOOL_NOT_ALLOWED",
        tool: name,
        message: `${name} is not a tool in the registry. Use the fully-qualified name from search_tools (custom-app tools are not supported).`,
      };
    }
    if (isInternalIntegration(tool.integration)) {
      return {
        ok: false,
        error: "TOOL_NOT_ALLOWED",
        tool: name,
        message: `${name} belongs to the internal ${tool.integration} plugin, which a Space cannot use.`,
      };
    }
  }
  return { ok: true, tools: normalizeTools(tools as string[]) };
}

// Same validation the portal sharing endpoint uses.
const checkEmails = parseEmails;

// delegate_access is the stored setting; delegation_active is whether calls
// run with the owner's access right now (off when paused, revoked, ...).
async function delegationFields(s: Space): Promise<{ delegate_access: boolean; delegation_active: boolean }> {
  return { delegate_access: s.accessMode === "owner", delegation_active: (await delegationFor(s)).mode === "owner" };
}

// An agent can read and turn off delegated access, never turn it on: that is
// the owner's choice in the portal, where the full tool list is shown.
const PORTAL_ONLY = {
  error: "DELEGATION_PORTAL_ONLY",
  message: "Delegated access can only be turned on by you in the portal (Space > Sharing).",
};
// Widening who can open a delegated Space lends the owner's access to more
// people, so like turning it on it needs the owner in the portal. Narrowing,
// private, or turning it off in the same call stay open to an agent.
const WIDEN_PORTAL_ONLY = {
  error: "DELEGATION_PORTAL_ONLY",
  message:
    "This Space runs with your delegated access. Widen who can open it in the portal (Space > Sharing), or turn delegated access off first.",
};

/**
 * Would this change widen the audience of a Space that runs with the owner's
 * access? To everyone signed in from a narrower audience, or, on a Space
 * shared with specific people, any email added to the list (including a
 * replace that brings in someone new).
 */
async function widensDelegated(
  existing: Space | null,
  next: { visibility: Visibility; added: string[]; turningOff: boolean }
): Promise<boolean> {
  if (!existing || existing.accessMode !== "owner" || next.turningOff || next.visibility === "private") return false;
  if (next.visibility === "org" && existing.visibility !== "org") return true;
  // Everyone signed in can already open an org Space, so a list given with
  // it (or with org -> users) reaches nobody new.
  if (existing.visibility === "org" || next.added.length === 0) return false;
  const current = new Set(await getShares(existing.name));
  return next.added.some((e) => !current.has(e));
}

const SUSPENDED_NOTE = "Delegated access is paused until you confirm the new tool list in the portal.";

const HOW_TO_BUILD =
  "HOW TO BUILD A SPACE: a Space is a static site (root index.html) that runs in a sandboxed iframe inside the workbench portal, for whoever opens it. Its tool calls use the viewer's connections, or the owner's when the owner turned on delegated access in the portal. " +
  "Load the SDK with <script src=\"/s/_sdk/workbench.js\"></script> (absolute path, exactly this), then call tools with `await workbench.call(integration, tool, args)`, e.g. `await workbench.call(\"github\", \"github_list_prs\", { owner: \"acme\", repo: \"demo-repo\" })` (the bare suffix `list_prs` also works). A Space with `actions` (below) uses `workbench.action` instead and refuses workbench.call. " +
  "Also available: `workbench.me()` -> { email }, and a small per-viewer store: `workbench.store.get(key)`, `.set(key, value)`, `.delete(key)`, `.keys()` (values are JSON, 64 KiB each, 256 KiB per viewer). " +
  "ACTIONS: a Space meant to be delegated (the owner lends their access to the people it is shared with) MUST use actions, because raw calls would lend every declared tool with any input. Use actions for any Space that writes data or shows only a viewer's own rows. Declare them in `actions` (an object, action name -> definition) and the page calls `await workbench.action(name, params)`, which resolves to { rows: [...] } or { result: {...} } or { ok: true }; `await workbench.actions()` resolves to [{ name, description, params, effect }] so the page can build its UI. The page sets only the params you declare; the server fixes every other argument and shapes the result. `tools` is derived from the actions: omit it (a different list is refused with TOOLS_DERIVED). Definitions are JSON only, never code. " +
  "ACTION FORMAT: { description (<=200 chars), params?: { <name>: { type, optional? } }, when?: <condition>, steps: [ { tool: <fully-qualified registry tool>, args: {...} } ] (exactly one step), scope, result? }. Names match [a-z][a-z0-9_]{0,39}; at most 32 actions, 16 params each, 64 KiB in all. " +
  "PARAM TYPES: string (maxLength required, <=2000; only as a whole argument), integer and number (min, max), boolean, enum (values: 1 to 50 strings), uuid, date (YYYY-MM-DD), datetime (RFC 3339), id ([A-Za-z0-9_-]{1,64}), email. An optional param may appear only in an `optional` condition leaf. " +
  "ARGUMENT VALUES in args (any depth): a literal you pin; { \"$viewer\": \"id\" | \"email\" | \"domain\" | \"groups\" | \"attrs.<declared key>\" }; { \"$param\": \"name\" }; { \"$gen\": \"uuid\" | \"now\" }; or, for a string holding a query language, { \"$template\": \"assignee = {{who}} AND project = OPS\", \"slots\": { \"who\": { \"from\": { \"$viewer\": \"attrs.jira_account_id\" }, \"quote\": \"double\" } } } (quote: single, double or none; a slot value must match [A-Za-z0-9_.@+:-]{1,128}; a quote none slot may not follow a '-' or another {{marker}} nor be followed by one). A reference fills a whole value. A literal object with a $ key, `{{vault:`, and a top-level `account` are refused. Every key must exist in the tool's input schema and the arguments must parse against it; schema defaults are pinned into the stored arguments. Add \"escape\": \"formula\" | \"slack\" to a reference to neutralise free text (Sheets and Slack write tools do it by default). " +
  "CONDITIONS (when, where, fail_if): { all: [...] } | { any: [...] } | { not: cond } | { left, op, right, optional?: true } with op eq, ne, in, contains, intersects or exists (exists takes no right). Operands: $viewer, $param, $field (where only: a column of the row), $result (fail_if only: a path in the raw tool result), or a literal (a string, number, boolean or list of strings). A missing or null operand makes the leaf false, also under ne; in fail_if it counts as a match instead (the call fails with UPSTREAM_ERROR), except exists, which stays true or false. Literals compared with groups start with idp: or wb:. `when` decides who may call; when it is false the answer is ACTION_DENIED, the same as an unknown action. " +
  "RESULT: omit it and the action returns { ok: true } only. Rows: { rows: \"<dot path to the array, empty for the root>\", header: [\"col\", { name, type }] (matrix rows, first row must match exactly) OR fields: { out: \"path\" | { path, type } } (objects), where?: cond, select: [columns returned, required], limit_arg?: \"<top-level arg holding a literal positive integer>\", fail_if?: [conditions over $result], max_rows?: <=1000 }. One object: { pick: { out: \"path\" }, fail_if? }. Column types: string, number, boolean, email. Add fail_if when a tool reports errors inside a 200 body, and limit_arg when it truncates. " +
  "SCOPE (required on an action that returns data from a read tool): \"result\" when `where` ties each row to the viewer (a leaf comparing a $field with a $viewer value using eq, in, contains or intersects, not optional); \"query\" when the viewer value goes into the tool's own query through an argument or template slot (the owner's enable step checks it with a canary); \"all_viewers\" when everyone who passes `when` may see the same data (the owner is warned). " +
  "EXAMPLE: actions: { my_orders: { description: \"Orders in your name\", params: { status: { type: \"enum\", values: [\"open\", \"closed\"], optional: true } }, steps: [ { tool: \"google_sheets_read\", args: { spreadsheetId: \"1AbC\", range: \"Orders!A:F\" } } ], scope: \"result\", result: { rows: \"values\", header: [\"order_id\", { name: \"owner_email\", type: \"email\" }, \"status\", \"total\"], where: { all: [ { left: { $field: \"owner_email\" }, op: \"eq\", right: { $viewer: \"email\" } }, { left: { $field: \"status\" }, op: \"eq\", right: { $param: \"status\" }, optional: true } ] }, select: [\"order_id\", \"status\", \"total\"] } } }. " +
  "Deploy errors: INVALID_ACTIONS (`errors` is a list of { path, message } with JSON paths), TOOLS_DERIVED. Changing the actions of a delegated Space pauses delegated access until the owner confirms it in the portal; delegating needs actions (ACTIONS_REQUIRED). " +
  "SCREENS AND SHAREABLE LINKS: build one page with several screens, never several HTML files (navigating to another file stops the Space). The screen lives after # in the portal address (/s/<name>#/route), so the address bar can be copied and shared and Back/Forward work. Easiest: use hash links (href=\"#/reports/42\") or a hash router and call `workbench.route.syncHash()` once after loading the SDK; it mirrors the page's location.hash into the portal address and back, and opens a shared link on the right screen. Or drive it yourself: `workbench.route.current` (the route the Space was opened with), `workbench.route.push(route)` / `.replace(route)`, `workbench.route.title(text)` for the tab title, `workbench.route.onChange(cb)` for Back/Forward. A route is text up to 1000 characters starting with /. " +
  "LINKS: `await workbench.openLink(url, { newTab })` opens a workbench path (\"/s/other-space#/x\", same tab by default) or an https link to a host the admin allowed for links (new tab); anything else fails with LINK_NOT_ALLOWED. Call it from a click handler; a plain <a target=_blank> cannot open from a Space. " +
  "VIDEO: ship an explainer inside the Space as a file (<video src=\"./explainer.mp4\" controls>, H.264 MP4, add a .vtt for captions; served with Range so seeking works), or play a hosted video with `await workbench.video.open(url)` (YouTube, Vimeo, Google Drive file, Loom links, or another https host the admin allowed for video); the portal plays it in its own player after the viewer presses Play, EMBED_NOT_ALLOWED when the host is not allowed. Never put an <iframe> to YouTube or similar in the page: it cannot play inside the sandbox. " +
  "Failures reject with a WorkbenchError carrying `code` (NOT_CONNECTED, DENIED, TOOL_NOT_DECLARED, TOOL_UNAVAILABLE, INVALID_ARGS, UPSTREAM_ERROR, RATE_LIMITED, CONSENT_REQUIRED, TOO_LARGE, TIMEOUT, UNAUTHENTICATED, DELEGATION_OFF, TOOL_NOT_DELEGABLE, LINK_NOT_ALLOWED, EMBED_NOT_ALLOWED; for actions also ACTIONS_ONLY, ACTION_DENIED, INVALID_PARAMS (with `param`), REAUTH_REQUIRED, RESULT_SHAPE, RESULT_TRUNCATED, RESULT_TOO_LARGE), `message`, `integration`, `tool`, and `param` and `action` when the error names one; render them in the page instead of failing silently. " +
  "Only tools listed in `tools` (or used by an action) can be called; viewers approve that list once (a Space with no tools and no actions needs no approval), and every destructive call shows them a confirmation they can deny (DENIED). At most 60 calls per minute per viewer. " +
  "The page has NO network access: the CSP sets connect-src 'none' (no fetch/XHR/WebSocket) and forms and nested frames are blocked. Scripts, styles, images, media and fonts load from the Space's own files or inline (data:/blob: for images, fonts and media); a remote host works only if an admin added it to the trusted origins for that use. So bundle or inline every asset by default (no CDNs, no Google Fonts), and get all data through workbench.call or workbench.action. " +
  "Relative URLs resolve inside the Space, so ./app.js and ./style.css work. Vault references ({{vault:...}}) are refused in arguments. " +
  "ROOM: set `room: true` to let viewers who have the Space open at the same time share presence and small messages with `workbench.room(namespace)`; it is part of what viewers approve. Peer data is untrusted: render it with textContent. " +
  "`const room = workbench.room(ns)` (ns optional, 1 to 256 characters; one room per namespace, at most 4 per tab, so a Space showing document X can use `workbench.room(\"doc:\" + id)`): `room.self`, `room.count` (hidden viewers), `room.onPresence(cb)` (cb(peers), each { conn, peer, name, owner, self, state }), `room.onMessage(cb)` (cb({ from, data, seq, ts })), `room.onStatus(cb)`, `room.setPresence(patch)` (shallow merge, null deletes a key, 1 KB), `room.send(data)` (JSON, 4 KB, at most 10 a second, not echoed), `room.leave()`. Viewers are hidden until they turn on Visible in the portal; a hidden viewer can listen but not send. Namespaces are labels, not access control: put in presence and messages only what everyone who can open the Space may see. Everything is best effort and ephemeral (no history). " +
  "Room errors: ROOM_NOT_DECLARED (no `room: true`), ROOM_UNAVAILABLE, ROOM_LIMIT (a fifth room), ROOM_FULL (50 in a room, 5 tabs for one person), NOT_VISIBLE, TOO_LARGE, INVALID_DATA, RATE_LIMITED, ACCESS_REVOKED.";

type Resolved =
  | { ok: true; tools: string[]; actions: Actions | null }
  | { ok: false; failure: Record<string, unknown> };

/**
 * The tool list and actions a deploy or update stores. With actions the list
 * is derived (a supplied one must equal it). Without, `tools` is the list.
 * `actions: null` (update only) removes them and then needs `tools`.
 */
async function resolveToolsAndActions(
  rawTools: unknown,
  rawActions: unknown,
  opts: { requireTools: boolean; existingActions?: Actions | null }
): Promise<Resolved> {
  if (rawActions !== undefined && rawActions !== null) {
    const v = await validateSpaceActions(rawActions);
    if (!v.ok) {
      const shown = v.errors.slice(0, 5).map((e) => (e.path ? `${e.path}: ${e.message}` : e.message));
      return {
        ok: false,
        failure: {
          error: "INVALID_ACTIONS",
          message: `The actions are not valid (${v.errors.length} error${v.errors.length === 1 ? "" : "s"}): ${shown.join(" | ")}`,
          errors: v.errors,
        },
      };
    }
    if (rawTools !== undefined) {
      const given = checkTools(rawTools);
      if (!given.ok) return { ok: false, failure: given.tool ? { error: given.error, tool: given.tool, message: given.message } : { error: given.error, message: given.message } };
      if (JSON.stringify(given.tools) !== JSON.stringify(v.tools)) {
        return {
          ok: false,
          failure: {
            error: "TOOLS_DERIVED",
            message: `With actions, tools is derived from them: ${JSON.stringify(v.tools)}. Omit tools, or send exactly that list.`,
            tools: v.tools,
          },
        };
      }
    }
    return { ok: true, tools: v.tools, actions: v.actions };
  }
  // No actions in this call (absent, or null to remove them).
  if (rawTools === undefined) {
    if (!opts.requireTools) return { ok: true, tools: [], actions: null }; // caller keeps the stored list
    return { ok: false, failure: { error: "INVALID_TOOLS", message: "Send tools, or actions (tools is then derived)." } };
  }
  const checked = checkTools(rawTools);
  if (!checked.ok) return { ok: false, failure: checked.tool ? { error: checked.error, tool: checked.tool, message: checked.message } : { error: checked.error, message: checked.message } };
  return { ok: true, tools: checked.tools, actions: null };
}

const tools: PluginTool[] = [
  {
    name: "deploy_space",
    description:
      "Create or replace a Space: a live web app at /s/<name> in the workbench portal that calls integrations as the viewer (or with the owner's access, when the owner turned on delegated access). " +
      "`tools` lists the fully-qualified registry tool names the page may call (find them with search_tools; internal plugins and custom apps are refused with TOOL_NOT_ALLOWED). Instead of `tools`, send `actions` (see ACTIONS below; required for a Space you will delegate): `tools` is then derived and optional. Redeploying without `actions` removes a Space's actions. " +
      "`visibility`: 'private' (only you), 'org' (any signed-in user of this workbench) or 'users' (the emails in `users`, required then). Deploying over an existing Space replaces its share list with `users` (empty if omitted); to grant or revoke one person use update_space with add_users / remove_users. " +
      "Delegated access (calls run with your connections) is turned on only by you in the portal; `delegate_access: false` turns it off, `true` is refused (DELEGATION_PORTAL_ONLY). A redeploy keeps the current setting unless the Space becomes private, which turns it off. While it is on, widening who can open the Space (to org, or adding anyone to `users`) is refused (DELEGATION_PORTAL_ONLY). The result has `delegate_access` (stored) and `delegation_active` (in effect now). " +
      "Metadata is saved at once; the files come from an upload: package your site directory as a gzip tarball and POST it to the returned uploadUrl within ~5 min, e.g. `tar czf - -C <dir> . | curl --data-binary @- -H 'Content-Type: application/gzip' <uploadUrl>`. " +
      "The archive root must contain index.html (NO_INDEX otherwise). A new Space is not visible until its first upload lands. Names are global and creator-locked (SPACE_NAME_TAKEN); lowercase letters, digits and hyphens. Limits: <=50 MiB decompressed by default (the returned maxBytes is the exact cap, for the bundle and any one file), <=1000 files; a short H.264 MP4 explainer fits and is streamed with seeking. " +
      HOW_TO_BUILD,
    integration: SPACES_INTEGRATION_NAME,
    effect: "write",
    inputSchema: z.object({
      name: z.string(),
      title: z.string().min(1),
      description: z.string().optional(),
      tools: z.array(z.string()).optional(),
      actions: z.record(z.string(), z.unknown()).optional(),
      room: z.boolean().optional(),
      visibility: z.enum(["private", "org", "users"]),
      users: z.array(z.string()).optional(),
      delegate_access: z.boolean().optional(),
    }),
    handler: async (ctx: any, args: any) => {
      if (args.delegate_access === true) return PORTAL_ONLY;
      if (!isValidSpaceName(args.name)) return { error: "INVALID_NAME", message: "Use lowercase letters, digits and hyphens (not _sdk or upload), at most 64 characters." };
      const existing = await getSpace(args.name);
      if (existing && existing.ownerId !== ctx.userId) return { error: "SPACE_NAME_TAKEN" };
      const resolved = await resolveToolsAndActions(args.tools, args.actions, { requireTools: true });
      if (!resolved.ok) return resolved.failure;
      let emails: string[] = [];
      if (args.visibility === "users") {
        if (!Array.isArray(args.users) || args.users.length === 0) {
          return { error: "USERS_REQUIRED", message: "visibility 'users' needs a non-empty `users` list" };
        }
      }
      if (args.users !== undefined) {
        const e = checkEmails(args.users);
        if (!e.ok) return { error: e.error, message: e.message };
        emails = e.emails;
      }
      if (
        await widensDelegated(existing, {
          visibility: args.visibility as Visibility,
          added: emails,
          turningOff: args.delegate_access === false,
        })
      ) {
        return WIDEN_PORTAL_ONLY;
      }
      const saved = await upsertSpace({
        name: args.name,
        ownerId: ctx.userId,
        title: args.title,
        description: args.description ?? null,
        tools: resolved.tools,
        actions: resolved.actions,
        room: args.room === true,
        visibility: args.visibility as Visibility,
        ...(args.delegate_access === false ? { accessMode: "viewer" as const } : {}),
      });
      if (saved.result === "taken") return { error: "SPACE_NAME_TAKEN" };
      // Open room streams recheck access now (room turned off, consent changed).
      kickRoom(args.name);
      if (saved.modeReset) {
        await recordModeReset({ name: args.name }, ctx.userId, args.delegate_access === false);
      }
      if (!(await setShares(args.name, ctx.userId, emails))) return { error: "SPACE_NAME_TAKEN" };
      const { token, expiresAt } = await mint({ owner: ctx.userId, name: args.name, mode: "replace" });
      const out: Record<string, unknown> = {
        uploadUrl: uploadUrl(token),
        token,
        expiresAt,
        maxBytes: config.SPACES_MAX_BYTES,
        url: spaceUrl(args.name),
        has_actions: resolved.actions !== null,
        room: args.room === true,
      };
      const after = await getSpace(args.name);
      if (after) Object.assign(out, await delegationFields(after));
      // Still delegated, and this redeploy changed the confirmed tool list.
      const stillOwner = existing?.accessMode === "owner" && !saved.modeReset;
      if (stillOwner && !delegationSuspended(existing) && spaceContractHash({ tools: resolved.tools, actions: resolved.actions, room: args.room === true }) !== existing.delegatedToolsHash) {
        Object.assign(out, { delegation_suspended: true, note: SUSPENDED_NOTE });
      }
      return out;
    },
  },
  {
    name: "update_space",
    description:
      "Change a Space you own. `title`, `description`, `tools`, `visibility` and the share list apply immediately, without an upload (changing `tools` asks every viewer to approve again; `tools` replaces the whole list). Send `actions` to define or replace the Space's actions (see ACTIONS below; `tools` is then derived, omit it; the same ask-again and pause rules apply); `actions: null` removes them and needs `tools`. A Space with actions cannot take a separate `tools` list (TOOLS_DERIVED). " +
      "Share list: `add_users` / `remove_users` add or remove emails and leave everyone else on the list; use them to grant or revoke one person. `users` REPLACES the entire list (anyone not in it loses access); it cannot be combined with `add_users` / `remove_users`. list_spaces shows the current list. " +
      "Pass `files: true` (or a `delete` list) to also get a patch upload: the archive you upload is overlaid onto the live files, `delete` paths are removed first, and files you do not mention stay. Upload the same way as deploy_space, e.g. `tar czf - -C <dir> index.html | curl --data-binary @- -H 'Content-Type: application/gzip' <uploadUrl>`. " +
      "Call list_space_files to see the current tree. The merged tree must fit maxBytes (50 MiB by default) / <=1000 files and keep a root index.html. " +
      "`delegate_access: false` turns delegated access off; `true` is refused (DELEGATION_PORTAL_ONLY), only the owner turns it on in the portal. Changing `tools` on a delegated Space pauses delegated access until the owner confirms the new list in the portal (`delegation_suspended: true`). Setting visibility to private turns it off. While it is on, widening who can open the Space (to org, `add_users`, or a `users` list with anyone new) is refused (DELEGATION_PORTAL_ONLY); narrowing is allowed. `applied` has `delegate_access` (stored) and `delegation_active` (in effect now). " +
      "Same build rules as deploy_space (its description has the full SDK: workbench.call, store, route and syncHash for shareable screens, openLink, video.open): load /s/_sdk/workbench.js, call tools through workbench.call, one page with hash routes for screens, bundle or inline every asset, no network access.",
    integration: SPACES_INTEGRATION_NAME,
    effect: "write",
    inputSchema: z.object({
      name: z.string(),
      title: z.string().min(1).optional(),
      description: z.string().optional(),
      tools: z.array(z.string()).optional(),
      actions: z.record(z.string(), z.unknown()).nullable().optional(),
      room: z.boolean().optional(),
      visibility: z.enum(["private", "org", "users"]).optional(),
      users: z.array(z.string()).optional(),
      add_users: z.array(z.string()).optional(),
      remove_users: z.array(z.string()).optional(),
      files: z.boolean().optional(),
      delete: z.array(z.string()).optional(),
      delegate_access: z.boolean().optional(),
    }),
    handler: async (ctx: any, args: any) => {
      if (args.delegate_access === true) return PORTAL_ONLY;
      if (!isValidSpaceName(args.name)) return { error: "INVALID_NAME" };
      const existing = await getSpace(args.name);
      if (!existing) return { error: "NOT_FOUND" };
      if (existing.ownerId !== ctx.userId) return { error: "FORBIDDEN" };

      // Validate everything before changing anything.
      let toolList: string[] | undefined;
      let actionsPatch: Actions | null | undefined;
      if (args.actions === null) {
        if (args.tools === undefined) {
          return { error: "TOOLS_REQUIRED", message: "Removing the actions needs the tools list the Space will keep: send tools." };
        }
        const r = await resolveToolsAndActions(args.tools, null, { requireTools: true });
        if (!r.ok) return r.failure;
        toolList = r.tools;
        actionsPatch = null;
      } else if (args.actions !== undefined) {
        const r = await resolveToolsAndActions(args.tools, args.actions, { requireTools: false });
        if (!r.ok) return r.failure;
        toolList = r.tools;
        actionsPatch = r.actions;
      } else if (args.tools !== undefined) {
        if (existing.actions) {
          return {
            error: "TOOLS_DERIVED",
            message: "This Space's tools are derived from its actions. Send actions to change them, or actions: null with tools to remove them.",
            tools: existing.tools,
          };
        }
        const checked = checkTools(args.tools);
        if (!checked.ok) return checked.tool ? { error: checked.error, tool: checked.tool, message: checked.message } : { error: checked.error, message: checked.message };
        toolList = checked.tools;
      }
      const incremental = args.add_users !== undefined || args.remove_users !== undefined;
      if (incremental && args.users !== undefined) {
        return {
          error: "CONFLICTING_USERS",
          message: "`users` replaces the whole share list; pass it alone, or use add_users / remove_users without it.",
        };
      }
      let emails: string[] | undefined;
      if (args.users !== undefined) {
        const e = checkEmails(args.users);
        if (!e.ok) return { error: e.error, message: e.message };
        emails = e.emails;
      }
      let addEmails: string[] = [];
      let removeEmails: string[] = [];
      if (args.add_users !== undefined) {
        const e = checkEmails(args.add_users);
        if (!e.ok) return { error: e.error, message: e.message };
        addEmails = e.emails;
      }
      if (args.remove_users !== undefined) {
        const e = checkEmails(args.remove_users);
        if (!e.ok) return { error: e.error, message: e.message };
        removeEmails = e.emails;
      }
      const visibility: Visibility = args.visibility ?? existing.visibility;
      if (visibility === "users") {
        let shares = emails ?? (await getShares(args.name));
        if (incremental) {
          const removed = new Set(removeEmails);
          shares = Array.from(new Set([...shares, ...addEmails])).filter((x) => !removed.has(x));
        }
        if (shares.length === 0) return { error: "USERS_REQUIRED", message: "visibility 'users' needs a non-empty share list" };
      }
      if (
        await widensDelegated(existing, {
          visibility,
          added: emails ?? addEmails,
          turningOff: args.delegate_access === false,
        })
      ) {
        return WIDEN_PORTAL_ONLY;
      }
      const deletes: string[] = [];
      for (const d of args.delete ?? []) {
        const rel = safeRelPath(d);
        if (!rel) return { error: "INVALID_PATH", path: d };
        deletes.push(rel);
      }

      // Both writes carry the owner predicate: a Space deleted and re-created
      // by someone else since the check above is not touched.
      const meta = await updateSpaceMeta(args.name, ctx.userId, {
        title: args.title,
        description: args.description,
        tools: toolList,
        ...(actionsPatch !== undefined ? { actions: actionsPatch } : {}),
        ...(args.room !== undefined ? { room: args.room === true } : {}),
        visibility,
        ...(args.delegate_access === false ? { accessMode: "viewer" as const } : {}),
      });
      if (meta === "conflict") return { error: "CONFLICT", message: "This Space changed meanwhile. Try again." };
      // "tools_changed" only answers a delegation confirm, which this tool never sends.
      if (!meta || meta === "tools_changed") return { error: "FORBIDDEN" };
      const updated = meta.space;
      kickRoom(updated.name);
      if (meta.modeReset) {
        await recordModeReset(updated, ctx.userId, args.delegate_access === false);
      }
      if (emails && !(await setShares(args.name, ctx.userId, emails))) return { error: "FORBIDDEN" };
      if (incremental) {
        const changed = await changeShares(
          args.name,
          ctx.userId,
          { add: addEmails, remove: removeEmails },
          visibility === "users"
        );
        if (changed === "forbidden") return { error: "FORBIDDEN" };
        // Only reachable if a concurrent edit emptied the list after the check above.
        if (changed === "empty") return { error: "USERS_REQUIRED", message: "visibility 'users' needs a non-empty share list" };
      }

      const result: Record<string, unknown> = {
        name: updated.name,
        url: spaceUrl(updated.name),
        applied: {
          title: updated.title,
          description: updated.description,
          tools: updated.tools,
          has_actions: updated.actions !== null,
          room: updated.room,
          visibility: updated.visibility,
          users: await getShares(updated.name),
          ...(await delegationFields(updated)),
        },
      };
      // Newly paused by this change (a tool list that differs from the one
      // the owner confirmed).
      if (delegationSuspended(updated) && !delegationSuspended(existing)) {
        Object.assign(result, { delegation_suspended: true, note: SUSPENDED_NOTE });
      }
      if (args.files === true || args.delete !== undefined) {
        const { token, expiresAt } = await mint({ owner: ctx.userId, name: args.name, mode: "patch", deletes });
        Object.assign(result, { uploadUrl: uploadUrl(token), token, expiresAt, maxBytes: config.SPACES_MAX_BYTES });
      }
      return result;
    },
  },
  {
    name: "list_spaces",
    description:
      "List the Spaces you own (name, title, visibility, tools, `has_actions`, `room`, users (the share list), url, updatedAt; `live` is false until the first upload lands; `delegate_access` is the stored setting (you turned delegated access on in the portal), `delegation_active` whether calls run with your connections right now, `delegation_suspended` true when the tool list changed since you confirmed it). Admins may pass `all: true` to list every Space with its owner's email.",
    integration: SPACES_INTEGRATION_NAME,
    effect: "read",
    inputSchema: z.object({ all: z.boolean().optional() }),
    handler: async (ctx: any, args: any) => {
      if (args?.all === true) {
        if (!(await isAdmin(ctx.userId))) return { error: "FORBIDDEN", message: "Only admins can list every Space." };
        const all = await listAllSpaces();
        return {
          spaces: await Promise.all(all.map(async (s) => ({
            name: s.name,
            title: s.title,
            visibility: s.visibility,
            tools: s.tools,
            has_actions: s.actions !== null,
            room: s.room,
            users: await getShares(s.name),
            url: spaceUrl(s.name),
            updatedAt: s.updatedAt,
            live: hasFiles(s.name),
            ...(await delegationFields(s)),
            delegation_suspended: delegationSuspended(s),
            ownerEmail: s.ownerEmail,
          }))),
        };
      }
      const own = await listOwnedSpaces(ctx.userId);
      return {
        spaces: await Promise.all(own.map(async (s) => ({
          name: s.name,
          title: s.title,
          visibility: s.visibility,
          tools: s.tools,
          has_actions: s.actions !== null,
          room: s.room,
          users: await getShares(s.name),
          url: spaceUrl(s.name),
          updatedAt: s.updatedAt,
          live: hasFiles(s.name),
          ...(await delegationFields(s)),
          delegation_suspended: delegationSuspended(s),
        }))),
      };
    },
  },
  {
    name: "list_space_files",
    description:
      "List the files of a Space you own (path, bytes, updatedAt), to plan a partial update with update_space. FORBIDDEN for another owner's Space, NOT_FOUND if it does not exist.",
    integration: SPACES_INTEGRATION_NAME,
    effect: "read",
    inputSchema: z.object({ name: z.string() }),
    handler: async (ctx: any, args: any) => {
      if (!isValidSpaceName(args.name)) return { error: "INVALID_NAME" };
      const space = await getSpace(args.name);
      if (!space) return { error: "NOT_FOUND" };
      if (space.ownerId !== ctx.userId) return { error: "FORBIDDEN" };
      return { files: listSpaceFiles(args.name) };
    },
  },
  {
    name: "delete_space",
    description:
      "Delete a Space: its files, shares, viewer approvals and stored values. Only its owner or an admin may delete it. FORBIDDEN otherwise, NOT_FOUND if it does not exist.",
    integration: SPACES_INTEGRATION_NAME,
    effect: "destructive",
    inputSchema: z.object({ name: z.string() }),
    handler: async (ctx: any, args: any) => {
      if (!isValidSpaceName(args.name)) return { error: "INVALID_NAME" };
      const space = await getSpace(args.name);
      if (!space) return { error: "NOT_FOUND" };
      if (space.ownerId !== ctx.userId && !(await isAdmin(ctx.userId))) return { error: "FORBIDDEN" };
      await deleteSpace(args.name);
      kickRoom(args.name);
      return { ok: true, name: args.name };
    },
  },
];

export const spacesPlugin: Plugin = {
  integration: {
    name: SPACES_INTEGRATION_NAME,
    version: "1.0.0",
    auth: { type: "none" },
    displayName: "Spaces",
    description:
      "Built-in live apps: deploy a web page at /s/<name> that calls integrations as whoever opens it, shared privately, org-wide or with a list of people.",
    categories: ["hosting"],
  },
  tools,
};
