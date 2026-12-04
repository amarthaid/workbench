import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { spawnMock, cdpCallMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  cdpCallMock: vi.fn(),
}));
const { proxyAuthMock } = vi.hoisted(() => ({ proxyAuthMock: vi.fn(() => ({ close: vi.fn() })) }));
/** Every url a fake CdpClient socket was opened on, so tests can count sockets. */
const { wsUrls } = vi.hoisted(() => ({ wsUrls: [] as string[] }));
/** Called when a fake socket carries CDP Browser.close: real chromium then exits by itself. */
const { cdpHooks } = vi.hoisted(() => ({ cdpHooks: { browserClose: null as null | (() => void) } }));

vi.mock("../src/auth/profile-chromium", async () => {
  const real = await vi.importActual<typeof import("../src/auth/profile-chromium")>(
    "../src/auth/profile-chromium"
  );
  return {
    ...real,
    activeProfiles: new Set<string>(),
    spawnProfileChromium: spawnMock,
    cdpCall: cdpCallMock,
  };
});

const { trimMock } = vi.hoisted(() => ({ trimMock: vi.fn(async () => undefined) }));
vi.mock("../src/auth/profile-disk", async () => {
  const real = await vi.importActual<typeof import("../src/auth/profile-disk")>("../src/auth/profile-disk");
  return { ...real, trimProfileCaches: trimMock };
});

vi.mock("../src/auth/cookie", async () => {
  const real = await vi.importActual<typeof import("../src/auth/cookie")>("../src/auth/cookie");
  return { ...real, startProxyAuth: proxyAuthMock };
});

// CdpClient opens a `ws`; emit "open" so its `ready` promise resolves. Enables
// are fire-and-forget so no reply frame is needed.
vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeWebSocket extends EventEmitter {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn(function (this: any, raw: string) {
      // Answer every command so awaited sends (the debug-port block on agent
      // tabs) resolve; fire-and-forget enables just get an unread reply.
      try {
        const m = JSON.parse(raw);
        if (m.method === "Browser.close") cdpHooks.browserClose?.();
        if (typeof m.id === "number") setImmediate(() => this.emit("message", JSON.stringify({ id: m.id, result: {} })));
      } catch { /* not JSON */ }
    });
    close = vi.fn(() => { this.readyState = 3; });
    constructor(url: string) {
      super();
      wsUrls.push(url);
      setImmediate(() => this.emit("open"));
    }
  }
  return { default: FakeWebSocket, WebSocket: FakeWebSocket };
});

import {
  ensureSession,
  getWarmSession,
  closeBrowserSession,
  reapIdleSessions,
  captureLiveCookies,
  openTab,
  getTab,
  defaultTab,
  closeTab,
  listTabs,
  touchTab,
  browserClient,
  closeAllBrowserSessions,
  resetShutdownForTests,
  handleReleaseRequests,
  isBrowserInUseHere,
  sweepStaleLeases,
} from "../src/auth/browser-session";
import { requestRelease, listReleaseRequests, RELEASE_DIR, HOSTS_DIR, touchLease } from "../src/auth/profile-lease";
import { _test as downloadsTest } from "../src/auth/browser-downloads";
import { trackBrowserToolCall } from "../src/auth/browser-activity";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, lstatSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WarmSession } from "../src/auth/browser-session";
import { activeProfiles, userProfileDir } from "../src/auth/profile-chromium";

function fakeProc() {
  const { EventEmitter } = require("node:events");
  const p = new EventEmitter();
  p.kill = vi.fn();
  return p;
}

beforeEach(() => {
  spawnMock.mockReset();
  spawnMock.mockResolvedValue({
    proc: fakeProc(),
    remotePort: 9999,
    cdpBrowserWsUrl: "ws://127.0.0.1:9999/browser",
    cdpPageWsUrl: "ws://127.0.0.1:9999/page",
    cdpPageTargetId: "T0",
  });
  activeProfiles.clear();
  wsUrls.length = 0;
  cdpHooks.browserClose = null;
});

