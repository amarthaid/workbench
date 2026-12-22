// The shell side of the Space wire protocol. Framework-free so it can be unit
// tested against a fake frame and a real MessageChannel.
//
// Trust model (see the Spaces design, "Residual risk"): the Space's frame can
// navigate itself elsewhere and keep the same contentWindow. So the bridge
// posts exactly one message to contentWindow, on the frame's first load: a
// MessagePort. Every request is read from, and every reply written to, the
// shell's end of that channel. It never listens to window "message" events,
// so a later document in the frame can neither call nor read replies. A second
// load is treated as a navigation and stops the bridge.

import { runsAsText } from "./RunsAs";
import { isAllowedEmbed, toEmbedUrl } from "./video";
import { MAX_LINK_URL, classifyLink, cleanTitle, matchesOrigins, normalizeRoute, type LinkTarget } from "./links";
import {
  SpaceApiError,
  type DelegationOff,
  type SpaceAction,
  type SpaceActionCall,
  type SpaceActionResult,
  type SpaceCallBody,
  type SpaceDetail,
  type SpaceErrorBody,
  type SpaceTool,
} from "../spaces-api";
import { ROOM_MAX_NS, type RoomClient, type RoomPortEvent } from "./room-client";

export interface FrameLike {
  addEventListener(type: "load", listener: () => void): void;
  removeEventListener(type: "load", listener: () => void): void;
  readonly contentWindow: { postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void } | null;
}

/** "Runs as" text for a confirmation, only where the person has a choice of account. */
function accountFor(space: SpaceDetail, integration: string): { account?: string } {
  const entry = space.runsAs?.find((r) => r.integration === integration);
  return entry ? { account: runsAsText(entry) } : {};
}

export interface BridgeApi {
  call(body: SpaceCallBody): Promise<unknown>;
  action(body: SpaceActionCall): Promise<SpaceActionResult>;
  kvKeys(): Promise<string[]>;
  kvGet(key: string): Promise<unknown>;
  kvSet(key: string, value: unknown): Promise<void>;
  kvDelete(key: string): Promise<void>;
}

export interface ConfirmRequest {
  /** Fully-qualified tool name. */
  tool: string;
  integration: string;
  integrationName: string;
  description?: string;
  args: unknown;
  /** Set when the Space asked for a named action: the modal leads with it and shows the tool beneath. */
  action?: { name: string; description?: string };
  /** The action's parameters as the page sent them (the same value as `args` for an action). */
  params?: unknown;
  /** Set when the call runs with someone else's access: their email. */
  runAs?: string;
  /** Which account the call runs as, when there is a choice ("Runs as ..."). */
  account?: string;
}

export interface BridgeOptions {
  frame: FrameLike;
  /** The shell's own view of the Space: the only source of a tool's effect. */
  getSpace(): SpaceDetail;
  api: BridgeApi;
  me(): Promise<{ email: string }>;
  /** Show the confirm modal. Called one at a time; resolves true on Allow. */
  confirm(request: ConfirmRequest): Promise<boolean>;
  /** Origins the admin has allowed for embeds (the `embed` use). */
  embedOrigins(): Promise<string[]>;
  /** Show the portal's own player for an allowed video. A newer request replaces an open player. */
  openVideo(video: { url: string; provider: string; host: string }): void;
  /** The route handed to the Space in the handshake (from the portal hash). Read at the first load. */
  initialRoute(): string;
  /** Put a route the Space asked for in the portal address. `push` adds a history entry, `replace` does not. */
  applyRoute(route: string, mode: "push" | "replace"): void;
  /** The tab title for the current entry, already cleaned. */
  setTitle(title: string): void;
  /** The portal's own origin: links to it are workbench links. */
  portalOrigin: string;
  /** Origins the admin has allowed for links (the `link` use). */
  linkOrigins(): Promise<string[]>;
  /**
   * Open a link the bridge has already allowed (a workbench link, or an
   * outside one on the admin list). Resolves true once it is open, false if
   * the viewer cancelled (only possible when a tab needed a click in the portal).
   */
  openLink(target: LinkTarget, newTab: boolean): Promise<boolean>;
  onNotConnected?(integration: string, integrationName: string): void;
  /**
   * NOT_CONNECTED on a delegated call: the owner's connection is missing.
   * The viewer cannot fix it, so there is no connect action.
   */
  onOwnerNotConnected?(integration: string, message: string): void;
  /** DELEGATION_OFF: shared access was turned off, or paused for a tool change. The bridge stops. */
  onDelegationOff?(reason: DelegationOff["reason"], message: string): void;
  /** TOOL_NOT_DELEGABLE: this tool never runs with someone else's access. */
  onToolNotDelegable?(tool: string, message: string): void;
  /** ACCOUNT_REQUIRED: the person has several accounts and no default. The message names no account. */
  onAccountRequired?(integration: string, message: string): void;
  /** REAUTH_REQUIRED: the sign-in is too old for an action that uses identity attributes. The bridge keeps running. */
  onReauthRequired?(message: string): void;
  onConsentRequired?(): void;
  onPaused?(): void;
  onNavigatedAway?(): void;
  /**
   * The tab's room client, created by the shell when the Space declares a
   * room. Asked for on the first room request only, so a page that never joins
   * opens no stream. null: rooms are unavailable right now.
   */
  room?: () => RoomClient | null;
  now?(): number;
}

