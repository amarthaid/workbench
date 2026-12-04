import { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import WebSocket from "ws";
import { config } from "../config";
import { hostname } from "node:os";
import { join } from "node:path";
import { readlink } from "node:fs/promises";
import {
  activeProfiles,
  spawnProfileChromium,
  cdpCall,
  userProfileDir,
  stopChromiumGracefully,
  profilesBaseDir,
  profileDirName,
  clearOwnDeadLock,
  thisLeaseName,
} from "./profile-chromium";
import { listReleaseRequests, withdrawRelease, volumeNow, reapStaleLeases, clockProbeName, type ReleaseRequest } from "./profile-lease";
import { CDP_ORIGIN } from "./cdp-origin";
import { trimProfileCaches } from "./profile-disk";
import { installBrowserNetGuard, type BrowserNetGuard } from "./agent-net-guard";
import { registerDebugPort, unregisterDebugPort } from "./browser-url";
import { startProxyAuth, filterCookies } from "./cookie";
import { configureDownloads, cancelDownloads, hasActiveDownload } from "./browser-downloads";
import { browserToolCallsInFlight } from "./browser-activity";
import { deviceKey, pulseFor, releasePulse, type PulseDevices, type PulseManager } from "../audio/pulse";
import type { CookieData, RawCookie } from "./cookie";

/**
 * Tab and process lifecycle, for subsystems that hang state off a tab (the
 * audio pipeline). An emitter rather than an import of those subsystems keeps
 * this module free of cycles.
 *   "tab-closed"   (userId, tabId)
 *   "session-exit" (userId)
 */
export const browserEvents = new EventEmitter();
browserEvents.setMaxListeners(50);

/** A throwing listener must not abort the teardown that emitted the event. */
function emitSafe(event: "tab-closed" | "session-exit", ...args: string[]): void {
  try { browserEvents.emit(event, ...args); }
  catch (e) { console.warn(`[browser] ${event} listener threw:`, (e as Error).message); }
}

// Persistent CDP client: one long-lived socket to a page target, many
// request/response commands multiplexed by auto-incrementing id.
export class CdpClient {
  private ws: WebSocket;
  private id = 0;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private gone = false;
  private onGone?: () => void;
  private listeners = new Map<string, Set<(p: Record<string, unknown>, sessionId?: string) => void>>();
  readonly ready: Promise<void>;

  constructor(wsUrl: string, onGone?: () => void) {
    this.onGone = onGone;
    this.ws = new WebSocket(wsUrl, { perMessageDeflate: false, origin: CDP_ORIGIN });
    this.ready = new Promise((resolve, reject) => {
      this.ws.on("open", () => {
        // Fire-and-forget enables; we don't await their replies.
        this.fire("Page.enable");
        this.fire("Runtime.enable");
        resolve();
      });
      this.ws.once("error", reject);
    });
    this.ws.on("message", (raw: WebSocket.RawData) => {
      let msg: {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message: string };
        method?: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (typeof msg.id !== "number") {
        // An event frame. Every CDP event used to be dropped on this line —
        // Browser.downloadProgress, Network.responseReceived, all of it — which
        // is why nothing could observe the browser, only command it.
        const set = msg.method ? this.listeners.get(msg.method) : undefined;
        if (set) {
          for (const fn of [...set]) {
            // One misbehaving listener must not take the socket down with it.
            try { fn(msg.params ?? {}, msg.sessionId); }
            catch (e) { console.warn(`[cdp] listener for ${msg.method} threw:`, e); }
          }
        }
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(`cdp: ${msg.error.message}`));
      else p.resolve(msg.result ?? {});
    });
    this.ws.on("error", () => this.handleGone());
    this.ws.on("close", () => this.handleGone());
  }

  private fire(method: string, params: Record<string, unknown> = {}): void {
    const id = ++this.id;
    try { this.ws.send(JSON.stringify({ id, method, params })); } catch { /* noop */ }
  }

  private drainPending(err: Error): void {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
  }

  /**
   * Subscribe to a CDP event. Returns an unsubscribe, which callers must use —
   * a long-lived warm session would otherwise accumulate one handler per
   * download.
   */
  on(method: string, fn: (p: Record<string, unknown>, sessionId?: string) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) { set = new Set(); this.listeners.set(method, set); }
    set.add(fn);
    return () => {
      const current = this.listeners.get(method);
      if (!current) return;
      current.delete(fn);
      if (current.size === 0) this.listeners.delete(method);
    };
  }

  private handleGone(): void {
    if (this.gone) return;
    this.gone = true;
    this.drainPending(new Error("cdp socket closed"));
    // Listeners go too. A waiter subscribed to Browser.downloadProgress has no
    // command in flight, so drainPending cannot reach it and the 10s command
    // timeout does not apply — without this it would hang until its own.
    this.listeners.clear();
    try { this.ws.close(); } catch { /* noop */ }
    this.onGone?.();
  }

  /** `sessionId` addresses a child target attached with flatten (Target.setAutoAttach). */
  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`cdp ${method} timed out`));
      }, 10000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params })); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e instanceof Error ? e : new Error(String(e))); }
    });
  }

  close(): void {
    if (this.gone) return;
    this.gone = true;
    this.drainPending(new Error("cdp client closed"));
    try { this.ws.close(); } catch { /* noop */ }
  }
}

/** What the CDP action helpers need: one page-level client and its last screenshot hash. */
export interface PageHandle {
  cdp: CdpClient;
  lastShotHash?: string;
}

export interface Tab extends PageHandle {
  id: string;
  lastActivity: number;
  createdAt: number;
}

function pageWsUrl(remotePort: number, targetId: string): string {
  return `ws://127.0.0.1:${remotePort}/devtools/page/${targetId}`;
}

