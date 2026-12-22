import { describe, it, expect, beforeEach, vi } from "vitest";

const app = { id: "app-1", name: "Acme", baseUrl: "https://mcp.example.com/mcp" };
const mocks = vi.hoisted(() => ({
  listCustomApps: vi.fn(async () => [] as unknown[]),
  discoverTools: vi.fn(async () => [] as unknown[]),
}));
vi.mock("../src/custom-apps/store", async (orig) => ({
  ...(await orig<typeof import("../src/custom-apps/store")>()),
  listCustomApps: mocks.listCustomApps,
}));
vi.mock("../src/custom-apps/auth", async (orig) => ({
  ...(await orig<typeof import("../src/custom-apps/auth")>()),
  resolveAuthHeaders: vi.fn(async () => ({})),
}));
vi.mock("../src/custom-apps/client", async (orig) => ({
  ...(await orig<typeof import("../src/custom-apps/client")>()),
  discoverTools: mocks.discoverTools,
}));

import { ensureIndex, invalidateIndex, peekIndex } from "../src/custom-apps/index";
import { db } from "../src/db";
import { setPermission } from "../src/permissions/store";

const USER = "u-peek";
const tool = (name: string) => ({ name, description: "", inputSchema: { type: "object" } });

// A discovery the test releases by hand, so it can look at peekIndex while one is running.
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
}

beforeEach(async () => {
  vi.useRealTimers();
  mocks.listCustomApps.mockReset().mockResolvedValue([app]);
  mocks.discoverTools.mockReset().mockResolvedValue([tool("one")]);
  await db.exec("DELETE FROM user_permissions");
  invalidateIndex(USER);
});

const grant = () => setPermission({ userId: USER, capability: "custom_apps.create", effect: "allow", grantedBy: "u-admin" });

describe("peekIndex", () => {
  it("returns [] without discovering when the user may not use custom apps", async () => {
    expect(await peekIndex(USER)).toEqual([]);
    expect(mocks.listCustomApps).not.toHaveBeenCalled();
    expect(mocks.discoverTools).not.toHaveBeenCalled();
  });

  it("returns null with nothing cached, and starts exactly one discovery", async () => {
    await grant();
    const g = gate();
    mocks.discoverTools.mockImplementation(async () => {
      await g.opened;
      return [tool("one")];
    });
    expect(await peekIndex(USER)).toBeNull();
    expect(await peekIndex(USER)).toBeNull(); // the second peek joins the running discovery
    await vi.waitFor(() => expect(mocks.discoverTools).toHaveBeenCalledTimes(1));
    g.open();
    await vi.waitFor(async () => expect((await peekIndex(USER))?.map((t) => t.remoteName)).toEqual(["one"]));
    expect(mocks.discoverTools).toHaveBeenCalledTimes(1);
  });

  it("returns stale cached tools at once and refreshes them in the background", async () => {
    await grant();
    await ensureIndex(USER);
    expect(mocks.discoverTools).toHaveBeenCalledTimes(1);

    const now = Date.now();
    vi.useFakeTimers({ now: now + 61_000, toFake: ["Date"] });
    const g = gate();
    mocks.discoverTools.mockImplementation(async () => {
      await g.opened;
      return [tool("one"), tool("two")];
    });
    // Stale: answered from the cache, not after the slow discovery.
    expect((await peekIndex(USER))?.map((t) => t.remoteName)).toEqual(["one"]);
    await vi.waitFor(() => expect(mocks.discoverTools).toHaveBeenCalledTimes(2));
    g.open();
    await vi.waitFor(async () => expect((await peekIndex(USER))?.map((t) => t.remoteName)).toEqual(["one", "two"]));
  });

  it("does not discover again while the cache is fresh", async () => {
    await grant();
    await ensureIndex(USER);
    expect((await peekIndex(USER))?.map((t) => t.remoteName)).toEqual(["one"]);
    expect(mocks.discoverTools).toHaveBeenCalledTimes(1);
  });

  it("swallows a failed background discovery", async () => {
    await grant();
    mocks.listCustomApps.mockRejectedValue(new Error("db down"));
    expect(await peekIndex(USER)).toBeNull();
    // discover() degrades to an empty index rather than rejecting.
    await vi.waitFor(async () => expect(await peekIndex(USER)).toEqual([]));
  });
});