export interface SpaceBridge {
  dispose(): void;
  /**
   * The portal route changed without the Space asking (Back, Forward, an
   * edited address). Sent to the Space as a `route` event unless it is the
   * route the Space already has.
   */
  routeChanged(route: string): void;
  /** Forward a room event from the RoomClient to the page (nothing once disposed). */
  roomEvent(ns: string, event: RoomPortEvent): void;
}

/** More than this many confirmation requests inside the window pauses the Space. */
export const MAX_CONFIRMATIONS = 5;
export const CONFIRMATION_WINDOW_MS = 10_000;

/** At most this many history entries per window; extra pushes become replaces. */
export const ROUTE_PUSH_LIMIT = 10;
export const ROUTE_PUSH_WINDOW_MS = 1_000;
/** A push this soon after the previous push request replaces it instead (a redirect chain is one entry). */
export const ROUTE_COALESCE_MS = 50;

type Reply = { __wb: 1; id: unknown; ok: true; result: unknown } | { __wb: 1; id: unknown; ok: false; error: SpaceErrorBody };

class BridgeError extends Error {
  constructor(readonly body: SpaceErrorBody) {
    super(body.message);
  }
}

function fail(code: string, message: string, extra: Partial<SpaceErrorBody> = {}): never {
  throw new BridgeError({ code, message, ...extra });
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Whether this viewer's calls run with the owner's access. The owner opening
 * their own Space always runs as themselves, whatever the setting.
 */
export function runsAsOwner(space: SpaceDetail): boolean {
  return !space.mine && space.delegate_access === true;
}

/** The server's wording, for a refusal the shell makes before asking. */
export function notDelegableMessage(tool: string): string {
  return `${tool} cannot run with someone else's access.`;
}

export function isDestructive(tool: SpaceTool): boolean {
  if (tool.missing) return true;
  return tool.effect !== "read" && tool.effect !== "write";
}

// Same two spellings as /rest: the fully-qualified name or the bare suffix,
// always inside the integration the Space named.
export function resolveSpaceTool(space: SpaceDetail, integration: string, tool: string): SpaceTool | undefined {
  const prefix = `${integration}_`;
  const candidates = tool.startsWith(prefix) ? [tool] : [tool, `${prefix}${tool}`];
  for (const candidate of candidates) {
    const found = space.tools.find((t) => t.name === candidate && t.integration === integration);
    if (found) return found;
  }
  return undefined;
}

export function createSpaceBridge(opts: BridgeOptions): SpaceBridge {
  const now = opts.now ?? (() => Date.now());
  let loads = 0;
  let port: MessagePort | null = null;
  let disposed = false;
  let paused = false;
  let confirmTimes: number[] = [];
  let confirmChain: Promise<unknown> = Promise.resolve();
  // The route the Space holds, as far as the shell knows: events repeat none of it.
  let currentRoute = "/";
  let pushTimes: number[] = [];
  let lastPushAt = -Infinity;
  // The room client this bridge used, so dispose closes the stream when the
  // frame navigates away. The shell owns it and disposes it too.
  let roomClient: RoomClient | null = null;

  function onLoad() {
    if (disposed) return;
    loads += 1;
    if (loads === 1) {
      const target = opts.frame.contentWindow;
      if (!target) return;
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = (event: MessageEvent) => {
        void handle(event.data);
      };
      currentRoute = normalizeRoute(opts.initialRoute()) ?? "/";
      // The only message ever posted to contentWindow. The Space's origin is
      // opaque, so "*" is the only target origin that reaches it.
      target.postMessage({ __wb: 1, type: "port", route: currentRoute }, "*", [channel.port2]);
      return;
    }
    dispose();
    opts.onNavigatedAway?.();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    opts.frame.removeEventListener("load", onLoad);
    roomClient?.dispose();
    if (port) {
      port.onmessage = null;
      port.close();
      port = null;
    }
  }

  function reply(message: Reply) {
    if (disposed || !port) return;
    port.postMessage(message);
  }

  function requestConfirm(request: ConfirmRequest): Promise<boolean> {
    if (disposed || paused) return Promise.resolve(false);
    const t = now();
    confirmTimes = confirmTimes.filter((at) => t - at < CONFIRMATION_WINDOW_MS);
    confirmTimes.push(t);
    if (confirmTimes.length > MAX_CONFIRMATIONS) {
      paused = true;
      dispose();
      opts.onPaused?.();
      return Promise.resolve(false);
    }
    // One modal at a time: each request waits for the one before it.
    const result = confirmChain.then(() => (disposed ? false : opts.confirm(request))).catch(() => false);
    confirmChain = result;
    return result;
  }

  async function confirmOrDeny(
    tool: Pick<SpaceTool, "name" | "integration" | "integrationName" | "description">,
    args: unknown,
    action?: { name: string; description?: string }
  ) {
    const space = opts.getSpace();
    const allowed = await requestConfirm({
      tool: tool.name,
      integration: tool.integration,
      integrationName: tool.integrationName || tool.integration,
      ...(action
        ? { action, params: args, ...(action.description ? { description: action.description } : {}) }
        : tool.description
          ? { description: tool.description }
          : {}),
      args,
      ...(runsAsOwner(space) ? { runAs: space.ownerEmail } : {}),
      ...accountFor(space, tool.integration),
    });
    if (!allowed) {
      fail("DENIED", paused ? "This Space was paused" : "The viewer denied this action", {
        integration: tool.integration,
        tool: tool.name,
      });
    }
  }

  async function runCall(payload: unknown): Promise<unknown> {
    if (!isObject(payload) || typeof payload.integration !== "string" || typeof payload.tool !== "string") {
      fail("INVALID_ARGS", "call needs { integration, tool, args }");
    }
    const integration = payload.integration;
    const tool = resolveSpaceTool(opts.getSpace(), integration, payload.tool);
    if (!tool) {
      fail("TOOL_NOT_DECLARED", `Tool "${payload.tool}" is not declared by this Space`, {
        integration,
        tool: payload.tool,
      });
    }
    // The server refuses it too; refusing here first means the viewer is never
    // asked to confirm a call that cannot run.
    if (runsAsOwner(opts.getSpace()) && tool.delegable === false) {
      fail("TOOL_NOT_DELEGABLE", notDelegableMessage(tool.name), { integration, tool: tool.name });
    }
    const args = payload.args;
    // Built from scratch: nothing the Space sent besides integration, tool
    // and args reaches the server, so a Space-supplied `confirmed` never does.
    const body = (confirmed: boolean): SpaceCallBody => ({
      tool: tool.name,
      ...(args !== undefined ? { args } : {}),
      ...(confirmed ? { confirmed: true as const } : {}),
    });

    let confirmed = false;
    // A tool with no approval field (an older server) keeps the old rule: ask only for a non-read, destructive-classified tool.
    const needsAsk = tool.approval === "ask" || (tool.approval === undefined && isDestructive(tool) && tool.effect !== "read");
    if (needsAsk) {
      await confirmOrDeny(tool, args);
      confirmed = true;
    }
    try {
      return await opts.api.call(body(confirmed));
    } catch (e) {
      // The shell's view was stale: the server says this one needs a yes.
      if (!confirmed && e instanceof SpaceApiError && (e.status === 428 || e.code === "CONFIRMATION_REQUIRED")) {
        await confirmOrDeny(tool, args);
        return await opts.api.call(body(true));
      }
      throw e;
    }
  }

  function actionsOf(space: SpaceDetail): SpaceAction[] {
    return Array.isArray(space.actions) ? space.actions : [];
  }

  // What the page may know about the actions: names and shapes, never the
  // tool behind them or how they are limited.
  function runActions(): Array<{ name: string; description?: string; params?: SpaceAction["params"]; effect: SpaceAction["effect"] }> {
    return actionsOf(opts.getSpace()).map((a) => ({
      name: a.name,
      ...(a.description ? { description: a.description } : {}),
      ...(a.params ? { params: a.params } : {}),
      effect: a.effect,
    }));
  }

  async function runAction(payload: unknown): Promise<unknown> {
    if (!isObject(payload) || typeof payload.name !== "string" || payload.name.length < 1) {
      fail("INVALID_ARGS", "action needs { name, params? }");
    }
    if (payload.params !== undefined && !isObject(payload.params)) {
      fail("INVALID_ARGS", "action params must be an object");
    }
    const name = payload.name;
    const params = payload.params as Record<string, unknown> | undefined;
    // The detail can be stale, so an action it does not list still goes to the
    // server, which decides. The detail only says whether to ask first.
    const known = actionsOf(opts.getSpace()).find((a) => a.name === name);
    // Built from scratch: a Space-supplied `confirmed` never reaches the server.
    const body = (confirmed: boolean): SpaceActionCall => ({
      action: name,
      ...(params !== undefined ? { params } : {}),
      ...(confirmed ? { confirmed: true as const } : {}),
    });
    const ask = (from?: SpaceApiError) =>
      confirmOrDeny(
        known
          ? { name: known.tool, integration: known.integration, integrationName: known.integrationName }
          : {
              name: from?.tool ?? name,
              integration: from?.integration ?? "",
              integrationName: from?.integration ?? "",
            },
        params ?? {},
        { name, ...(known?.description ? { description: known.description } : {}) }
      );

    let confirmed = false;
    if (known && (known.effect === "destructive" || known.approval === "ask")) {
      await ask();
      confirmed = true;
    }
    try {
      return await opts.api.action(body(confirmed));
    } catch (e) {
      if (!confirmed && e instanceof SpaceApiError && (e.status === 428 || e.code === "CONFIRMATION_REQUIRED")) {
        await ask(e);
        return await opts.api.action(body(true));
      }
      throw e;
    }
  }

  function keyOf(payload: unknown): string {
    if (!isObject(payload) || typeof payload.key !== "string") fail("INVALID_ARGS", "A string key is required");
    return payload.key;
  }

  const MAX_VIDEO_URL = 2048;

  async function runVideoOpen(payload: unknown): Promise<{ opened: true }> {
    if (!isObject(payload) || typeof payload.url !== "string" || payload.url.length < 1 || payload.url.length > MAX_VIDEO_URL) {
      fail("INVALID_ARGS", "video.open needs { url } (an https link, up to 2048 characters)");
    }
    const target = toEmbedUrl(payload.url);
    if (!target) fail("INVALID_ARGS", "Not a link the player can show");
    const host = new URL(target.url).hostname.toLowerCase();
    const allowed = await opts.embedOrigins().catch(() => [] as string[]);
    if (!isAllowedEmbed(target.url, allowed)) {
      fail("EMBED_NOT_ALLOWED", `An admin has not allowed videos from ${host}.`);
    }
    opts.openVideo({ url: target.url, provider: target.provider, host });
    return { opened: true };
  }

  function routeOf(payload: unknown): string {
    const route = isObject(payload) ? normalizeRoute(payload.route) : null;
    if (route === null) fail("INVALID_ARGS", "A route is text up to 1000 characters with no control characters");
    return route;
  }

  function runRoute(payload: unknown, asked: "push" | "replace"): undefined {
    const route = routeOf(payload);
    let mode = asked;
    if (asked === "push") {
      // Pushes are coalesced and rate limited so a Space cannot flood history:
      // the extra ones still update the address, as replaces.
      const t = now();
      const coalescing = t - lastPushAt < ROUTE_COALESCE_MS;
      lastPushAt = t;
      pushTimes = pushTimes.filter((at) => t - at < ROUTE_PUSH_WINDOW_MS);
      if (coalescing || pushTimes.length >= ROUTE_PUSH_LIMIT) mode = "replace";
      else pushTimes.push(t);
    }
    opts.applyRoute(route, mode);
    currentRoute = route;
    return undefined;
  }

  function runTitle(payload: unknown): undefined {
    const title = isObject(payload) ? cleanTitle(payload.title) : null;
    if (title === null) fail("INVALID_ARGS", "route.title needs { title } (text up to 200 characters)");
    opts.setTitle(title);
    return undefined;
  }

  async function runLinkOpen(payload: unknown): Promise<{ opened: boolean }> {
    if (
      !isObject(payload) ||
      typeof payload.url !== "string" ||
      payload.url.length < 1 ||
      payload.url.length > MAX_LINK_URL ||
      (payload.newTab !== undefined && typeof payload.newTab !== "boolean")
    ) {
      fail("INVALID_ARGS", "link.open needs { url, newTab? } (a workbench path or an https link, up to 2048 characters)");
    }
    const target = classifyLink(payload.url, opts.portalOrigin);
    if (!target) fail("INVALID_ARGS", "Not a link a Space can open: use a workbench path or an https link");
    if (target.kind === "outside") {
      const allowed = await opts.linkOrigins().catch(() => [] as string[]);
      if (!matchesOrigins(target.url, allowed)) fail("LINK_NOT_ALLOWED", `An admin has not allowed links to ${target.host}.`);
    }
    // An outside link always opens in a new tab, so the Space keeps running.
    const opened = await opts.openLink(target, target.kind === "outside" ? true : payload.newTab === true);
    return { opened: opened === true };
  }

  function routeChanged(route: string) {
    if (disposed || !port) return;
    const next = normalizeRoute(route) ?? "/";
    if (next === currentRoute) return;
    currentRoute = next;
    port.postMessage({ __wb: 1, type: "event", name: "route", route: next });
  }

  function nsOf(payload: unknown): string {
    const ns = isObject(payload) ? payload.ns : undefined;
    if (typeof ns !== "string" || ns.length < 1 || ns.length > ROOM_MAX_NS || /[\u0000-\u001f\u007f]/.test(ns)) {
      fail("INVALID_ARGS", `A room namespace is 1 to ${ROOM_MAX_NS} characters with no control characters`);
    }
    return ns;
  }

  function roomOf(): RoomClient {
    if (!roomClient) roomClient = opts.room?.() ?? null;
    if (!roomClient) {
      if (opts.getSpace().room) fail("ROOM_UNAVAILABLE", "Rooms are not available right now");
      fail("ROOM_NOT_DECLARED", "This Space did not declare a room");
    }
    return roomClient;
  }

  // Room payloads are passed through as JSON: they arrived over the port, so
  // they are already structured-cloneable, and the server checks size and depth.
  async function runRoom(type: string, payload: unknown): Promise<unknown> {
    const ns = nsOf(payload);
    const p = payload as Record<string, unknown>;
    if (type === "room.presence" && !(p.patch === null || isObject(p.patch))) {
      fail("INVALID_ARGS", "room.presence needs { ns, patch } (a plain object or null)");
    }
    if (type === "room.send" && p.data === undefined) fail("INVALID_ARGS", "room.send needs { ns, data }");
    const client = roomOf();
    switch (type) {
      case "room.join":
        return client.join(ns);
      case "room.leave":
        await client.leave(ns);
        return undefined;
      case "room.presence":
        await client.setPresence(ns, p.patch as Record<string, unknown> | null);
        return undefined;
      default:
        await client.send(ns, p.data);
        return undefined;
    }
  }

  function roomEvent(ns: string, event: RoomPortEvent) {
    if (disposed || !port) return;
    // The fixed fields come last so nothing in the event can replace them.
    port.postMessage({ ...event, __wb: 1, type: "event", name: "room", ns });
  }

  async function dispatch(type: string, payload: unknown): Promise<unknown> {
    switch (type) {
      case "call":
        return runCall(payload);
      case "action":
        return runAction(payload);
      case "actions":
        return runActions();
      case "me":
        return opts.me();
      case "video.open":
        return runVideoOpen(payload);
      case "route.push":
        return runRoute(payload, "push");
      case "route.replace":
        return runRoute(payload, "replace");
      case "route.title":
        return runTitle(payload);
      case "link.open":
        return runLinkOpen(payload);
      case "kv.get":
        return opts.api.kvGet(keyOf(payload));
      case "kv.set": {
        const key = keyOf(payload);
        const value = isObject(payload) ? payload.value : undefined;
        await opts.api.kvSet(key, value === undefined ? null : value);
        return undefined;
      }
      case "kv.delete":
        await opts.api.kvDelete(keyOf(payload));
        return undefined;
      case "kv.keys":
        return opts.api.kvKeys();
      case "room.join":
      case "room.leave":
      case "room.presence":
      case "room.send":
        return runRoom(type, payload);
      default:
        return fail("INVALID_ARGS", `Unknown request type: ${type}`);
    }
  }

  function toErrorBody(e: unknown): SpaceErrorBody {
    if (e instanceof BridgeError) return e.body;
    if (e instanceof SpaceApiError) return e.toBody();
    return { code: "UPSTREAM_ERROR", message: e instanceof Error ? e.message : "Request failed" };
  }

  function sideEffects(error: SpaceErrorBody, type: string, payload: unknown) {
    if (error.code === "CONSENT_REQUIRED") {
      dispose();
      opts.onConsentRequired?.();
      return;
    }
    if (error.code === "DELEGATION_OFF") {
      dispose();
      opts.onDelegationOff?.(
        error.reason === "tools_changed" || error.reason === "account_changed" || error.reason === "actions_required"
          ? error.reason
          : "turned_off",
        error.message
      );
      return;
    }
    // The owner is missing a connection the Space uses: the Space is closed to
    // viewers until they reconnect, so it stops like a delegation that is off.
    if (error.code === "OWNER_NOT_CONNECTED") {
      dispose();
      opts.onDelegationOff?.("owner_not_connected", error.message);
      return;
    }
    if (error.code === "REAUTH_REQUIRED") {
      opts.onReauthRequired?.(error.message);
      return;
    }
    const callish = type === "call" || type === "action";
    if (error.code === "TOOL_NOT_DELEGABLE" && callish) {
      const tool = error.tool ?? (isObject(payload) && typeof payload.tool === "string" ? payload.tool : "");
      opts.onToolNotDelegable?.(tool, error.message);
      return;
    }
    if (error.code === "ACCOUNT_REQUIRED" && callish) {
      const integration =
        error.integration ?? (isObject(payload) && typeof payload.integration === "string" ? payload.integration : "");
      if (integration) opts.onAccountRequired?.(integration, error.message);
      return;
    }
    if (error.code === "NOT_CONNECTED" && callish) {
      const space = opts.getSpace();
      const integration =
        error.integration ?? (isObject(payload) && typeof payload.integration === "string" ? payload.integration : "");
      if (!integration) return;
      if (error.delegated) {
        opts.onOwnerNotConnected?.(integration, error.message);
        return;
      }
      const name = space.tools.find((t) => t.integration === integration)?.integrationName || integration;
      opts.onNotConnected?.(integration, name);
    }
  }

  async function handle(data: unknown) {
    if (disposed) return;
    if (!isObject(data) || data.__wb !== 1 || typeof data.type !== "string" || !("id" in data)) return;
    const { id, type, payload } = data;
    try {
      const result = await dispatch(type, payload);
      reply({ __wb: 1, id, ok: true, result });
    } catch (e) {
      const error = toErrorBody(e);
      // Reply before side effects: a CONSENT_REQUIRED tears the port down.
      reply({ __wb: 1, id, ok: false, error });
      sideEffects(error, type, payload);
    }
  }

  opts.frame.addEventListener("load", onLoad);
  return { dispose, routeChanged, roomEvent };
}