async function attachTab(
  s: WarmSession,
  targetId: string,
  wsUrl: string,
  map: Map<string, Tab> = s.tabs
): Promise<Tab> {
  const cdp = new CdpClient(wsUrl, () => {
    // Only this tab is gone. Never tear the session down from here: chromium
    // is still up and the other tabs are still driveable.
    const cur = map.get(targetId);
    if (cur && cur.cdp === cdp) {
      map.delete(targetId);
      if (map === s.tabs) emitSafe("tab-closed", s.userId, targetId);
    }
  });
  await cdp.ready;
  const now = Date.now();
  const tab: Tab = { id: targetId, cdp, lastActivity: now, createdAt: now };
  map.set(targetId, tab);
  return tab;
}

export interface WarmSession {
  proc: ChildProcess;
  remotePort: number;
  cdpPageWsUrl: string;
  cdpBrowserWsUrl: string;
  userId: string;
  lastActivity: number;
  /**
   * Page targets this session drives, keyed by chromium targetId. The agent's
   * `session_id` is one of these keys. `defaultTabId` is the page chromium
   * opened at spawn; the live view dials it (`cdpPageWsUrl`) and pre-upgrade
   * agents holding the old routing key are mapped onto it.
   */
  tabs: Map<string, Tab>;
  /**
   * Tabs the server drives for itself (an auto-reconnect recipe delivering a
   * vault credential). Never in `tabs`: no browser_* tool can resolve, list,
   * close or adopt one, and the live view never lands on one. An agent with
   * main-world evaluate on that page could otherwise listen for the input
   * event that carries the credential.
   */
  privateTabs: Map<string, Tab>;
  /**
   * Private opens in flight. Between Target.createTarget and the target id
   * landing in `privateIds` the new page is in no map, so enumerators hide
   * every unregistered page while this is non-zero.
   */
  pendingPrivateOpens: number;
  /**
   * Every target id this chromium ever opened privately. Added in the same
   * continuation that receives Target.createTarget's reply; never removed
   * while this chromium lives (a tombstone), so a late Target.getTargets
   * answer listing a dying private target still hides it. Chromium target ids
   * are unique per browser, so a tombstone can never hide a later public tab.
   * Dies with the session: a restarted chromium starts from an empty set.
   */
  privateIds: Set<string>;
  /** Private ids already closed through closePrivateTab, so a second close is a no-op. */
  closedPrivate: Set<string>;
  defaultTabId: string;
  /**
   * Tabs whose target is being created right now. openTab reserves its slot
   * here before its first await: the size check and the map insert are
   * separated by three round trips, so without a synchronous reservation N
   * concurrent calls all pass a check that only one of them should.
   */
  pendingOpens: number;
  authWs?: WebSocket;
  /**
   * Second client, on the BROWSER target rather than the page target.
   * Browser.setDownloadBehavior and the Browser.download* events live there,
   * and the page-level equivalents are deprecated. Lazy: a session that never
   * downloads should not pay for a second socket.
   */
  browserCdp?: CdpClient;
  /**
   * Network guard on the browser client (agent-net-guard.ts): every target
   * but the private recipe tabs fails its requests to loopback. Installed
   * before the session is handed out.
   */
  netGuard?: BrowserNetGuard;
  /** In-flight browserClient() promise, so concurrent callers share one socket. */
  browserCdpStarting?: Promise<CdpClient>;
  /**
   * Memoized download-routing setup. Started in the background at session
   * creation so opening a browser never waits on a second socket, and awaited
   * by anything that actually needs a download to land in the right place.
   */
  downloadRouting?: Promise<void>;
  /**
   * Virtual speaker/mic this chromium was spawned onto, when BROWSER_AUDIO_ENABLED.
   * `pm` is this user's own PulseAudio daemon. `epoch` is the generation of
   * THIS USER's daemon at spawn: a chromium from an older epoch is wired to a
   * dead daemon and must restart before audio works.
   */
  audio?: { key: string; pm: PulseManager; devices: PulseDevices; epoch: number };
  /** Closed to answer another server's release request: that server is about to start on this profile. */
  releasing?: boolean;
}

const warmSessions = new Map<string, WarmSession>();

/**
 * In-flight cold starts, keyed by user. A chromium spawn takes seconds, and
 * two agents calling browser_start at once is the normal case: without this
 * the second caller sees the profile already claimed and throws
 * BROWSER_SESSION_BUSY. The activeProfiles guard stays for the cross-process
 * case it was written for.
 */
const startingSessions = new Map<string, Promise<WarmSession>>();

export function ensureSession(userId: string): Promise<WarmSession> {
  const existing = warmSessions.get(userId);
  if (existing) { existing.lastActivity = Date.now(); return Promise.resolve(existing); }

  const inFlight = startingSessions.get(userId);
  if (inFlight) return inFlight;

  const started = startSession(userId).finally(() => {
    startingSessions.delete(userId);
  });
  startingSessions.set(userId, started);
  return started;
}

// Set by closeAllBrowserSessions: a draining process starts no new chromium.
let shuttingDown = false;

const SHUTTING_DOWN_MESSAGE = "BROWSER_SHUTTING_DOWN: this server is shutting down; retry";
const shuttingDownError = (): Error | null => (shuttingDown ? new Error(SHUTTING_DOWN_MESSAGE) : null);

/** How long a chromium closed outside shutdown (idle reap, release request) gets to exit by itself. */
export const BROWSER_STOP_GRACE_MS = 5_000;

/**
 * Chromium being closed right now, by user. A close is graceful and takes up
 * to BROWSER_STOP_GRACE_MS; a new session for the same user waits for it, or
 * it would find the old browser's lock still in place.
 */
const closingSessions = new Map<string, Promise<unknown>>();