describe("closeAllBrowserSessions (shutdown)", () => {
  function liveProc(exitAfterMs: number | null) {
    const { EventEmitter } = require("node:events");
    const p = new EventEmitter();
    p.exitCode = null;
    p.signalCode = null;
    p.kill = vi.fn((sig: string) => {
      if (sig === "SIGKILL") { p.signalCode = "SIGKILL"; p.emit("exit", null, "SIGKILL"); }
      return true;
    });
    if (exitAfterMs !== null) {
      // Chromium exits by itself once Browser.close lands, removing its lock.
      p.once("asked", () => setTimeout(() => { p.exitCode = 0; p.emit("exit", 0, null); }, exitAfterMs));
    }
    return p;
  }
  function spawnWith(proc: unknown) {
    spawnMock.mockResolvedValueOnce({
      proc,
      remotePort: 9999,
      cdpBrowserWsUrl: "ws://127.0.0.1:9999/browser",
      cdpPageWsUrl: "ws://127.0.0.1:9999/page",
      cdpPageTargetId: "T0",
    });
  }
  afterEach(() => resetShutdownForTests());

  it("closes every owned chromium over CDP without SIGKILL and releases the profile", async () => {
    const pa = liveProc(5);
    const pb = liveProc(5);
    spawnWith(pa);
    const a = await ensureSession("u-sd-a");
    spawnWith(pb);
    const b = await ensureSession("u-sd-b");
    for (const [s, p] of [[a, pa], [b, pb]] as const) {
      const send = s.browserCdp!.send.bind(s.browserCdp!);
      vi.spyOn(s.browserCdp!, "send").mockImplementation(async (method: string, ...rest: unknown[]) => {
        if (method === "Browser.close") p.emit("asked");
        return send(method, ...(rest as [Record<string, unknown>?, string?]));
      });
    }

    await expect(closeAllBrowserSessions(1000)).resolves.toEqual({ closed: 2, killed: 0 });

    for (const [s, p] of [[a, pa], [b, pb]] as const) {
      expect(s.browserCdp!.send).toHaveBeenCalledWith("Browser.close");
      expect(p.kill).not.toHaveBeenCalledWith("SIGKILL");
    }
    expect(getWarmSession("u-sd-a")).toBeUndefined();
    expect(getWarmSession("u-sd-b")).toBeUndefined();
    expect(activeProfiles.size).toBe(0);
  });

  it("SIGKILLs a chromium that does not exit within the grace period", async () => {
    const p = liveProc(null);
    spawnWith(p);
    await ensureSession("u-sd-stuck");
    await expect(closeAllBrowserSessions(50)).resolves.toEqual({ closed: 1, killed: 1 });
    expect(p.kill).toHaveBeenLastCalledWith("SIGKILL");
    expect(activeProfiles.has("u-sd-stuck")).toBe(false);
  });

  it("gives a spawn still in flight at most half the budget, then closes it the moment it lands", async () => {
    const p = exitingProc();
    let land!: () => void;
    spawnMock.mockImplementationOnce(() => new Promise((resolve) => {
      land = () => resolve({
        proc: p, remotePort: 9999, cdpBrowserWsUrl: "ws://127.0.0.1:9999/browser",
        cdpPageWsUrl: "ws://127.0.0.1:9999/page", cdpPageTargetId: "T0",
      });
    }));
    const starting = ensureSession("u-sd-inflight");
    await vi.waitFor(() => expect(typeof land).toBe("function"));
    const t0 = Date.now();
    await expect(closeAllBrowserSessions(100)).resolves.toEqual({ closed: 0, killed: 0 });
    expect(Date.now() - t0).toBeLessThan(400);
    // The spawn was told about the shutdown, for its lock wait and before exec.
    const opts = spawnMock.mock.calls.at(-1)![1] as { aborted: () => Error | null };
    expect(opts.aborted()?.message).toMatch(/BROWSER_SHUTTING_DOWN/);
    // It lands after the close pass took its list: it closes itself.
    land();
    await expect(starting).rejects.toThrow(/BROWSER_SHUTTING_DOWN/);
    expect(p.exitCode).toBe(0);
    expect(p.kill).not.toHaveBeenCalledWith("SIGKILL");
    expect(getWarmSession("u-sd-inflight")).toBeUndefined();
    expect(activeProfiles.has("u-sd-inflight")).toBe(false);
  });

  it("never runs past its budget, whatever is hung", async () => {
    const p = liveProc(null);
    spawnWith(p);
    await ensureSession("u-sd-hung");
    spawnMock.mockImplementationOnce(() => new Promise(() => undefined));
    void ensureSession("u-sd-never").catch(() => undefined);
    const t0 = Date.now();
    await closeAllBrowserSessions(200);
    expect(Date.now() - t0).toBeLessThan(450);
    expect(p.kill).toHaveBeenLastCalledWith("SIGKILL");
  });

  it("starts no new chromium once shutdown has begun", async () => {
    await closeAllBrowserSessions(10);
    await expect(ensureSession("u-sd-late")).rejects.toThrow(/BROWSER_SHUTTING_DOWN/);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(activeProfiles.has("u-sd-late")).toBe(false);
  });
});

