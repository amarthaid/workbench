import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// browser-session hands BROWSER_DISABLE_PASSKEYS to the guard that
// auto-attaches every target (agent-net-guard.ts); the per-target calls
// themselves are covered in agent-net-guard.test.ts.
const { spawnMock, guardMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  guardMock: vi.fn(async () => ({ release: async () => {} })),
}));

vi.mock("../src/auth/profile-chromium", async () => {
  const real = await vi.importActual<typeof import("../src/auth/profile-chromium")>("../src/auth/profile-chromium");
  return { ...real, activeProfiles: new Set<string>(), spawnProfileChromium: spawnMock };
});

vi.mock("../src/auth/agent-net-guard", async () => {
  const real = await vi.importActual<typeof import("../src/auth/agent-net-guard")>("../src/auth/agent-net-guard");
  return { ...real, installBrowserNetGuard: guardMock };
});

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeWebSocket extends EventEmitter {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn(function (this: any, raw: string) {
      try {
        const m = JSON.parse(raw);
        if (typeof m.id === "number") setImmediate(() => this.emit("message", JSON.stringify({ id: m.id, result: {} })));
      } catch { /* not JSON */ }
    });
    close = vi.fn(() => { this.readyState = 3; });
    constructor() {
      super();
      setImmediate(() => this.emit("open"));
    }
  }
  return { default: FakeWebSocket, WebSocket: FakeWebSocket };
});

import { config } from "../src/config";
import { ensureSession, closeBrowserSession } from "../src/auth/browser-session";

const saved = config.BROWSER_DISABLE_PASSKEYS;
beforeEach(() => {
  guardMock.mockClear();
  spawnMock.mockReset();
  spawnMock.mockImplementation(async () => {
    const { EventEmitter } = await import("node:events");
    const proc = Object.assign(new EventEmitter(), { kill: vi.fn() });
    return { proc, remotePort: 9998, cdpBrowserWsUrl: "ws://127.0.0.1:9998/browser", cdpPageWsUrl: "ws://127.0.0.1:9998/page", cdpPageTargetId: "T0" };
  });
});
afterEach(async () => {
  config.BROWSER_DISABLE_PASSKEYS = saved;
  await closeBrowserSession("u-pk");
});

describe("BROWSER_DISABLE_PASSKEYS", () => {
  it("defaults on", async () => {
    const { configSchema } = await import("../src/config");
    expect(configSchema.shape.BROWSER_DISABLE_PASSKEYS.parse(undefined)).toBe(true);
    expect(configSchema.shape.BROWSER_DISABLE_PASSKEYS.parse("false")).toBe(false);
    expect(configSchema.shape.BROWSER_DISABLE_PASSKEYS.parse("0")).toBe(false);
  });

  it.each([true, false])("the session's guard is installed with suppressPasskeys=%s", async (on) => {
    config.BROWSER_DISABLE_PASSKEYS = on;
    await ensureSession("u-pk");
    expect(guardMock).toHaveBeenCalledTimes(1);
    expect((guardMock.mock.calls[0] as unknown[])[2]).toEqual({ suppressPasskeys: on });
  });
});