async function startSession(userId: string): Promise<WarmSession> {
  if (shuttingDown) throw new Error(SHUTTING_DOWN_MESSAGE);
  const closing = closingSessions.get(userId);
  if (closing) {
    await closing.catch(() => undefined);
    if (shuttingDown) throw new Error(SHUTTING_DOWN_MESSAGE);
  }
  if (activeProfiles.has(userId)) {
    throw new Error("BROWSER_SESSION_BUSY: a browser session is already active for this user");
  }
  activeProfiles.add(userId);
  let audio: WarmSession["audio"];
  try {
    // Devices must exist before spawn: chromium reads PULSE_SINK/PULSE_SOURCE
    // once, at startup. A failure here costs the user audio, not the browser.
    if (config.BROWSER_AUDIO_ENABLED) {
      const key = deviceKey(userId);
      const pm = pulseFor(key);
      try {
        const devices = await pm.createDevices(key);
        audio = { key, pm, devices, epoch: pm.epoch };
      } catch (e) {
        console.warn(`[browser] audio devices unavailable:`, (e as Error).message);
        void releasePulse(key, pm).catch(() => undefined);
      }
    }
    const spawned = await spawnProfileChromium(
      userId,
      audio
        ? {
            env: { ...audio.pm.clientEnv(), PULSE_SINK: audio.devices.sink, PULSE_SOURCE: audio.devices.source },
            extraArgs: ["--autoplay-policy=no-user-gesture-required"],
            aborted: shuttingDownError,
          }
        : { aborted: shuttingDownError }
    );
    const proxyUser = process.env.CAPTURE_PROXY_USERNAME;
    const proxyPass = process.env.CAPTURE_PROXY_PASSWORD;
    const authWs =
      process.env.CAPTURE_PROXY && proxyUser && proxyPass
        ? startProxyAuth(spawned.cdpBrowserWsUrl, proxyUser, proxyPass)
        : undefined;
    const session: WarmSession = {
      proc: spawned.proc,
      remotePort: spawned.remotePort,
      cdpPageWsUrl: spawned.cdpPageWsUrl,
      cdpBrowserWsUrl: spawned.cdpBrowserWsUrl,
      userId,
      lastActivity: Date.now(),
      tabs: new Map(),
      privateTabs: new Map(),
      defaultTabId: spawned.cdpPageTargetId,
      pendingOpens: 0,
      pendingPrivateOpens: 0,
      privateIds: new Set(),
      closedPrivate: new Set(),
      authWs,
      audio,
    };
    // Refused to agent tabs even if BROWSER_LOOPBACK_ALLOW_PORTS lists it.
    registerDebugPort(spawned.remotePort);
    spawned.proc.on("exit", () => unregisterDebugPort(spawned.remotePort));
    try {
      const browser = await browserClient(session);
      session.netGuard = await installBrowserNetGuard(browser, {
        isPrivate: (id) => session.privateIds.has(id),
        markPrivate: (id) => { session.privateIds.add(id); },
      }, { suppressPasskeys: config.BROWSER_DISABLE_PASSKEYS });
    } catch (e) {
      // No guard, no browser: an agent tab must never run unguarded.
      await stopChromiumGracefully(spawned.proc, { graceMs: BROWSER_STOP_GRACE_MS });
      throw e;
    }
    await attachTab(session, spawned.cdpPageTargetId, spawned.cdpPageWsUrl);
    if (shuttingDown) {
      // Shutdown began while this spawn was in flight. closeAllBrowserSessions
      // has already taken its list, so nobody else would close this one.
      for (const t of session.tabs.values()) { try { t.cdp.close(); } catch { /* noop */ } }
      try { session.authWs?.close(); } catch { /* noop */ }
      const browser = session.browserCdp;
      await stopChromiumGracefully(spawned.proc, {
        graceMs: BROWSER_STOP_GRACE_MS,
        browserClose: browser ? () => browser.send("Browser.close") : undefined,
      });
      try { browser?.close(); } catch { /* noop */ }
      throw new Error(SHUTTING_DOWN_MESSAGE);
    }
    warmSessions.set(userId, session);
    // Kick off download routing, but do not block on it: opening a browser
    // must not wait on a second socket, and must not hang if that socket never
    // comes up. Anything that needs a download to land calls
    // ensureDownloadRouting and awaits the same promise.
    void ensureDownloadRouting(session).catch(() => undefined);
    spawned.proc.on("exit", () => {
      // This exit may be stale: closeBrowserSession already cleared the maps and
      // the user may have started a newer chromium before this one's exit event
      // fired. Process-scoped state (maps, downloads, session-exit, profile
      // caches) is only touched when no newer session owns it.
      const cur = warmSessions.get(userId);
      const own = cur === session;
      const newer = !own && (cur !== undefined || activeProfiles.has(userId));
      if (own) {
        activeProfiles.delete(userId);
        warmSessions.delete(userId);
        cancelDownloads(userId);
      }
      for (const t of [...session.tabs.values(), ...session.privateTabs.values()]) { try { t.cdp.close(); } catch { /* noop */ } }
      session.tabs.clear();
      session.privateTabs.clear();
      session.privateIds.clear();
      session.closedPrivate.clear();
      try { session.browserCdp?.close(); } catch { /* noop */ }
      try { session.authWs?.close(); } catch { /* noop */ }
      // Releases the whole per-user daemon; its devices die with it. Guarded by
      // manager identity so a stale exit cannot shut down a newer daemon.
      if (session.audio) void releasePulse(session.audio.key, session.audio.pm).catch(() => undefined);
      // closeBrowserSession already emitted for a session it closed itself.
      if (own && !newer) emitSafe("session-exit", userId);
      if (newer) return;
      // The profile outlives the process on purpose — that's what keeps the user
      // logged in. Its caches don't: reclaim them here so disk cost tracks the
      // number of users, not the number of sessions they've ever run. Hooked on
      // exit rather than in closeBrowserSession so a crashed or reaped chromium
      // is cleaned up the same way. Fire-and-forget; skipped when a newer
      // chromium may be using this profile right now: one here (above), or one
      // on another server (a release request we answered, or a lock that is
      // not this chromium's own leftover).
      void trimUnlessTaken(userId, session, spawned.proc.pid).catch(() => undefined);
    });
    return session;
  } catch (e) {
    activeProfiles.delete(userId);
    if (audio) void releasePulse(audio.key, audio.pm).catch(() => undefined);
    throw e;
  }
}

/**
 * Trim a closed chromium's profile caches, unless another chromium may be on
 * that profile already. A close that answered a release request means
 * another server is spawning there; a SingletonLock that is back and does
 * not name this chromium means someone started (it may be a host whose lease
 * we cannot see yet). Deleting caches under a running chromium corrupts them.
 */