function exitingProc() {
  // Exits by itself once asked: on CDP Browser.close (exit code 0) or SIGTERM.
  const { EventEmitter } = require("node:events");
  const p = new EventEmitter();
  p.exitCode = null;
  p.signalCode = null;
  const exit = (code: number | null, sig: string | null) =>
    setTimeout(() => { if (p.exitCode === null && p.signalCode === null) { p.exitCode = code; p.signalCode = sig; p.emit("exit", code, sig); } }, 5);
  p.kill = vi.fn((sig: string) => { exit(null, sig); return true; });
  cdpHooks.browserClose = () => exit(0, null);
  return p;
}
function spawnProc(proc: unknown) {
  spawnMock.mockResolvedValueOnce({
    proc, remotePort: 9999, cdpBrowserWsUrl: "ws://127.0.0.1:9999/browser",
    cdpPageWsUrl: "ws://127.0.0.1:9999/page", cdpPageTargetId: "T0",
  });
}

describe("reapIdleSessions", () => {
  it("reapIdleSessions closes a session idle past the TTL", async () => {
    await ensureSession("user-r");
    expect(getWarmSession("user-r")).toBeDefined();
    // far-future now → any session is past the TTL cutoff
    reapIdleSessions(Date.now() + 10_000_000);
    expect(getWarmSession("user-r")).toBeUndefined();
    expect(activeProfiles.has("user-r")).toBe(false);
  });

  it("stops the reaped chromium gracefully, so it removes its profile lock", async () => {
    const p = exitingProc();
    spawnProc(p);
    const s = await ensureSession("user-r2");
    const send = vi.spyOn(s.browserCdp!, "send");
    reapIdleSessions(Date.now() + 10_000_000);
    await vi.waitFor(() => expect(p.exitCode).toBe(0));
    expect(send).toHaveBeenCalledWith("Browser.close");
    expect(p.kill).not.toHaveBeenCalledWith("SIGKILL");
  });
});

describe("closeBrowserSession", () => {
  it("waits for the chromium to exit, and a new session for the user waits for the close", async () => {
    const old = exitingProc();
    spawnProc(old);
    await ensureSession("u-cl");
    const closing = closeBrowserSession("u-cl", 1000);
    // A new start while the old browser is still exiting must not race its lock.
    const next = ensureSession("u-cl");
    await closing;
    expect(old.exitCode).toBe(0);
    await next;
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(old.kill).not.toHaveBeenCalledWith("SIGKILL");
    await closeBrowserSession("u-cl");
  });
});

