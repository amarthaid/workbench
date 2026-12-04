import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { spawnMock, cdpCallMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  cdpCallMock: vi.fn(),
}));
const { proxyAuthMock } = vi.hoisted(() => ({ proxyAuthMock: vi.fn(() => ({ close: vi.fn() })) }));
/** Every url a fake CdpClient socket was opened on, so tests can count sockets. */
const { wsUrls } = vi.hoisted(() => ({ wsUrls: [] as string[] }));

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
} from "../src/auth/browser-session";
import type { WarmSession } from "../src/auth/browser-session";
import { activeProfiles } from "../src/auth/profile-chromium";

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

  it("starts no new chromium once shutdown has begun", async () => {
    await closeAllBrowserSessions(10);
    await expect(ensureSession("u-sd-late")).rejects.toThrow(/BROWSER_SHUTTING_DOWN/);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(activeProfiles.has("u-sd-late")).toBe(false);
  });
});

describe("reapIdleSessions", () => {
  it("reapIdleSessions closes a session idle past the TTL", async () => {
    await ensureSession("user-r");
    expect(getWarmSession("user-r")).toBeDefined();
    // far-future now → any session is past the TTL cutoff
    reapIdleSessions(Date.now() + 10_000_000);
    expect(getWarmSession("user-r")).toBeUndefined();
    expect(activeProfiles.has("user-r")).toBe(false);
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