async function trimUnlessTaken(userId: string, session: WarmSession, pid: number | undefined): Promise<void> {
  if (session.releasing) return;
  const dir = userProfileDir(userId);
  try {
    const target = await readlink(join(dir, "SingletonLock"));
    if (target !== `${hostname()}-${pid}`) return;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // No lock: free to trim. A lock we cannot read: leave the caches alone.
    if (code !== "ENOENT") return;
  }
  await trimProfileCaches(dir);
}

/**
 * Point this session's downloads at its owner's workspace, once.
 *
 * Memoized on the session: every caller awaits the same promise, so arming a
 * download is cheap after the first and correct on the first.
 */
export function ensureDownloadRouting(s: WarmSession): Promise<void> {
  if (!s.downloadRouting) {
    s.downloadRouting = (async () => {
      const client = await browserClient(s);
      await configureDownloads(s.userId, client);
    })().catch((e) => {
      // Let a later attempt retry rather than caching the failure forever.
      s.downloadRouting = undefined;
      console.warn(`[browser] download routing unavailable for ${s.userId}:`, e);
      throw e;
    });
  }
  return s.downloadRouting;
}

/**
 * The browser-target client, created on first use and cached on the session.
 *
 * Single-flight: the in-flight promise is memoized on the session, so N
 * concurrent callers share one socket instead of opening N and dropping N-1
 * on the floor (nothing would ever close them).
 */
export function browserClient(s: WarmSession): Promise<CdpClient> {
  if (s.browserCdp) return Promise.resolve(s.browserCdp);
  if (!s.browserCdpStarting) {
    s.browserCdpStarting = (async () => {
      // The browser socket carries the agent-tab network guard; if it drops
      // unexpectedly the guard is gone, so the browser goes with it (fail closed).
      const client = new CdpClient(s.cdpBrowserWsUrl, () => {
        if (s.netGuard) { try { s.proc.kill(); } catch { /* already gone */ } }
      });
      await client.ready;
      s.browserCdp = client;
      return client;
    })()
      .catch((e) => {
        // Let a later attempt retry rather than caching the failure forever.
        s.browserCdpStarting = undefined;
        throw e;
      })
      .finally(() => {
        s.browserCdpStarting = undefined;
      });
  }
  return s.browserCdpStarting;
}

export function touch(userId: string): void {
  const s = warmSessions.get(userId);
  if (s) s.lastActivity = Date.now();
}

export function getWarmSession(userId: string): WarmSession | undefined {
  return warmSessions.get(userId);
}

export function getTab(userId: string, tabId: string): Tab | undefined {
  const s = warmSessions.get(userId);
  if (!s || s.privateIds.has(tabId)) return undefined;
  return s.tabs.get(tabId);
}

/** True when `targetId` was opened privately in this user's current chromium. */
export function isPrivateTarget(userId: string, targetId: string): boolean {
  return warmSessions.get(userId)?.privateIds.has(targetId) ?? false;
}

type TargetInfo = { targetId?: unknown; type?: unknown };

/**
 * Whether an agent or the live view may see this target. Fails closed: a
 * target that is not a well-formed page, is private, or arrives while a
 * private open is in flight (it may be the one being opened, not yet marked)
 * is hidden, and so is anything the check itself cannot decide.
 */
function visiblePage(s: WarmSession, t: TargetInfo): boolean {
  try {
    if (t.type !== "page" || typeof t.targetId !== "string" || !t.targetId) return false;
    if (s.privateIds.has(t.targetId)) return false;
    // Any non-zero count, including a counter that went negative.
    if (s.pendingPrivateOpens !== 0 && !s.tabs.has(t.targetId)) return false;
    return true;
  } catch {
    return false;
  }
}

export function touchTab(userId: string, tabId: string): void {
  const s = warmSessions.get(userId);
  if (!s) return;
  const now = Date.now();
  s.lastActivity = now;
  const t = s.tabs.get(tabId);
  if (t) t.lastActivity = now;
}

export type OpenTabResult =
  | { ok: true; tab: Tab }
  | { ok: false; error: "BROWSER_TAB_LIMIT"; limit: number };

/** Open a fresh about:blank tab in this user's chromium and register it. */
export function openTab(userId: string): Promise<OpenTabResult> {
  return openTabIn(userId, false);
}

/**
 * Open a tab only the server can drive. It is kept out of `tabs`, so getTab,
 * listTabs, closeTab and defaultTab never see it. Close it with closePrivateTab.
 */
export function openPrivateTab(userId: string): Promise<OpenTabResult> {
  return openTabIn(userId, true);
}

/** Close a tab opened by openPrivateTab. False when it is not one of this user's. */
export async function closePrivateTab(userId: string, tabId: string): Promise<boolean> {
  const s = warmSessions.get(userId);
  if (!s || !s.privateIds.has(tabId)) return false;
  const tab = s.privateTabs.get(tabId);
  if (!tab && s.closedPrivate.has(tabId)) return false; // already closed
  s.privateTabs.delete(tabId);
  s.closedPrivate.add(tabId);
  try { tab?.cdp.close(); } catch { /* noop */ }
  try {
    const browser = await browserClient(s);
    await browser.send("Target.closeTarget", { targetId: tabId });
  } catch { /* target already gone */ }
  // The id stays in privateIds: see WarmSession.privateIds.
  return true;
}