describe("handleReleaseRequests", () => {
  let base: string;
  beforeEach(() => { base = mkdtempSync(join(tmpdir(), "rel-")); });
  afterEach(() => { rmSync(base, { recursive: true, force: true }); });

  it("closes the chromium another server asked for and removes the marker", async () => {
    const p = exitingProc();
    spawnProc(p);
    await ensureSession("u-rel");
    await requestRelease(base, "u-rel", "pod-c");
    await expect(handleReleaseRequests({ baseDir: base, hostname: "pod-b", log: () => undefined })).resolves.toEqual(["u-rel"]);
    expect(p.exitCode).toBe(0);
    expect(getWarmSession("u-rel")).toBeUndefined();
    await expect(listReleaseRequests(base)).resolves.toEqual([]);
  });

  it("ignores the request while the live view is streaming that browser", async () => {
    const p = exitingProc();
    spawnProc(p);
    await ensureSession("u-rel-view");
    await requestRelease(base, "u-rel-view", "pod-c");
    await expect(
      handleReleaseRequests({ baseDir: base, hostname: "pod-b", isBusy: (u) => u === "u-rel-view", log: () => undefined })
    ).resolves.toEqual([]);
    expect(p.kill).not.toHaveBeenCalled();
    expect(getWarmSession("u-rel-view")).toBeDefined();
    // The marker stays: answered once the view goes away, if the requester still waits.
    await expect(listReleaseRequests(base)).resolves.toHaveLength(1);
    await closeBrowserSession("u-rel-view");
  });

  const ageMarker = (dirName: string, ms: number) => {
    const t = (Date.now() - ms) / 1000;
    utimesSync(join(base, RELEASE_DIR, dirName), t, t);
  };

  it("drops a marker older than the lock wait plus slack without closing anything", async () => {
    const p = exitingProc();
    spawnProc(p);
    await ensureSession("u-rel-old");
    await requestRelease(base, "u-rel-old", "pod-c");
    ageMarker("u-rel-old", 60_000);
    await expect(
      handleReleaseRequests({ baseDir: base, hostname: "pod-b", maxAgeMs: 15_000, log: () => undefined })
    ).resolves.toEqual([]);
    expect(p.kill).not.toHaveBeenCalled();
    expect(getWarmSession("u-rel-old")).toBeDefined();
    await expect(listReleaseRequests(base)).resolves.toEqual([]);
    await closeBrowserSession("u-rel-old");
  });

  it("drops an abandoned marker even while the browser is busy", async () => {
    const p = exitingProc();
    spawnProc(p);
    await ensureSession("u-rel-old-busy");
    await requestRelease(base, "u-rel-old-busy", "pod-c");
    ageMarker("u-rel-old-busy", 60_000);
    await handleReleaseRequests({ baseDir: base, hostname: "pod-b", maxAgeMs: 15_000, isBusy: () => true, log: () => undefined });
    await expect(listReleaseRequests(base)).resolves.toEqual([]);
    expect(getWarmSession("u-rel-old-busy")).toBeDefined();
    await closeBrowserSession("u-rel-old-busy");
  });

  it("judges marker age on the volume's clock, not this node's", async () => {
    const p = exitingProc();
    spawnProc(p);
    await ensureSession("u-rel-skew");
    await requestRelease(base, "u-rel-skew", "pod-c");
    // The server clock runs an hour behind this node: the marker was stamped
    // a second ago on the server's clock, which is fresh.
    const server = Date.now() - 3_600_000;
    utimesSync(join(base, RELEASE_DIR, "u-rel-skew"), (server - 1_000) / 1000, (server - 1_000) / 1000);
    await expect(
      handleReleaseRequests({ baseDir: base, hostname: "pod-b", now: server, maxAgeMs: 15_000, log: () => undefined })
    ).resolves.toEqual(["u-rel-skew"]);
  });

  it("closes the browsers it was asked for concurrently", async () => {
    const { EventEmitter } = require("node:events");
    const queue: any[] = [];
    let open = 0;
    let maxOpen = 0;
    const slowProc = () => {
      const p = new EventEmitter();
      p.exitCode = null;
      p.signalCode = null;
      p.kill = vi.fn();
      queue.push(p);
      return p;
    };
    cdpHooks.browserClose = () => {
      const p = queue.shift();
      if (!p) return;
      open++;
      maxOpen = Math.max(maxOpen, open);
      setTimeout(() => { open--; p.exitCode = 0; p.emit("exit", 0, null); }, 80);
    };
    spawnProc(slowProc());
    await ensureSession("u-par-1");
    spawnProc(slowProc());
    await ensureSession("u-par-2");
    await requestRelease(base, "u-par-1", "pod-c");
    await requestRelease(base, "u-par-2", "pod-c");
    const done = await handleReleaseRequests({ baseDir: base, hostname: "pod-b", log: () => undefined });
    expect(done.sort()).toEqual(["u-par-1", "u-par-2"]);
    expect(maxOpen).toBe(2);
    await expect(listReleaseRequests(base)).resolves.toEqual([]);
  });

  it("drops a stale marker for a profile nobody here owns", async () => {
    await requestRelease(base, "u-nobody", "pod-c");
    ageMarker("u-nobody", 60_000);
    await handleReleaseRequests({ baseDir: base, hostname: "pod-b", maxAgeMs: 15_000, log: () => undefined });
    await expect(listReleaseRequests(base)).resolves.toEqual([]);
  });

  it("clears a lock a dead chromium on this host left, when asked, and touches nothing else", async () => {
    mkdirSync(join(base, "u-dead"), { recursive: true });
    symlinkSync("pod-b-999999", join(base, "u-dead", "SingletonLock"));
    mkdirSync(join(base, "u-other"), { recursive: true });
    symlinkSync("pod-x-31", join(base, "u-other", "SingletonLock"));
    await requestRelease(base, "u-dead", "pod-c");
    await requestRelease(base, "u-other", "pod-c");
    await handleReleaseRequests({ baseDir: base, hostname: "pod-b", log: () => undefined });
    expect(() => lstatSync(join(base, "u-dead", "SingletonLock"))).toThrow();
    expect(lstatSync(join(base, "u-other", "SingletonLock")).isSymbolicLink()).toBe(true);
    // Not ours to answer: left for its owner, or for the requester to withdraw.
    await expect(listReleaseRequests(base)).resolves.toEqual([expect.objectContaining({ dirName: "u-other" })]);
  });
});