async function openTabIn(userId: string, isPrivate: boolean): Promise<OpenTabResult> {
  const s = await ensureSession(userId);
  const limit = config.BROWSER_TAB_LIMIT;
  if (s.tabs.size + s.privateTabs.size + s.pendingOpens >= limit) return { ok: false, error: "BROWSER_TAB_LIMIT", limit };
  s.pendingOpens += 1;
  // Reserved before the target exists, so no enumerator can see it unmarked.
  if (isPrivate) s.pendingPrivateOpens += 1;
  let created: string | undefined;
  try {
    const browser = await browserClient(s);
    // background: true — a foreground-created target backgrounds the default
    // tab, and chromium stops delivering Page.screencastFrame for a
    // backgrounded target, which freezes the portal live view.
    const { targetId } = (await browser.send("Target.createTarget", {
      url: "about:blank",
      background: true,
    })) as { targetId: string };
    created = targetId;
    if (isPrivate) {
      s.privateIds.add(targetId); // same continuation as the reply
      // The guard may have attached before it could know: stop intercepting.
      await s.netGuard?.release(targetId);
    }
    const tab = await attachTab(s, targetId, pageWsUrl(s.remotePort, targetId), isPrivate ? s.privateTabs : s.tabs);
    s.lastActivity = Date.now();
    return { ok: true, tab };
  } catch (e) {
    // A private target we could not attach to must not outlive the failure.
    if (isPrivate && created) await closePrivateTab(userId, created).catch(() => false);
    throw e;
  } finally {
    s.pendingOpens -= 1;
    if (isPrivate) s.pendingPrivateOpens -= 1;
  }
}

/**
 * The default tab, ensuring the session. If the default was closed, adopt the
 * first live page target (or create one) so the live view and compat callers
 * always have somewhere to land.
 */
export async function defaultTab(userId: string): Promise<Tab> {
  const s = await ensureSession(userId);
  const existing = s.tabs.get(s.defaultTabId);
  if (existing) return existing;
  const browser = await browserClient(s);
  const { targetInfos } = (await browser.send("Target.getTargets")) as {
    targetInfos?: Array<{ targetId: string; type: string }>;
  };
  // Never adopt a private (server-driven) tab: it would become the agent's
  // compat default and the live view's target.
  const pages = (targetInfos ?? []).filter((t) => visiblePage(s, t));
  // Prefer a page nothing is driving yet, so adopting a default does not hand
  // the live view a tab an agent is already working in.
  let targetId = (pages.find((t) => !s.tabs.has(t.targetId)) ?? pages[0])?.targetId;
  if (!targetId) {
    targetId = ((await browser.send("Target.createTarget", { url: "about:blank" })) as { targetId: string }).targetId;
  }
  const tab = s.tabs.get(targetId) ?? (await attachTab(s, targetId, pageWsUrl(s.remotePort, targetId)));
  s.defaultTabId = targetId;
  s.cdpPageWsUrl = pageWsUrl(s.remotePort, targetId);
  return tab;
}

/** Close one tab. False when it is not a tab of this user's session. */
export async function closeTab(userId: string, tabId: string): Promise<boolean> {
  const s = warmSessions.get(userId);
  const tab = s?.privateIds.has(tabId) ? undefined : s?.tabs.get(tabId);
  if (!s || !tab) return false;
  s.tabs.delete(tabId);
  try { tab.cdp.close(); } catch { /* noop */ }
  emitSafe("tab-closed", userId, tabId);
  try {
    const browser = await browserClient(s);
    await browser.send("Target.closeTarget", { targetId: tabId });
  } catch { /* target already gone */ }
  s.lastActivity = Date.now();
  return true;
}

export interface TabInfo { id: string; url: string; title: string; active: boolean }

/** Every page target in the user's chromium; `active` = driveable through a registered tab. */
export async function listTabs(userId: string): Promise<TabInfo[]> {
  const s = await ensureSession(userId);
  const browser = await browserClient(s);
  const { targetInfos } = (await browser.send("Target.getTargets")) as {
    targetInfos?: Array<{ targetId: string; type: string; url: string; title: string }>;
  };
  return (targetInfos ?? [])
    .filter((t) => visiblePage(s, t))
    .map((t) => ({ id: t.targetId, url: t.url, title: t.title, active: s.tabs.has(t.targetId) }));
}

// Read the user's live browser cookies, scoped to an integration's domains.
// A pure read over the existing session's browser-level CDP endpoint — does not
// store and does not tear the session down. Throws if the user has no session.
export async function captureLiveCookies(
  userId: string,
  targetDomain: string,
  cookieDomains: string[] = []
): Promise<CookieData> {
  const session = warmSessions.get(userId);
  if (!session) throw new Error("No browser session for user");
  const result = (await cdpCall(session.cdpBrowserWsUrl, "Storage.getCookies", {})) as {
    cookies: RawCookie[];
  };
  return {
    domain: targetDomain,
    cookies: filterCookies(result.cookies, [targetDomain, ...cookieDomains]),
    capturedAt: Math.floor(Date.now() / 1000),
  };
}

/**
 * The URL the live view's tab (the user's default tab) is on now, or null when
 * there is no session or it cannot be read. A read only: starts nothing.
 */
export async function liveTabUrl(userId: string): Promise<string | null> {
  const s = warmSessions.get(userId);
  if (!s?.defaultTabId) return null;
  try {
    const browser = await browserClient(s);
    const { targetInfo } = (await browser.send("Target.getTargetInfo", { targetId: s.defaultTabId })) as {
      targetInfo?: { url?: string };
    };
    return targetInfo?.url || null;
  } catch {
    return null;
  }
}

/** Drop the session from every map and close its sockets; the process is the caller's to stop. */
function detachSession(userId: string, s: WarmSession): void {
  warmSessions.delete(userId);
  activeProfiles.delete(userId);
  cancelDownloads(userId);
  for (const t of [...s.tabs.values(), ...s.privateTabs.values()]) { try { t.cdp.close(); } catch { /* noop */ } }
  s.tabs.clear();
  s.privateTabs.clear();
  s.privateIds.clear();
  s.closedPrivate.clear();
  try { s.authWs?.close(); } catch { /* noop */ }
}

/**
 * Close a user's chromium gracefully: CDP Browser.close (SIGTERM as fallback),
 * SIGKILL only after graceMs. A SIGKILLed chromium leaves its SingletonLock on
 * the shared profile volume, naming this live host, and no other host may
 * delete it. Resolves once the process is gone.
 */
export async function closeBrowserSession(userId: string, graceMs = BROWSER_STOP_GRACE_MS): Promise<void> {
  const s = warmSessions.get(userId);
  if (!s) return;
  detachSession(userId, s);
  // Release now, not on proc exit: a re-spawn before that exit must get a
  // fresh manager, and the stale exit handler is guarded by `pm` identity.
  if (s.audio) void releasePulse(s.audio.key, s.audio.pm).catch(() => undefined);
  const browser = s.browserCdp;
  const stopping = stopChromiumGracefully(s.proc, {
    graceMs,
    browserClose: browser ? () => browser.send("Browser.close") : undefined,
  }).finally(() => {
    try { browser?.close(); } catch { /* noop */ }
    if (closingSessions.get(userId) === stopping) closingSessions.delete(userId);
  });
  closingSessions.set(userId, stopping);
  // The process exit handler emits again; listeners must be idempotent.
  emitSafe("session-exit", userId);
  await stopping;
}

/**
 * Shutdown: close every chromium this process owns, gracefully, so each one
 * removes its own SingletonLock from the shared profile volume (a SIGKILLed
 * one leaves it behind). Starts no new sessions after this is called. One
 * budget covers everything: spawns already in flight get at most half of it
 * (a spawn that lands after this started closes itself, see startSession;
 * one still pending when the wait ends gets a close chained onto it), then
 * each browser is asked to close and SIGKILLed if still running when the
 * budget is nearly spent, and the audio release is cut at what is left.
 * Returns how many had to be killed.
 */
export async function closeAllBrowserSessions(budgetMs: number): Promise<{ closed: number; killed: number }> {
  shuttingDown = true;
  const deadline = Date.now() + budgetMs;
  const left = () => Math.max(0, deadline - Date.now());
  const pending = [...startingSessions.values()];
  if (pending.length) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((r) => { timer = setTimeout(r, Math.floor(budgetMs / 2)); }),
    ]);
    clearTimeout(timer);
    // Belt and braces: whatever still lands gets closed the moment it does.
    for (const p of pending) {
      void p.then((s) => closeBrowserSession(s.userId, BROWSER_STOP_GRACE_MS), () => undefined);
    }
  }
  const all = [...warmSessions.entries()];
  // Keep a slice of the budget for the SIGKILL and the audio release.
  const reserve = Math.min(500, Math.floor(budgetMs / 10));
  const graceMs = Math.max(50, left() - reserve);
  const results = await Promise.all(
    all.map(async ([userId, s]) => {
      detachSession(userId, s);
      const browser = s.browserCdp;
      const how = await stopChromiumGracefully(s.proc, {
        graceMs,
        browserClose: browser ? () => browser.send("Browser.close") : undefined,
      });
      try { browser?.close(); } catch { /* noop */ }
      if (s.audio) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          releasePulse(s.audio.key, s.audio.pm).catch(() => undefined),
          new Promise((r) => { timer = setTimeout(r, Math.max(10, left())); }),
        ]);
        clearTimeout(timer);
      }
      emitSafe("session-exit", userId);
      return how;
    })
  );
  // Closes started before shutdown (idle reap, release requests) also hold locks.
  if (closingSessions.size) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...closingSessions.values()]),
      new Promise((r) => { timer = setTimeout(r, Math.max(10, left())); }),
    ]);
    clearTimeout(timer);
  }
  return { closed: all.length, killed: results.filter((r) => r === "killed").length };
}

/** Test seam. */
export function resetShutdownForTests(): void {
  shuttingDown = false;
}

export function reapIdleSessions(now = Date.now()): void {
  const cutoff = now - config.BROWSER_SESSION_TTL_SECONDS * 1000;
  for (const [userId, s] of warmSessions) {
    if (s.lastActivity < cutoff) void closeBrowserSession(userId).catch(() => undefined);
  }
}

// ─── Release requests ─────────────────────────────────────────────────────
// A process that needs a profile whose lock is held by a live owner drops a
// marker under <profiles>/.release/ (auth/profile-chromium.ts) and waits.
// The owner closes that chromium here, which removes the lock, and the
// requester spawns on it a moment later. See
// docs/findings/2026-12-04-graceful-shutdown-rolling-deploy.md.

/**
 * Slack on top of BROWSER_LOCK_WAIT_MS before a marker counts as abandoned. A
 * requester writes its marker once and withdraws it when it stops waiting,
 * at most BROWSER_LOCK_WAIT_MS later; one older than that plus this slack
 * belongs to a requester that died, and answering it would close a browser
 * nobody is waiting for.
 */
export const RELEASE_MARKER_SLACK_MS = 5_000;

/** How many browsers one watcher pass closes at the same time. */
export const RELEASE_CLOSE_CONCURRENCY = 8;

/**
 * Whether this module sees the user's browser in use right now: a browser_*
 * tool call in flight, a private tab open or opening (a reconnect recipe), or
 * a download whose bytes are still moving. The live view and audio are
 * checked by the caller (auth/browser-busy.ts), which can import them.
 */
export function isBrowserInUseHere(userId: string): boolean {
  if (browserToolCallsInFlight(userId) > 0) return true;
  const s = warmSessions.get(userId);
  if (s && (s.privateTabs.size > 0 || s.pendingPrivateOpens > 0)) return true;
  return hasActiveDownload(userId);
}

export interface ReleaseWatchOpts {
  /** True while this user's browser is in use (auth/browser-busy.ts): the request is not answered then. */
  isBusy?: (userId: string) => boolean;
  /** Test seams. */
  baseDir?: string;
  hostname?: string;
  /** The volume's clock (volumeNow), the clock that stamped the markers. */
  now?: number;
  maxAgeMs?: number;
  log?: (m: string) => void;
}