describe("ensureSession single-flight", () => {
  afterEach(async () => { await closeBrowserSession("u-sf"); });

  it("two concurrent cold callers share one spawn and one session", async () => {
    const [a, b] = await Promise.all([ensureSession("u-sf"), ensureSession("u-sf")]);
    // Without the in-flight memo the second caller finds the profile claimed
    // and throws BROWSER_SESSION_BUSY while the first is still spawning.
    expect(a).toBe(b);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});

describe("ensureSession proxy-auth wiring", () => {
  beforeEach(() => { proxyAuthMock.mockClear(); });
  afterEach(async () => {
    delete process.env.CAPTURE_PROXY;
    delete process.env.CAPTURE_PROXY_USERNAME;
    delete process.env.CAPTURE_PROXY_PASSWORD;
    await closeBrowserSession("user-proxy");
    await closeBrowserSession("user-noproxy");
    await closeBrowserSession("user-proxy-close");
  });

  it("opens a proxy-auth socket when CAPTURE_PROXY + creds are set", async () => {
    process.env.CAPTURE_PROXY = "http://proxy:8080";
    process.env.CAPTURE_PROXY_USERNAME = "u";
    process.env.CAPTURE_PROXY_PASSWORD = "p";
    await ensureSession("user-proxy");
    expect(proxyAuthMock).toHaveBeenCalledWith("ws://127.0.0.1:9999/browser", "u", "p");
  });

  it("does not open a proxy-auth socket without proxy env", async () => {
    await ensureSession("user-noproxy");
    expect(proxyAuthMock).not.toHaveBeenCalled();
  });

  it("closes the proxy-auth socket when closeBrowserSession is called", async () => {
    process.env.CAPTURE_PROXY = "http://proxy:8080";
    process.env.CAPTURE_PROXY_USERNAME = "u";
    process.env.CAPTURE_PROXY_PASSWORD = "p";
    await ensureSession("user-proxy-close");
    const mockWs = proxyAuthMock.mock.results[0].value;
    await closeBrowserSession("user-proxy-close");
    expect(mockWs.close).toHaveBeenCalled();
  });
});

describe("ensureSession", () => {
  it("launches a session once and reuses it", async () => {
    const a = await ensureSession("user-x");
    const b = await ensureSession("user-x");
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    await closeBrowserSession("user-x");
  });

  it("acquires the activeProfiles lock", async () => {
    await ensureSession("user-y");
    expect(activeProfiles.has("user-y")).toBe(true);
    await closeBrowserSession("user-y");
    expect(activeProfiles.has("user-y")).toBe(false);
  });

  it("throws BROWSER_SESSION_BUSY when the lock is already held", async () => {
    activeProfiles.add("user-z");
    await expect(ensureSession("user-z")).rejects.toThrow("BROWSER_SESSION_BUSY");
  });

  it("exposes the page WS on the session and forgets it on close", async () => {
    // The live-view bridge reads cdpPageWsUrl off the session it gets from
    // ensureSession; there is no separate endpoint token to check any more —
    // the portal bearer is the authority (see auth/cdp-bridge.ts).
    const s = await ensureSession("user-t");
    expect(s.cdpPageWsUrl).toBe("ws://127.0.0.1:9999/page");
    expect(getWarmSession("user-t")).toBe(s);
    await closeBrowserSession("user-t");
    expect(getWarmSession("user-t")).toBeUndefined();
  });
});

describe("captureLiveCookies", () => {
  const now = Math.floor(Date.now() / 1000);
  beforeEach(() => { cdpCallMock.mockReset(); });
  afterEach(async () => {
    await closeBrowserSession("user-cap");
    await closeBrowserSession("user-cap2");
  });;

  it("filters live CDP cookies to the integration's domains", async () => {
    await ensureSession("user-cap");
    cdpCallMock.mockResolvedValue({
      cookies: [
        { name: "live", value: "1", domain: ".jira.com", path: "/", expires: now + 86400 },
        { name: "other", value: "2", domain: "evil.com", path: "/", expires: now + 86400 },
      ],
    });
    const data = await captureLiveCookies("user-cap", "jira.com", []);
    expect(data.domain).toBe("jira.com");
    expect(data.cookies.map((c) => c.name)).toEqual(["live"]);
    expect(cdpCallMock).toHaveBeenCalledWith("ws://127.0.0.1:9999/browser", "Storage.getCookies", {});
  });

  it("throws when no session exists for the user", async () => {
    await expect(captureLiveCookies("nobody", "jira.com", [])).rejects.toThrow(/no browser session/i);
  });

  it("includes cookies on a secondary cookieDomain", async () => {
    await ensureSession("user-cap2");
    cdpCallMock.mockResolvedValue({
      cookies: [
        { name: "primary", value: "1", domain: "jira.com", path: "/", expires: now + 86400 },
        { name: "secondary", value: "2", domain: ".atlassian.net", path: "/", expires: now + 86400 },
        { name: "unrelated", value: "3", domain: "evil.com", path: "/", expires: now + 86400 },
      ],
    });
    const data = await captureLiveCookies("user-cap2", "jira.com", ["atlassian.net"]);
    expect(data.cookies.map((c) => c.name).sort()).toEqual(["primary", "secondary"]);
  });
});

// browserClient opens a second FakeWebSocket on the browser target; Target.*
// replies come from cdpSend below, patched onto that client after creation.
async function stubBrowserTarget(userId: string, replies: Record<string, unknown>) {
  const s = getWarmSession(userId)!;
  const client = await browserClient(s);
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  (client as unknown as { send: unknown }).send = vi.fn(
    async (method: string, params: Record<string, unknown> = {}) => {
      sent.push({ method, params });
      const r = replies[method];
      return typeof r === "function" ? r(params) : (r ?? {});
    }
  );
  return sent;
}

describe("tabs", () => {
  afterEach(async () => { await closeBrowserSession("u1"); });

  it("ensureSession registers the spawn's page as the default tab", async () => {
    const s = await ensureSession("u1");
    expect(s.defaultTabId).toBe("T0");
    expect(s.tabs.get("T0")).toMatchObject({ id: "T0" });
    expect(s.cdpPageWsUrl).toBe("ws://127.0.0.1:9999/page");
  });

  it("openTab creates a target, registers it under its id, and returns it", async () => {
    await ensureSession("u1");
    const sent = await stubBrowserTarget("u1", { "Target.createTarget": { targetId: "T1" } });
    const r = await openTab("u1");
    expect(r).toMatchObject({ ok: true, tab: { id: "T1" } });
    // background: true, or the new target steals the foreground and chromium
    // stops sending screencast frames for the default tab (the live view).
    expect(sent).toContainEqual({
      method: "Target.createTarget",
      params: { url: "about:blank", background: true },
    });
    expect(getTab("u1", "T1")).toBeDefined();
    expect(getWarmSession("u1")!.tabs.size).toBe(2);
  });

  it("openTab refuses past BROWSER_TAB_LIMIT", async () => {
    await ensureSession("u1");
    let n = 0;
    await stubBrowserTarget("u1", { "Target.createTarget": () => ({ targetId: `T${++n}` }) });
    for (let i = 1; i < 8; i++) expect((await openTab("u1")).ok).toBe(true); // 7 + default = 8
    const r = await openTab("u1");
    expect(r).toEqual({ ok: false, error: "BROWSER_TAB_LIMIT", limit: 8 });
  });

  it("closeTab closes the target and removes only that tab; the session stays warm", async () => {
    await ensureSession("u1");
    const sent = await stubBrowserTarget("u1", { "Target.createTarget": { targetId: "T1" } });
    await openTab("u1");
    expect(await closeTab("u1", "T1")).toBe(true);
    expect(sent).toContainEqual({ method: "Target.closeTarget", params: { targetId: "T1" } });
    expect(getTab("u1", "T1")).toBeUndefined();
    expect(getWarmSession("u1")).toBeDefined();
    expect(await closeTab("u1", "nope")).toBe(false);
  });

  it("a tab whose socket dies is dropped without taking the session down", async () => {
    await ensureSession("u1");
    await stubBrowserTarget("u1", { "Target.createTarget": { targetId: "T1" } });
    const r = await openTab("u1");
    if (!r.ok) throw new Error("open failed");
    (r.tab.cdp as unknown as { ws: { emit: (e: string) => void } }).ws.emit("close");
    expect(getTab("u1", "T1")).toBeUndefined();
    expect(getWarmSession("u1")).toBeDefined();
  });

  it("defaultTab re-registers from Target.getTargets when the default was closed", async () => {
    await ensureSession("u1");
    const sent = await stubBrowserTarget("u1", {
      "Target.getTargets": { targetInfos: [{ targetId: "T9", type: "page", url: "about:blank", title: "" }] },
    });
    await closeTab("u1", "T0");
    const t = await defaultTab("u1");
    expect(t.id).toBe("T9");
    expect(getWarmSession("u1")!.defaultTabId).toBe("T9");
    expect(getWarmSession("u1")!.cdpPageWsUrl).toBe("ws://127.0.0.1:9999/devtools/page/T9");
    expect(sent.map((x) => x.method)).toContain("Target.getTargets");
  });

  it("defaultTab prefers a page target no tab is already driving", async () => {
    await ensureSession("u1");
    await stubBrowserTarget("u1", { "Target.createTarget": { targetId: "T1" } });
    await openTab("u1");
    await closeTab("u1", "T0");
    // T1 is registered and an agent may be driving it; T9 is free.
    await stubBrowserTarget("u1", {
      "Target.getTargets": { targetInfos: [
        { targetId: "T1", type: "page", url: "about:blank", title: "" },
        { targetId: "T9", type: "page", url: "about:blank", title: "" },
      ] },
    });
    const t = await defaultTab("u1");
    expect(t.id).toBe("T9");
    expect(getWarmSession("u1")!.cdpPageWsUrl).toBe("ws://127.0.0.1:9999/devtools/page/T9");
  });

  it("concurrent openTab calls cannot race past BROWSER_TAB_LIMIT", async () => {
    await ensureSession("u1");
    let n = 0;
    await stubBrowserTarget("u1", { "Target.createTarget": () => ({ targetId: `T${++n}` }) });
    // 8 at once against a session already holding the default tab: the limit is
    // 8, so exactly 7 may land.
    const results = await Promise.all(Array.from({ length: 8 }, () => openTab("u1")));
    expect(results.filter((r) => r.ok)).toHaveLength(7);
    expect(results.filter((r) => !r.ok)).toEqual([
      { ok: false, error: "BROWSER_TAB_LIMIT", limit: 8 },
    ]);
    expect(getWarmSession("u1")!.tabs.size).toBe(8);
  });

  it("browserClient is single-flight: concurrent callers share one socket", async () => {
    const url = "ws://127.0.0.1:4444/browser";
    const s = { cdpBrowserWsUrl: url } as unknown as WarmSession;
    const clients = await Promise.all(Array.from({ length: 8 }, () => browserClient(s)));
    // Without the memo each caller opens its own socket and seven are dropped
    // on the floor: never assigned, never closed.
    expect(wsUrls.filter((u) => u === url)).toHaveLength(1);
    expect(new Set(clients).size).toBe(1);
    expect(s.browserCdp).toBe(clients[0]);
  });

  it("listTabs joins Target.getTargets with the map", async () => {
    await ensureSession("u1");
    await stubBrowserTarget("u1", {
      "Target.getTargets": { targetInfos: [
        { targetId: "T0", type: "page", url: "https://example.com", title: "Ex" },
        { targetId: "POP", type: "page", url: "https://example.com/pop", title: "Pop" },
        { targetId: "SW", type: "service_worker", url: "x", title: "" },
      ] },
    });
    expect(await listTabs("u1")).toEqual([
      { id: "T0", url: "https://example.com", title: "Ex", active: true },
      { id: "POP", url: "https://example.com/pop", title: "Pop", active: false },
    ]);
  });

  it("touchTab bumps the tab and the session", async () => {
    const s = await ensureSession("u1");
    s.lastActivity = 0;
    s.tabs.get("T0")!.lastActivity = 0;
    touchTab("u1", "T0");
    expect(s.tabs.get("T0")!.lastActivity).toBeGreaterThan(0);
    expect(s.lastActivity).toBeGreaterThan(0);
  });

  it("closeBrowserSession closes every tab client", async () => {
    await ensureSession("u1");
    await stubBrowserTarget("u1", { "Target.createTarget": { targetId: "T1" } });
    const r = await openTab("u1");
    if (!r.ok) throw new Error("open failed");
    const spy = vi.spyOn(r.tab.cdp, "close");
    await closeBrowserSession("u1");
    expect(spy).toHaveBeenCalled();
    expect(getWarmSession("u1")).toBeUndefined();
  });
});

describe("isBrowserInUseHere", () => {
  it("is true while a browser tool call runs for that user, and only that user", async () => {
    let finish!: () => void;
    const call = trackBrowserToolCall("u-busy-tool", () => new Promise<void>((r) => { finish = r; }));
    expect(isBrowserInUseHere("u-busy-tool")).toBe(true);
    expect(isBrowserInUseHere("u-other")).toBe(false);
    finish();
    await call;
    expect(isBrowserInUseHere("u-busy-tool")).toBe(false);
  });

  it("counts a failing tool call out again", async () => {
    await expect(trackBrowserToolCall("u-busy-fail", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(isBrowserInUseHere("u-busy-fail")).toBe(false);
  });

  it("is true while a private tab is open or opening (a reconnect recipe)", async () => {
    const s = await ensureSession("u-busy-private");
    expect(isBrowserInUseHere("u-busy-private")).toBe(false);
    s.pendingPrivateOpens = 1;
    expect(isBrowserInUseHere("u-busy-private")).toBe(true);
    s.pendingPrivateOpens = 0;
    s.privateTabs.set("P1", {} as never);
    expect(isBrowserInUseHere("u-busy-private")).toBe(true);
    s.privateTabs.clear();
    await closeBrowserSession("u-busy-private");
  });

  it("is true while a download is in progress, not while one is merely armed", () => {
    const state = { userId: "u-busy-dl", begun: new Map<string, string>(), settled: false, unsubscribe: () => undefined };
    downloadsTest.pending.set("h-busy", state);
    try {
      expect(isBrowserInUseHere("u-busy-dl")).toBe(false);
      state.begun.set("guid-1", "file.pdf");
      expect(isBrowserInUseHere("u-busy-dl")).toBe(true);
      state.settled = true;
      expect(isBrowserInUseHere("u-busy-dl")).toBe(false);
    } finally {
      downloadsTest.pending.delete("h-busy");
    }
  });

  it("keeps the marker while a tool call is in flight, then answers it", async () => {
    const base = mkdtempSync(join(tmpdir(), "rel-busy-"));
    try {
      const p = exitingProc();
      spawnProc(p);
      await ensureSession("u-busy-rel");
      await requestRelease(base, "u-busy-rel", "pod-c");
      let finish!: () => void;
      const call = trackBrowserToolCall("u-busy-rel", () => new Promise<void>((r) => { finish = r; }));
      const opts = { baseDir: base, hostname: "pod-b", isBusy: isBrowserInUseHere, log: () => undefined };
      await expect(handleReleaseRequests(opts)).resolves.toEqual([]);
      await expect(listReleaseRequests(base)).resolves.toHaveLength(1);
      finish();
      await call;
      await expect(handleReleaseRequests(opts)).resolves.toEqual(["u-busy-rel"]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("sweepStaleLeases", () => {
  it("removes leases dead for more than ten TTLs and keeps this host's own", async () => {
    const base = mkdtempSync(join(tmpdir(), "sweep-"));
    try {
      await touchLease(base, "pod-gone");
      await touchLease(base, "pod-recent");
      await touchLease(base, "pod-self");
      const old = (Date.now() - 3_600_000) / 1000;
      utimesSync(join(base, HOSTS_DIR, "pod-gone"), old, old);
      utimesSync(join(base, HOSTS_DIR, "pod-self"), old, old);
      await expect(sweepStaleLeases({ baseDir: base, hostname: "pod-self" })).resolves.toBe(1);
      expect(existsSync(join(base, HOSTS_DIR, "pod-gone"))).toBe(false);
      expect(existsSync(join(base, HOSTS_DIR, "pod-recent"))).toBe(true);
      expect(existsSync(join(base, HOSTS_DIR, "pod-self"))).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("profile cache trim on chromium exit", () => {
  beforeEach(() => trimMock.mockClear());

  it("trims after an ordinary close", async () => {
    const p = exitingProc();
    spawnProc(p);
    await ensureSession("u-trim");
    await closeBrowserSession("u-trim");
    await vi.waitFor(() => expect(trimMock).toHaveBeenCalledWith(userProfileDir("u-trim")));
  });

  it("does not trim when the close answered another server's release request", async () => {
    const base = mkdtempSync(join(tmpdir(), "rel-trim-"));
    try {
      const p = exitingProc();
      spawnProc(p);
      await ensureSession("u-trim-rel");
      await requestRelease(base, "u-trim-rel", "pod-c");
      await expect(handleReleaseRequests({ baseDir: base, hostname: "pod-b", log: () => undefined })).resolves.toEqual(["u-trim-rel"]);
      await new Promise((r) => setTimeout(r, 30));
      expect(trimMock).not.toHaveBeenCalled();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("does not trim when another host's lock is on the profile at exit", async () => {
    const dir = userProfileDir("u-trim-lock");
    mkdirSync(dir, { recursive: true });
    try {
      const p = exitingProc();
      spawnProc(p);
      await ensureSession("u-trim-lock");
      symlinkSync("pod-z-4242", join(dir, "SingletonLock"));
      await closeBrowserSession("u-trim-lock");
      await new Promise((r) => setTimeout(r, 30));
      expect(trimMock).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