/** Run fn over items, at most `limit` at a time. */
async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item).catch(() => undefined);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * One pass over the release markers. Returns the users whose chromium was
 * closed.
 *
 * Marker ages are judged on the volume's clock: the marker's mtime (stamped
 * by the file server) against a probe file this process rewrites on the same
 * volume (volumeNow). The `at` the requester writes comes from its own
 * clock and is only informational. A marker older than BROWSER_LOCK_WAIT_MS
 * plus RELEASE_MARKER_SLACK_MS is deleted unanswered, whoever owns the
 * profile and whether or not the browser is busy: its requester stopped
 * waiting.
 *
 * A fresh marker for a profile whose chromium this process owns is answered
 * by closing it gracefully, unless the browser is in use (isBusy): then the
 * marker stays and the requester times out with a retryable error. Closes
 * run concurrently, RELEASE_CLOSE_CONCURRENCY at a time. A fresh marker for
 * a profile locked by this host but owned by nothing (a chromium that died
 * here) is answered by clearing that lock.
 */
export async function handleReleaseRequests(opts: ReleaseWatchOpts = {}): Promise<string[]> {
  const base = opts.baseDir ?? profilesBaseDir();
  const host = opts.hostname ?? hostname();
  const log = opts.log ?? ((m: string) => console.log(m));
  const released: string[] = [];
  const requests = await listReleaseRequests(base);
  if (!requests.length) return released;
  const now = opts.now ?? (await volumeNow(base, thisLeaseName(host)));
  const maxAge = opts.maxAgeMs ?? config.BROWSER_LOCK_WAIT_MS + RELEASE_MARKER_SLACK_MS;
  const stale = new Set(requests.filter((r) => now - r.mtimeMs > maxAge));
  if (stale.size) {
    await Promise.all([...stale].map((r) => withdrawRelease(base, r.dirName)));
    log(`[browser] dropped ${stale.size} abandoned release request(s) older than ${maxAge}ms`);
  }
  const byDir = new Map<string, string>();
  for (const userId of warmSessions.keys()) byDir.set(profileDirName(userId), userId);
  const starting = new Set([...activeProfiles, ...startingSessions.keys(), ...closingSessions.keys()].map(profileDirName));
  const toClose: { req: ReleaseRequest; userId: string }[] = [];
  for (const req of requests) {
    if (stale.has(req)) continue;
    const userId = byDir.get(req.dirName);
    if (userId) {
      if (opts.isBusy?.(userId)) continue; // the marker stays; answered once the browser is free, if the requester still waits
      toClose.push({ req, userId });
      continue;
    }
    if (starting.has(req.dirName)) continue;
    if (await clearOwnDeadLock(join(base, req.dirName), host).catch(() => false)) {
      log(`[browser] cleared a dead browser's profile lock another server asked for`);
      await withdrawRelease(base, req.dirName);
    }
  }
  await eachLimited(toClose, RELEASE_CLOSE_CONCURRENCY, async ({ req, userId }) => {
    log(`[browser] closing a browser another server (${req.host || "unknown"}) asked for`);
    const s = warmSessions.get(userId);
    if (s) s.releasing = true;
    await closeBrowserSession(userId).catch(() => undefined);
    await withdrawRelease(base, req.dirName);
    released.push(userId);
  });
  return released;
}

/** Lease files older than this many TTLs belong to hosts that are not coming back. */
export const STALE_LEASE_TTLS = 10;
/** Sweep stale leases once per this many watcher polls (about a minute). */
const LEASE_SWEEP_EVERY = 60;

/** Remove lease files of hosts dead for more than STALE_LEASE_TTLS lease TTLs. Bounded per call. */
export async function sweepStaleLeases(opts: { baseDir?: string; hostname?: string; now?: number } = {}): Promise<number> {
  const base = opts.baseDir ?? profilesBaseDir();
  const self = thisLeaseName(opts.hostname ?? hostname());
  const now = opts.now ?? (await volumeNow(base, self));
  return reapStaleLeases(base, {
    maxAgeMs: STALE_LEASE_TTLS * config.BROWSER_HOST_LEASE_TTL_MS,
    now,
    keep: [self, clockProbeName(self)],
  });
}

let releaseWatcher: NodeJS.Timeout | null = null;
export function startReleaseWatcher(opts: ReleaseWatchOpts & { intervalMs?: number } = {}): void {
  if (releaseWatcher) return;
  let running = false;
  let polls = 0;
  releaseWatcher = setInterval(() => {
    if (running || shuttingDown) return;
    running = true;
    const sweep = ++polls % LEASE_SWEEP_EVERY === 0;
    void handleReleaseRequests(opts)
      .then(() => (sweep ? sweepStaleLeases({ baseDir: opts.baseDir, hostname: opts.hostname }) : 0))
      .catch((e: unknown) => console.warn(`[browser] release watcher: ${(e as Error).message}`))
      .finally(() => { running = false; });
  }, opts.intervalMs ?? 1000);
  releaseWatcher.unref?.();
}

export function stopReleaseWatcher(): void {
  if (releaseWatcher) clearInterval(releaseWatcher);
  releaseWatcher = null;
}

let reaperStarted = false;
export function startBrowserReaper(): void {
  if (reaperStarted) return;
  reaperStarted = true;
  setInterval(() => reapIdleSessions(), 30_000).unref();
}

// ─── CDP action helpers ───────────────────────────────────────────────────
// Each takes a PageHandle (a tab) and speaks CDP through its page-level client.

export async function navigate(
  s: PageHandle,
  url: string
): Promise<{ url: string; title: string }> {
  await s.cdp.send("Page.navigate", { url });
  // Give the load a moment; Page.loadEventFired isn't awaited here to keep
  // the helper simple — a short settle covers most SPAs. (Follow-up: await
  // the load event.)
  await new Promise((r) => setTimeout(r, 800));
  const title = await pageTitle(s);
  return { url, title };
}

async function pageTitle(s: PageHandle): Promise<string> {
  try {
    const r = (await s.cdp.send("Runtime.evaluate", {
      expression: "document.title",
      returnByValue: true,
    })) as { result?: { value?: unknown } };
    const v = r.result?.value;
    return typeof v === "string" ? v : "";
  } catch {
    return "";
  }
}

export interface ShotOpts { format?: "jpeg" | "png"; quality?: number; maxWidth?: number }

export async function screenshot(
  s: PageHandle,
  opts: ShotOpts = {}
): Promise<{ _mcpImage: { data: string; mimeType: string } } | { unchanged: true }> {
  const format = opts.format ?? "jpeg";
  const quality = opts.quality ?? 60;
  const maxWidth = opts.maxWidth ?? 1000;

  const metrics = (await s.cdp.send("Page.getLayoutMetrics")) as {
    cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
    layoutViewport?: { clientWidth?: number; clientHeight?: number };
  };
  const vp = metrics.cssLayoutViewport ?? metrics.layoutViewport ?? {};
  const vw = vp.clientWidth ?? 1280;
  const vh = vp.clientHeight ?? 800;
  const scale = Math.min(1, maxWidth / vw);

  const params: Record<string, unknown> = { format, clip: { x: 0, y: 0, width: vw, height: vh, scale } };
  if (format === "jpeg") params.quality = quality;

  const r = (await s.cdp.send("Page.captureScreenshot", params)) as { data?: string };
  const data = r.data ?? "";
  const hash = createHash("sha256").update(data).digest("hex");
  if (hash === s.lastShotHash) return { unchanged: true };
  s.lastShotHash = hash;
  return { _mcpImage: { data, mimeType: format === "jpeg" ? "image/jpeg" : "image/png" } };
}

type MouseButton = "left" | "right" | "middle";
export async function click(s: PageHandle, x: number, y: number, button: MouseButton = "left"): Promise<void> {
  await s.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 1 });
  await s.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 1 });
}

export async function typeText(s: PageHandle, text: string): Promise<void> {
  await s.cdp.send("Input.insertText", { text });
}

// Minimal key map for the common driving keys. Chords like "ctrl+a" parse the
// trailing token as the key and the leading tokens as modifiers.
const MODIFIERS: Record<string, number> = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, shift: 8 };
const KEYS: Record<string, { keyCode: number; key: string; text?: string }> = {
  // Enter carries text "\r": a rawKeyDown has no keypress, and form implicit
  // submission runs on keypress, so a text-less Enter never submits a form.
  enter: { keyCode: 13, key: "Enter", text: "\r" },
  tab: { keyCode: 9, key: "Tab" },
  escape: { keyCode: 27, key: "Escape" },
  esc: { keyCode: 27, key: "Escape" },
  backspace: { keyCode: 8, key: "Backspace" },
  delete: { keyCode: 46, key: "Delete" },
  arrowup: { keyCode: 38, key: "ArrowUp" },
  arrowdown: { keyCode: 40, key: "ArrowDown" },
  arrowleft: { keyCode: 37, key: "ArrowLeft" },
  arrowright: { keyCode: 39, key: "ArrowRight" },
};

export async function pressKey(s: PageHandle, keys: string): Promise<void> {
  const parts = keys.split("+").map((p) => p.trim().toLowerCase()).filter(Boolean);
  let modifiers = 0;
  let last = "";
  for (const p of parts) {
    if (MODIFIERS[p] !== undefined) modifiers |= MODIFIERS[p];
    else last = p;
  }
  const mapped = KEYS[last];
  if (!mapped && last.length === 1 && modifiers === 0) {
    // Printable char: keyDown with text actually inserts it.
    await s.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: last, text: last, modifiers });
    await s.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: last, modifiers });
    return;
  }
  const base: Record<string, unknown> = mapped
    ? { windowsVirtualKeyCode: mapped.keyCode, key: mapped.key, modifiers }
    : { key: last, modifiers };
  const typed = mapped?.text !== undefined && modifiers === 0;
  await s.cdp.send("Input.dispatchKeyEvent", typed
    ? { type: "keyDown", ...base, text: mapped!.text, unmodifiedText: mapped!.text }
    : { type: "rawKeyDown", ...base });
  await s.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

type ScrollDir = "up" | "down" | "left" | "right";
export async function scroll(s: PageHandle, direction: ScrollDir, amount = 600): Promise<void> {
  const deltaX = direction === "left" ? -amount : direction === "right" ? amount : 0;
  const deltaY = direction === "up" ? -amount : direction === "down" ? amount : 0;
  await s.cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 640, y: 400, deltaX, deltaY });
}

export async function readText(s: PageHandle, maxChars = 20000): Promise<{ text: string; truncated: boolean }> {
  const r = (await s.cdp.send("Runtime.evaluate", {
    expression: "document.body.innerText",
    returnByValue: true,
  })) as { result?: { value?: unknown } };
  const full = typeof r.result?.value === "string" ? r.result.value : "";
  const truncated = full.length > maxChars;
  return { text: truncated ? full.slice(0, maxChars) : full, truncated };
}

// Bound on the serialized value handed back from evaluate. Past it the
// answer is an error, not a truncated value: a sliced JSON string is not
// JSON, and a sliced outerHTML is exactly the kind of thing that parses
// and misleads.
export const EVALUATE_MAX_CHARS = 100_000;

export interface EvaluateOpts { awaitPromise?: boolean; timeoutMs?: number }

export type EvaluateResult =
  | { value: unknown; type: string }
  | { error: "EVALUATION_FAILED"; detail: string }
  | { error: "RESULT_TOO_LARGE"; chars: number; max: number };

// Run JavaScript in the page and return its value — the Playwright
// `page.evaluate` shape. returnByValue means DOM nodes and functions come
// back as {} rather than a handle; return a plain value from the expression.
export async function evaluate(
  s: PageHandle,
  expression: string,
  opts: EvaluateOpts = {}
): Promise<EvaluateResult> {
  const r = (await s.cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: opts.awaitPromise ?? true,
    userGesture: true,
    ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
  })) as {
    result?: { type?: string; value?: unknown; description?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  };
  if (r.exceptionDetails) {
    const detail = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "evaluation threw";
    return { error: "EVALUATION_FAILED", detail };
  }
  const value = r.result?.value;
  const chars = value === undefined ? 0 : JSON.stringify(value).length;
  if (chars > EVALUATE_MAX_CHARS) return { error: "RESULT_TOO_LARGE", chars, max: EVALUATE_MAX_CHARS };
  return { value, type: r.result?.type ?? "undefined" };
}
