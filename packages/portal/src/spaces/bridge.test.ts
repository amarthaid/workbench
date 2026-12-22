import { describe, it, expect, vi, afterEach } from "vitest";
import {
  createSpaceBridge,
  runsAsOwner,
  type BridgeOptions,
  type ConfirmRequest,
  type FrameLike,
  MAX_CONFIRMATIONS,
  ROUTE_COALESCE_MS,
  ROUTE_PUSH_LIMIT,
  ROUTE_PUSH_WINDOW_MS,
} from "./bridge";
import { SpaceApiError, type SpaceActionCall, type SpaceAction, type SpaceCallBody, type SpaceDetail } from "../spaces-api";
import type { RoomClient } from "./room-client";

const SPACE: SpaceDetail = {
  name: "pr-timeline",
  title: "PR timeline",
  description: null,
  ownerEmail: "dev@example.com",
  mine: false,
  visibility: "org",
  updatedAt: 1_700_000_000_000,
  consented: true,
  appUrl: "/s/pr-timeline/app/sig/",
  tools: [
    { name: "github_list_prs", integration: "github", integrationName: "GitHub", effect: "read", connected: true },
    { name: "github_create_issue", integration: "github", integrationName: "GitHub", effect: "write", connected: true },
    { name: "github_merge_pr", integration: "github", integrationName: "GitHub", effect: "destructive", connected: true },
    { name: "github_weird", integration: "github", integrationName: "GitHub", effect: "sideways", connected: true },
    { name: "github_unlabelled", integration: "github", integrationName: "GitHub", connected: true },
    { name: "github_gone", integration: "github", integrationName: "GitHub", effect: "read", missing: true, approval: "ask", approvalEditable: false },
    { name: "github_ask_write", integration: "github", integrationName: "GitHub", effect: "write", connected: true, approval: "ask" },
    { name: "github_auto_delete", integration: "github", integrationName: "GitHub", effect: "destructive", connected: true, approval: "auto" },
    { name: "bitbucket_list_prs", integration: "bitbucket", integrationName: "Bitbucket", effect: "read", connected: false },
  ],
};

const openPorts: MessagePort[] = [];

afterEach(() => {
  for (const p of openPorts.splice(0)) p.close();
});

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function fakeFrame() {
  const listeners = new Set<() => void>();
  const contentWindow = { postMessage: vi.fn() };
  const frame: FrameLike = {
    addEventListener: (_t, l) => void listeners.add(l),
    removeEventListener: (_t, l) => void listeners.delete(l),
    contentWindow,
  };
  return { frame, contentWindow, load: () => [...listeners].forEach((l) => l()) };
}

function setup(overrides: Partial<BridgeOptions> = {}) {
  const f = fakeFrame();
  const api = {
    call: vi.fn(async (_body: SpaceCallBody) => ({ prs: [1, 2] }) as unknown),
    action: vi.fn(async (_body: SpaceActionCall) => ({ rows: [{ id: 1 }] }) as unknown as { rows: unknown[] }),
    kvKeys: vi.fn(async () => ["a", "b"]),
    kvGet: vi.fn(async () => ({ saved: true }) as unknown),
    kvSet: vi.fn(async () => undefined),
    kvDelete: vi.fn(async () => undefined),
  };
  const opts: BridgeOptions = {
    frame: f.frame,
    getSpace: () => SPACE,
    api,
    me: vi.fn(async () => ({ email: "dev@example.com" })),
    confirm: vi.fn(async () => true),
    embedOrigins: vi.fn(async () => ["https://www.youtube-nocookie.com"]),
    openVideo: vi.fn(),
    initialRoute: vi.fn(() => "/"),
    applyRoute: vi.fn(),
    setTitle: vi.fn(),
    portalOrigin: "https://wb.example.com",
    linkOrigins: vi.fn(async () => ["https://docs.example.com"]),
    openLink: vi.fn(async () => true),
    onNotConnected: vi.fn(),
    onConsentRequired: vi.fn(),
    onPaused: vi.fn(),
    onNavigatedAway: vi.fn(),
    ...overrides,
  };
  const bridge = createSpaceBridge(opts);
  return { ...f, api, opts, bridge };
}

// The Space's end of the channel, as the SDK would use it.
function connect(contentWindow: { postMessage: ReturnType<typeof vi.fn> }) {
  const port = contentWindow.postMessage.mock.calls[0][2][0] as MessagePort;
  openPorts.push(port);
  const replies: Array<Record<string, unknown>> = [];
  const waiters = new Map<unknown, (r: Record<string, unknown>) => void>();
  port.onmessage = (e: MessageEvent) => {
    replies.push(e.data);
    waiters.get(e.data.id)?.(e.data);
  };
  let next = 0;
  function send(type: string, payload?: unknown, extra: Record<string, unknown> = {}) {
    const id = `r${++next}`;
    const reply = new Promise<Record<string, unknown>>((resolve) => waiters.set(id, resolve));
    port.postMessage({ __wb: 1, id, type, payload, ...extra });
    return { id, reply };
  }
  return { port, send, replies };
}

function started(overrides: Partial<BridgeOptions> = {}) {
  const s = setup(overrides);
  s.load();
  return { ...s, space: connect(s.contentWindow) };
}

describe("handshake", () => {
  it("posts nothing before the first load", () => {
    const { contentWindow } = setup();
    expect(contentWindow.postMessage).not.toHaveBeenCalled();
  });

  it("posts one port message to contentWindow with target origin *", () => {
    const { contentWindow, load } = setup();
    load();
    expect(contentWindow.postMessage).toHaveBeenCalledTimes(1);
    const [msg, origin, transfer] = contentWindow.postMessage.mock.calls[0];
    expect(msg).toEqual({ __wb: 1, type: "port", route: "/" });
    expect(origin).toBe("*");
    expect(transfer).toHaveLength(1);
    expect(transfer[0]).toBeInstanceOf(MessagePort);
    openPorts.push(transfer[0]);
  });

  it("carries the initial route, read at the first load", () => {
    const initialRoute = vi.fn(() => "/report/42?tab=chart");
    const { contentWindow, load } = setup({ initialRoute });
    expect(initialRoute).not.toHaveBeenCalled();
    load();
    expect(contentWindow.postMessage.mock.calls[0][0]).toEqual({ __wb: 1, type: "port", route: "/report/42?tab=chart" });
    openPorts.push(contentWindow.postMessage.mock.calls[0][2][0]);
  });

  it.each([["", "/"], ["report", "/report"], ["/a\u0000b", "/"], ["/" + "a".repeat(1001), "/"]])(
    "normalises an initial route %j to %j",
    (given, expected) => {
      const { contentWindow, load } = setup({ initialRoute: () => given });
      load();
      expect(contentWindow.postMessage.mock.calls[0][0]).toMatchObject({ route: expected });
      openPorts.push(contentWindow.postMessage.mock.calls[0][2][0]);
    }
  );

  it("never posts to contentWindow again, however many requests are served", async () => {
    const { contentWindow, space } = started();
    await space.send("me").reply;
    await space.send("call", { integration: "github", tool: "list_prs" }).reply;
    expect(contentWindow.postMessage).toHaveBeenCalledTimes(1);
  });

  it("ignores requests posted to the window after the handshake", async () => {
    const { contentWindow, api } = started();
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { __wb: 1, id: "x", type: "call", payload: { integration: "github", tool: "list_prs" } },
        source: contentWindow as unknown as Window,
      })
    );
    await tick();
    expect(api.call).not.toHaveBeenCalled();
    expect(contentWindow.postMessage).toHaveBeenCalledTimes(1);
  });

  it("ignores malformed port messages", async () => {
    const { space, api } = started();
    space.port.postMessage({ id: "1", type: "call", payload: { integration: "github", tool: "list_prs" } });
    space.port.postMessage("hello");
    space.port.postMessage({ __wb: 1, type: "me" });
    await tick();
    expect(space.replies).toEqual([]);
    expect(api.call).not.toHaveBeenCalled();
  });
});

describe("second load", () => {
  it("stops the bridge and reports a navigation", async () => {
    const { load, space, api, opts } = started();
    load();
    expect(opts.onNavigatedAway).toHaveBeenCalledTimes(1);
    space.send("call", { integration: "github", tool: "list_prs" });
    await tick();
    expect(api.call).not.toHaveBeenCalled();
    expect(space.replies).toEqual([]);
  });

  it("does not hand the new document a port", () => {
    const { load, contentWindow } = started();
    load();
    load();
    expect(contentWindow.postMessage).toHaveBeenCalledTimes(1);
  });
});

describe("call", () => {
  it("round-trips a read call through the API", async () => {
    const { space, api, opts } = started();
    const r = await space.send("call", { integration: "github", tool: "list_prs", args: { state: "open" } }).reply;
    expect(api.call).toHaveBeenCalledWith({ tool: "github_list_prs", args: { state: "open" } });
    expect(opts.confirm).not.toHaveBeenCalled();
    expect(r).toEqual({ __wb: 1, id: "r1", ok: true, result: { prs: [1, 2] } });
  });

  it("accepts the fully-qualified tool name", async () => {
    const { space, api } = started();
    await space.send("call", { integration: "github", tool: "github_list_prs" }).reply;
    expect(api.call).toHaveBeenCalledWith({ tool: "github_list_prs" });
  });

  it("refuses a tool the Space did not declare without calling the API", async () => {
    const { space, api } = started();
    const r = await space.send("call", { integration: "github", tool: "delete_repo" }).reply;
    expect(r.ok).toBe(false);
    expect((r.error as { code: string }).code).toBe("TOOL_NOT_DECLARED");
    expect(api.call).not.toHaveBeenCalled();
  });

  it("does not resolve a tool across integrations", async () => {
    const { space, api } = started();
    const r = await space.send("call", { integration: "bitbucket", tool: "github_list_prs" }).reply;
    expect((r.error as { code: string }).code).toBe("TOOL_NOT_DECLARED");
    expect(api.call).not.toHaveBeenCalled();
  });

  it("does not confirm a write", async () => {
    const { space, api, opts } = started();
    await space.send("call", { integration: "github", tool: "create_issue", args: { title: "t" } }).reply;
    expect(opts.confirm).not.toHaveBeenCalled();
    expect(api.call).toHaveBeenCalledWith({ tool: "github_create_issue", args: { title: "t" } });
  });

  it("asks before a destructive call and sends confirmed only after Allow", async () => {
    const { space, api, opts } = started();
    const r = await space.send("call", { integration: "github", tool: "merge_pr", args: { id: 7 } }).reply;
    expect(opts.confirm).toHaveBeenCalledWith({
      tool: "github_merge_pr",
      integration: "github",
      integrationName: "GitHub",
      args: { id: 7 },
    });
    expect(api.call).toHaveBeenCalledWith({ tool: "github_merge_pr", args: { id: 7 }, confirmed: true });
    expect(r.ok).toBe(true);
  });

  it("answers DENIED and never calls the API when the viewer denies", async () => {
    const { space, api } = started({ confirm: vi.fn(async () => false) });
    const r = await space.send("call", { integration: "github", tool: "merge_pr", args: { id: 7 } }).reply;
    expect(r.ok).toBe(false);
    expect((r.error as { code: string }).code).toBe("DENIED");
    expect(api.call).not.toHaveBeenCalled();
  });

  it.each(["weird", "unlabelled", "gone"])("treats %s (unknown effect or missing) as destructive", async (tool) => {
    const { space, opts, api } = started();
    await space.send("call", { integration: "github", tool }).reply;
    expect(opts.confirm).toHaveBeenCalledTimes(1);
    expect(api.call).toHaveBeenCalledWith({ tool: `github_${tool}`, confirmed: true });
  });

  it("asks for a write the policy sets to ask, and sends confirmed after Allow", async () => {
    const { space, api, opts } = started();
    const r = await space.send("call", { integration: "github", tool: "ask_write", args: { a: 1 } }).reply;
    expect(opts.confirm).toHaveBeenCalledTimes(1);
    expect(api.call).toHaveBeenCalledWith({ tool: "github_ask_write", args: { a: 1 }, confirmed: true });
    expect(r.ok).toBe(true);
  });

  it("does not ask for a destructive tool the policy sets to auto", async () => {
    const { space, api, opts } = started();
    await space.send("call", { integration: "github", tool: "auto_delete" }).reply;
    expect(opts.confirm).not.toHaveBeenCalled();
    expect(api.call).toHaveBeenCalledWith({ tool: "github_auto_delete" });
  });

  it("does not ask for a read tool with no approval field", async () => {
    const { space, api, opts } = started();
    await space.send("call", { integration: "github", tool: "list_prs" }).reply;
    expect(opts.confirm).not.toHaveBeenCalled();
    expect(api.call).toHaveBeenCalledWith({ tool: "github_list_prs" });
  });

  it("on a 428 for an auto tool still asks and retries once", async () => {
    const { space, api, opts } = started();
    api.call
      .mockRejectedValueOnce(new SpaceApiError(428, { code: "CONFIRMATION_REQUIRED", message: "confirm" }))
      .mockResolvedValueOnce({ done: true });
    const r = await space.send("call", { integration: "github", tool: "auto_delete" }).reply;
    expect(opts.confirm).toHaveBeenCalledTimes(1);
    expect(api.call).toHaveBeenCalledTimes(2);
    expect(api.call.mock.calls[1][0]).toEqual({ tool: "github_auto_delete", confirmed: true });
    expect(r).toMatchObject({ ok: true });
  });

  it.each(["setApproval", "somethingElse"])("ignores a %s message from the Space", async (type) => {
    const { space, api, opts } = started();
    const r = await space.send(type, { tools: { github_merge_pr: "auto" }, integration: "github", tool: "merge_pr" }).reply;
    expect(r.ok).toBe(false);
    expect(api.call).not.toHaveBeenCalled();
    expect(opts.confirm).not.toHaveBeenCalled();
    // The tool is still asked about afterwards.
    await space.send("call", { integration: "github", tool: "merge_pr" }).reply;
    expect(opts.confirm).toHaveBeenCalledTimes(1);
  });

  it("ignores a confirmed flag supplied by the Space", async () => {
    const { space, api, opts } = started();
    await space.send(
      "call",
      { integration: "github", tool: "list_prs", args: { a: 1 }, confirmed: true },
      { confirmed: true }
    ).reply;
    expect(api.call).toHaveBeenCalledWith({ tool: "github_list_prs", args: { a: 1 } });
    expect(api.call.mock.calls[0][0]).not.toHaveProperty("confirmed");

    const deny = vi.mocked(opts.confirm);
    deny.mockResolvedValueOnce(false);
    const r = await space.send(
      "call",
      { integration: "github", tool: "merge_pr", confirmed: true },
      { confirmed: true }
    ).reply;
    expect(deny).toHaveBeenCalledTimes(1);
    expect((r.error as { code: string }).code).toBe("DENIED");
    expect(api.call).toHaveBeenCalledTimes(1);
  });

  it("on a 428 asks the viewer, then retries with confirmed", async () => {
    const { space, api, opts } = started();
    api.call
      .mockRejectedValueOnce(new SpaceApiError(428, { code: "CONFIRMATION_REQUIRED", message: "confirm" }))
      .mockResolvedValueOnce({ done: true });
    const r = await space.send("call", { integration: "github", tool: "list_prs" }).reply;
    expect(opts.confirm).toHaveBeenCalledTimes(1);
    expect(api.call.mock.calls[0][0]).toEqual({ tool: "github_list_prs" });
    expect(api.call.mock.calls[1][0]).toEqual({ tool: "github_list_prs", confirmed: true });
    expect(r).toMatchObject({ ok: true, result: { done: true } });
  });

  it("on a 428 and a Deny answers DENIED without retrying", async () => {
    const { space, api } = started({ confirm: vi.fn(async () => false) });
    api.call.mockRejectedValueOnce(new SpaceApiError(428, { code: "CONFIRMATION_REQUIRED", message: "confirm" }));
    const r = await space.send("call", { integration: "github", tool: "list_prs" }).reply;
    expect((r.error as { code: string }).code).toBe("DENIED");
    expect(api.call).toHaveBeenCalledTimes(1);
  });

  it("shows one confirmation at a time", async () => {
    const resolvers: Array<(v: boolean) => void> = [];
    const confirm = vi.fn((_req: ConfirmRequest) => new Promise<boolean>((r) => resolvers.push(r)));
    const { space } = started({ confirm });
    const a = space.send("call", { integration: "github", tool: "merge_pr", args: { id: 1 } });
    const b = space.send("call", { integration: "github", tool: "merge_pr", args: { id: 2 } });
    await tick();
    expect(confirm).toHaveBeenCalledTimes(1);
    resolvers[0](true);
    await a.reply;
    await tick();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm.mock.calls[1][0]).toMatchObject({ args: { id: 2 } });
    resolvers[1](false);
    expect(((await b.reply).error as { code: string }).code).toBe("DENIED");
  });

  it(`pauses after more than ${MAX_CONFIRMATIONS} confirmations in 10 s`, async () => {
    let t = 0;
    const { space, opts, api } = started({ now: () => (t += 1000) });
    for (let i = 0; i < MAX_CONFIRMATIONS; i++) {
      await space.send("call", { integration: "github", tool: "merge_pr" }).reply;
    }
    expect(opts.onPaused).not.toHaveBeenCalled();
    space.send("call", { integration: "github", tool: "merge_pr" });
    await tick();
    expect(opts.onPaused).toHaveBeenCalledTimes(1);
    expect(opts.confirm).toHaveBeenCalledTimes(MAX_CONFIRMATIONS);
    expect(api.call).toHaveBeenCalledTimes(MAX_CONFIRMATIONS);
  });

  it("does not pause when confirmations are spread out", async () => {
    let t = 0;
    const { space, opts } = started({ now: () => (t += 3000) });
    for (let i = 0; i < 8; i++) {
      await space.send("call", { integration: "github", tool: "merge_pr" }).reply;
    }
    expect(opts.onPaused).not.toHaveBeenCalled();
  });

  it("NOT_CONNECTED raises the connect banner and is passed to the Space", async () => {
    const { space, api, opts } = started();
    api.call.mockRejectedValueOnce(
      new SpaceApiError(409, { code: "NOT_CONNECTED", message: "not connected", integration: "bitbucket" })
    );
    const r = await space.send("call", { integration: "bitbucket", tool: "list_prs" }).reply;
    expect(r.error).toEqual({ code: "NOT_CONNECTED", message: "not connected", integration: "bitbucket" });
    expect(opts.onNotConnected).toHaveBeenCalledWith("bitbucket", "Bitbucket");
  });

  it("CONSENT_REQUIRED answers the Space, then stops the bridge", async () => {
    const { space, api, opts } = started();
    api.call.mockRejectedValueOnce(new SpaceApiError(403, { code: "CONSENT_REQUIRED", message: "consent" }));
    const r = await space.send("call", { integration: "github", tool: "list_prs" }).reply;
    expect((r.error as { code: string }).code).toBe("CONSENT_REQUIRED");
    expect(opts.onConsentRequired).toHaveBeenCalledTimes(1);
    space.send("me");
    await tick();
    expect(space.replies).toHaveLength(1);
  });

  it("maps a server error body straight through", async () => {
    const { space, api } = started();
    api.call.mockRejectedValueOnce(
      new SpaceApiError(502, { code: "UPSTREAM_ERROR", message: "boom", integration: "github", tool: "github_list_prs" })
    );
    const r = await space.send("call", { integration: "github", tool: "list_prs" }).reply;
    expect(r.error).toEqual({ code: "UPSTREAM_ERROR", message: "boom", integration: "github", tool: "github_list_prs" });
  });

  it("maps an unexpected failure to UPSTREAM_ERROR", async () => {
    const { space, api } = started();
    api.call.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const r = await space.send("call", { integration: "github", tool: "list_prs" }).reply;
    expect((r.error as { code: string }).code).toBe("UPSTREAM_ERROR");
  });
});

describe("me and kv", () => {
  it("answers me from the shell", async () => {
    const { space } = started();
    expect((await space.send("me").reply).result).toEqual({ email: "dev@example.com" });
  });

  it("serves kv.get, kv.set, kv.delete and kv.keys", async () => {
    const { space, api } = started();
    expect((await space.send("kv.get", { key: "k" }).reply).result).toEqual({ saved: true });
    expect(api.kvGet).toHaveBeenCalledWith("k");
    expect((await space.send("kv.set", { key: "k", value: [1] }).reply).ok).toBe(true);
    expect(api.kvSet).toHaveBeenCalledWith("k", [1]);
    expect((await space.send("kv.delete", { key: "k" }).reply).ok).toBe(true);
    expect(api.kvDelete).toHaveBeenCalledWith("k");
    expect((await space.send("kv.keys").reply).result).toEqual(["a", "b"]);
  });

  it("refuses a kv request without a string key", async () => {
    const { space, api } = started();
    const r = await space.send("kv.get", { key: 5 }).reply;
    expect((r.error as { code: string }).code).toBe("INVALID_ARGS");
    expect(api.kvGet).not.toHaveBeenCalled();
  });

  it("passes a TOO_LARGE through", async () => {
    const { space, api } = started();
    api.kvSet.mockRejectedValueOnce(new SpaceApiError(413, { code: "TOO_LARGE", message: "too large" }));
    const r = await space.send("kv.set", { key: "k", value: "x" }).reply;
    expect(r.error).toEqual({ code: "TOO_LARGE", message: "too large" });
  });
});

describe("delegated access", () => {
  const DELEGATED: SpaceDetail = {
    ...SPACE,
    delegate_access: true,
    tools: [
      ...SPACE.tools.map((t) => ({ ...t, delegable: true })),
      { name: "github_set_token", integration: "github", integrationName: "GitHub", effect: "destructive", connected: true, delegable: false },
    ],
  };

  it("runsAsOwner: a viewer of a delegated Space, never the owner", () => {
    expect(runsAsOwner(DELEGATED)).toBe(true);
    expect(runsAsOwner({ ...DELEGATED, mine: true })).toBe(false);
    expect(runsAsOwner(SPACE)).toBe(false);
  });

  it("the confirmation names the owner whose access runs it", async () => {
    const confirm = vi.fn(async (_r: ConfirmRequest) => true);
    const { space } = started({ getSpace: () => DELEGATED, confirm });
    await space.send("call", { integration: "github", tool: "merge_pr" }).reply;
    expect(confirm.mock.calls[0][0].runAs).toBe("dev@example.com");
  });

  it("a non-delegated Space's confirmation names nobody", async () => {
    const confirm = vi.fn(async (_r: ConfirmRequest) => true);
    const { space } = started({ confirm });
    await space.send("call", { integration: "github", tool: "merge_pr" }).reply;
    expect(confirm.mock.calls[0][0]).not.toHaveProperty("runAs");
  });

  it("a tool that is not delegable is refused before any confirmation or call, with a banner", async () => {
    const onToolNotDelegable = vi.fn();
    const { space, api, opts } = started({ getSpace: () => DELEGATED, onToolNotDelegable });
    const r = await space.send("call", { integration: "github", tool: "set_token" }).reply;
    expect(r.error).toEqual({
      code: "TOOL_NOT_DELEGABLE",
      message: "github_set_token cannot run with someone else's access.",
      integration: "github",
      tool: "github_set_token",
    });
    expect(opts.confirm).not.toHaveBeenCalled();
    expect(api.call).not.toHaveBeenCalled();
    expect(onToolNotDelegable).toHaveBeenCalledWith("github_set_token", "github_set_token cannot run with someone else's access.");
  });

  it("the server's TOOL_NOT_DELEGABLE raises the same banner and keeps the bridge running", async () => {
    const onToolNotDelegable = vi.fn();
    const { space, api } = started({ getSpace: () => DELEGATED, onToolNotDelegable });
    api.call.mockRejectedValueOnce(
      new SpaceApiError(403, { code: "TOOL_NOT_DELEGABLE", message: "github_list_prs cannot run with someone else's access.", tool: "github_list_prs" })
    );
    await space.send("call", { integration: "github", tool: "list_prs" }).reply;
    expect(onToolNotDelegable).toHaveBeenCalledWith("github_list_prs", "github_list_prs cannot run with someone else's access.");
    expect((await space.send("me").reply).ok).toBe(true);
  });

  it("ACCOUNT_REQUIRED raises a banner for the integration and keeps the bridge running", async () => {
    const onAccountRequired = vi.fn();
    const { space, api } = started({ onAccountRequired });
    api.call.mockRejectedValueOnce(
      new SpaceApiError(409, { code: "ACCOUNT_REQUIRED", message: "Choose a default account in Settings.", integration: "github" })
    );
    const r = await space.send("call", { integration: "github", tool: "list_prs" }).reply;
    expect(r.error).toMatchObject({ code: "ACCOUNT_REQUIRED", message: "Choose a default account in Settings." });
    expect(onAccountRequired).toHaveBeenCalledWith("github", "Choose a default account in Settings.");
    expect((await space.send("me").reply).ok).toBe(true);
  });

  it("a confirmation names the account when the person has a choice", async () => {
    const confirm = vi.fn(async (_r: ConfirmRequest) => true);
    const { space } = started({
      confirm,
      getSpace: () => ({ ...SPACE, runsAs: [{ integration: "github", integrationName: "GitHub", label: "Work" }] }),
    });
    await space.send("call", { integration: "github", tool: "merge_pr" }).reply;
    expect(confirm.mock.calls[0][0].account).toBe("Work");
  });

  it("a delegated NOT_CONNECTED names the owner, with no connect banner", async () => {
    const onOwnerNotConnected = vi.fn();
    const { space, api, opts } = started({ getSpace: () => DELEGATED, onOwnerNotConnected });
    api.call.mockRejectedValueOnce(
      new SpaceApiError(409, { code: "NOT_CONNECTED", delegated: true, message: "dev@example.com needs to reconnect GitHub.", integration: "github" })
    );
    const r = await space.send("call", { integration: "github", tool: "list_prs" }).reply;
    expect(r.error).toMatchObject({ code: "NOT_CONNECTED", delegated: true });
    expect(onOwnerNotConnected).toHaveBeenCalledWith("github", "dev@example.com needs to reconnect GitHub.");
    expect(opts.onNotConnected).not.toHaveBeenCalled();
  });

  it("OWNER_NOT_CONNECTED answers the Space, then stops the bridge like DELEGATION_OFF", async () => {
    const onDelegationOff = vi.fn();
    const onOwnerNotConnected = vi.fn();
    const { space, api } = started({ getSpace: () => DELEGATED, onDelegationOff, onOwnerNotConnected });
    api.call.mockRejectedValueOnce(
      new SpaceApiError(409, { code: "OWNER_NOT_CONNECTED", reason: "owner_not_connected", message: "wait", integration: "github" })
    );
    const r = await space.send("call", { integration: "github", tool: "list_prs" }).reply;
    expect(r.error).toMatchObject({ code: "OWNER_NOT_CONNECTED" });
    expect(onDelegationOff).toHaveBeenCalledWith("owner_not_connected", "wait");
    expect(onOwnerNotConnected).not.toHaveBeenCalled();
    space.send("me");
    await tick();
    expect(space.replies).toHaveLength(1);
  });

  it.each(["turned_off", "tools_changed"] as const)("DELEGATION_OFF (%s) answers the Space, then stops the bridge", async (reason) => {
    const onDelegationOff = vi.fn();
    const { space, api } = started({ getSpace: () => DELEGATED, onDelegationOff });
    api.call.mockRejectedValueOnce(new SpaceApiError(403, { code: "DELEGATION_OFF", reason, message: "off" }));
    const r = await space.send("call", { integration: "github", tool: "list_prs" }).reply;
    expect(r.error).toMatchObject({ code: "DELEGATION_OFF", reason });
    expect(onDelegationOff).toHaveBeenCalledWith(reason, "off");
    space.send("me");
    await tick();
    expect(space.replies).toHaveLength(1);
  });
});


describe("video.open", () => {
  const YT = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";

  it("maps the link, checks the admin list and opens the player", async () => {
    const { space, opts } = started();
    const r = await space.send("video.open", { url: YT }).reply;
    expect(r).toMatchObject({ ok: true, result: { opened: true } });
    expect(opts.openVideo).toHaveBeenCalledWith({
      url: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
      provider: "youtube",
      host: "www.youtube-nocookie.com",
    });
  });

  it("refuses a host the admin has not allowed, naming it", async () => {
    const { space, opts } = started({ embedOrigins: vi.fn(async () => []) });
    const r = await space.send("video.open", { url: "https://vimeo.com/76979871" }).reply;
    expect(r).toMatchObject({
      ok: false,
      error: { code: "EMBED_NOT_ALLOWED", message: "An admin has not allowed videos from player.vimeo.com." },
    });
    expect(opts.openVideo).not.toHaveBeenCalled();
  });

  it("accepts a generic https link only when its origin is listed", async () => {
    const { space, opts } = started({ embedOrigins: vi.fn(async () => ["https://media.example.com/videos/"]) });
    const ok = await space.send("video.open", { url: "https://media.example.com/videos/a.mp4" }).reply;
    expect(ok).toMatchObject({ ok: true });
    const no = await space.send("video.open", { url: "https://media.example.com/other/a.mp4" }).reply;
    expect(no).toMatchObject({ ok: false, error: { code: "EMBED_NOT_ALLOWED" } });
    expect(opts.openVideo).toHaveBeenCalledTimes(1);
  });

  it.each([[undefined], [null], ["https://x.example"], [{ url: 5 }], [{}], [{ url: "http://www.youtube.com/watch?v=dQw4w9WgXcQ" }], [{ url: "javascript:alert(1)" }]])(
    "rejects payload %j as INVALID_ARGS",
    async (payload) => {
      const { space, opts } = started();
      const r = await space.send("video.open", payload).reply;
      expect(r).toMatchObject({ ok: false, error: { code: "INVALID_ARGS" } });
      expect(opts.openVideo).not.toHaveBeenCalled();
    }
  );

  it("says the link is not one the player can show", async () => {
    const { space } = started();
    const r = await space.send("video.open", { url: "https://www.youtube.com/" }).reply;
    expect(r).toMatchObject({ ok: false, error: { code: "INVALID_ARGS", message: "Not a link the player can show" } });
  });

  it("rejects an over-long link", async () => {
    const { space } = started();
    const r = await space.send("video.open", { url: "https://media.example.com/" + "a".repeat(2100) }).reply;
    expect(r).toMatchObject({ ok: false, error: { code: "INVALID_ARGS" } });
  });

  it("is not a confirmation and does not count towards the pause limit", async () => {
    const { space, opts } = started();
    for (let i = 0; i < MAX_CONFIRMATIONS + 2; i++) await space.send("video.open", { url: YT }).reply;
    expect(opts.confirm).not.toHaveBeenCalled();
    expect(opts.onPaused).not.toHaveBeenCalled();
    expect(opts.openVideo).toHaveBeenCalledTimes(MAX_CONFIRMATIONS + 2);
  });
});

describe("route", () => {
  afterEach(() => vi.useRealTimers());

  it("push and replace apply a normalised route and resolve undefined", async () => {
    const { space, opts } = started();
    expect(await space.send("route.push", { route: "/report/42" }).reply).toEqual({ __wb: 1, id: "r1", ok: true, result: undefined });
    expect(await space.send("route.replace", { route: "report/43" }).reply).toMatchObject({ ok: true, result: undefined });
    expect(opts.applyRoute).toHaveBeenNthCalledWith(1, "/report/42", "push");
    expect(opts.applyRoute).toHaveBeenNthCalledWith(2, "/report/43", "replace");
  });

  it("title cleans the text and resolves undefined", async () => {
    const { space, opts } = started();
    expect(await space.send("route.title", { title: "Report\n42" }).reply).toMatchObject({ ok: true, result: undefined });
    expect(opts.setTitle).toHaveBeenCalledWith("Report42");
  });

  it.each([
    ["route.push", undefined],
    ["route.push", { route: 5 }],
    ["route.push", { route: "/a\u0007" }],
    ["route.push", { route: "/" + "a".repeat(1000) }],
    ["route.replace", {}],
    ["route.replace", { route: "/a\u007f" }],
    ["route.title", { title: 5 }],
    ["route.title", { title: "x".repeat(201) }],
    ["route.title", null],
  ])("%s with %j is INVALID_ARGS", async (type, payload) => {
    const { space, opts } = started();
    expect(await space.send(type, payload).reply).toMatchObject({ ok: false, error: { code: "INVALID_ARGS" } });
    expect(opts.applyRoute).not.toHaveBeenCalled();
    expect(opts.setTitle).not.toHaveBeenCalled();
  });

  it("turns a push into a replace while the previous push is coalescing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { space, opts } = started();
    await space.send("route.push", { route: "/a" }).reply;
    vi.advanceTimersByTime(ROUTE_COALESCE_MS - 1);
    await space.send("route.push", { route: "/a/b" }).reply;
    vi.advanceTimersByTime(ROUTE_COALESCE_MS + 1);
    await space.send("route.push", { route: "/c" }).reply;
    expect(vi.mocked(opts.applyRoute).mock.calls).toEqual([
      ["/a", "push"],
      ["/a/b", "replace"],
      ["/c", "push"],
    ]);
  });

  it(`allows at most ${ROUTE_PUSH_LIMIT} pushes per second; extra pushes replace`, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { space, opts } = started();
    for (let i = 0; i < ROUTE_PUSH_LIMIT + 5; i++) {
      await space.send("route.push", { route: `/p${i}` }).reply;
      vi.advanceTimersByTime(ROUTE_COALESCE_MS + 1);
    }
    const modes = vi.mocked(opts.applyRoute).mock.calls.map((c) => c[1]);
    expect(modes.filter((m) => m === "push")).toHaveLength(ROUTE_PUSH_LIMIT);
    expect(modes.slice(ROUTE_PUSH_LIMIT).every((m) => m === "replace")).toBe(true);
    // Once the window has passed, pushes add entries again.
    vi.advanceTimersByTime(ROUTE_PUSH_WINDOW_MS);
    await space.send("route.push", { route: "/later" }).reply;
    expect(vi.mocked(opts.applyRoute).mock.lastCall).toEqual(["/later", "push"]);
  });

  it("replaces do not count towards the push limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { space, opts } = started();
    for (let i = 0; i < ROUTE_PUSH_LIMIT * 3; i++) await space.send("route.replace", { route: `/r${i}` }).reply;
    vi.advanceTimersByTime(ROUTE_COALESCE_MS + 1);
    await space.send("route.push", { route: "/x" }).reply;
    expect(vi.mocked(opts.applyRoute).mock.lastCall).toEqual(["/x", "push"]);
  });

  it("is not a confirmation", async () => {
    const { space, opts } = started();
    for (let i = 0; i < MAX_CONFIRMATIONS + 2; i++) await space.send("route.replace", { route: `/r${i}` }).reply;
    expect(opts.confirm).not.toHaveBeenCalled();
    expect(opts.onPaused).not.toHaveBeenCalled();
  });
});

describe("route events", () => {
  it("posts a route event on the port when the route changes outside the Space", async () => {
    const { space, bridge } = started();
    bridge.routeChanged("/back/here");
    await tick();
    expect(space.replies).toEqual([{ __wb: 1, type: "event", name: "route", route: "/back/here" }]);
  });

  it("does not echo a route the Space itself set, nor repeat the current one", async () => {
    const { space, bridge } = started({ initialRoute: () => "/start" });
    bridge.routeChanged("/start");
    await space.send("route.push", { route: "/a" }).reply;
    bridge.routeChanged("/a");
    await space.send("route.replace", { route: "/b" }).reply;
    bridge.routeChanged("/b");
    bridge.routeChanged("/c");
    bridge.routeChanged("/c");
    await tick();
    expect(space.replies.filter((r) => r.type === "event")).toEqual([{ __wb: 1, type: "event", name: "route", route: "/c" }]);
  });

  it("sends nothing before the handshake or after dispose", async () => {
    const s = setup();
    s.bridge.routeChanged("/early");
    s.load();
    const space = connect(s.contentWindow);
    s.bridge.dispose();
    s.bridge.routeChanged("/late");
    await tick();
    expect(space.replies).toEqual([]);
  });

  it("normalises the route it sends", async () => {
    const { space, bridge } = started();
    bridge.routeChanged("x");
    await tick();
    expect(space.replies).toEqual([{ __wb: 1, type: "event", name: "route", route: "/x" }]);
  });
});

describe("link.open", () => {
  it("opens a workbench path, in this tab by default", async () => {
    const { space, opts } = started();
    const r = await space.send("link.open", { url: "/s/other#/report/1" }).reply;
    expect(r).toMatchObject({ ok: true, result: { opened: true } });
    expect(opts.openLink).toHaveBeenCalledWith({ kind: "workbench", path: "/s/other#/report/1" }, false);
    expect(opts.linkOrigins).not.toHaveBeenCalled();
  });

  it("passes newTab for a workbench link", async () => {
    const { space, opts } = started();
    await space.send("link.open", { url: "https://wb.example.com/files", newTab: true }).reply;
    expect(opts.openLink).toHaveBeenCalledWith({ kind: "workbench", path: "/files" }, true);
  });

  it("opens an allowed outside link, always in a new tab", async () => {
    const { space, opts } = started();
    const r = await space.send("link.open", { url: "https://docs.example.com/guide", newTab: false }).reply;
    expect(r).toMatchObject({ ok: true, result: { opened: true } });
    expect(opts.openLink).toHaveBeenCalledWith(
      { kind: "outside", url: "https://docs.example.com/guide", host: "docs.example.com" },
      true
    );
  });

  it("answers opened false when the viewer cancels", async () => {
    const { space } = started({ openLink: vi.fn(async () => false) });
    expect(await space.send("link.open", { url: "/files" }).reply).toMatchObject({ ok: true, result: { opened: false } });
  });

  it("refuses an outside host the admin has not allowed, without opening", async () => {
    const { space, opts } = started();
    const r = await space.send("link.open", { url: "https://evil.example/x" }).reply;
    expect(r).toMatchObject({ ok: false, error: { code: "LINK_NOT_ALLOWED", message: "An admin has not allowed links to evil.example." } });
    expect(opts.openLink).not.toHaveBeenCalled();
  });

  it("treats a failed allowlist read as an empty list", async () => {
    const { space, opts } = started({ linkOrigins: vi.fn(async () => Promise.reject(new Error("down"))) });
    const r = await space.send("link.open", { url: "https://docs.example.com/" }).reply;
    expect(r).toMatchObject({ ok: false, error: { code: "LINK_NOT_ALLOWED" } });
    expect(opts.openLink).not.toHaveBeenCalled();
  });

  it.each([
    [undefined],
    [{}],
    [{ url: 5 }],
    [{ url: "" }],
    [{ url: "/files", newTab: "yes" }],
    [{ url: "//evil.example/x" }],
    [{ url: "/\\evil.example" }],
    [{ url: "javascript:alert(1)" }],
    [{ url: "data:text/html,hi" }],
    [{ url: "http://docs.example.com/" }],
    [{ url: "https://user:pw@docs.example.com/" }],
    [{ url: "https://docs.example.com:8443/" }],
    [{ url: "/" + "a".repeat(2048) }],
  ])("rejects %j as INVALID_ARGS without opening", async (payload) => {
    const { space, opts } = started();
    expect(await space.send("link.open", payload).reply).toMatchObject({ ok: false, error: { code: "INVALID_ARGS" } });
    expect(opts.openLink).not.toHaveBeenCalled();
  });

  it("is not a confirmation and does not count towards the pause limit", async () => {
    const { space, opts } = started();
    for (let i = 0; i < MAX_CONFIRMATIONS + 2; i++) await space.send("link.open", { url: "/files" }).reply;
    expect(opts.confirm).not.toHaveBeenCalled();
    expect(opts.onPaused).not.toHaveBeenCalled();
    expect(opts.openLink).toHaveBeenCalledTimes(MAX_CONFIRMATIONS + 2);
  });
});

const ACTIONS: SpaceAction[] = [
  { name: "list_orders", description: "Open orders", params: { status: { type: "string" } }, tool: "github_list_prs", integration: "github", integrationName: "GitHub", effect: "read", approval: null, flags: [] },
  { name: "refund", description: "Refund an order", tool: "github_merge_pr", integration: "github", integrationName: "GitHub", effect: "destructive", approval: "ask", flags: [] },
  { name: "note", tool: "github_create_issue", integration: "github", integrationName: "GitHub", effect: "write", approval: "ask", flags: [] },
  { name: "tag", tool: "github_create_issue", integration: "github", integrationName: "GitHub", effect: "write", approval: "auto", flags: [] },
];
const WITH_ACTIONS: SpaceDetail = { ...SPACE, has_actions: true, actions: ACTIONS };

describe("actions", () => {
  it("actions lists name, description, params and effect, without the tool", async () => {
    const { space } = started({ getSpace: () => WITH_ACTIONS });
    const r = await space.send("actions").reply;
    expect(r.ok).toBe(true);
    const list = r.result as Array<Record<string, unknown>>;
    expect(list).toHaveLength(4);
    expect(list[0]).toEqual({ name: "list_orders", description: "Open orders", params: { status: { type: "string" } }, effect: "read" });
    expect(JSON.stringify(list)).not.toContain("github_");
  });

  it("actions is empty for a Space without actions", async () => {
    const { space } = started();
    expect((await space.send("actions").reply).result).toEqual([]);
  });

  it("a read action runs without a confirmation", async () => {
    const { space, api, opts } = started({ getSpace: () => WITH_ACTIONS });
    const r = await space.send("action", { name: "list_orders", params: { status: "open" } }).reply;
    expect(r).toMatchObject({ ok: true, result: { rows: [{ id: 1 }] } });
    expect(opts.confirm).not.toHaveBeenCalled();
    expect(api.action).toHaveBeenCalledWith({ action: "list_orders", params: { status: "open" } });
  });

  it("a destructive action confirms first, shows the action and tool, and sends confirmed", async () => {
    const { space, api, opts } = started({ getSpace: () => WITH_ACTIONS });
    const r = await space.send("action", { name: "refund", params: { id: 7 }, confirmed: true }).reply;
    expect(r.ok).toBe(true);
    const req = vi.mocked(opts.confirm).mock.calls[0][0] as ConfirmRequest;
    expect(req).toMatchObject({
      tool: "github_merge_pr",
      integrationName: "GitHub",
      action: { name: "refund", description: "Refund an order" },
      params: { id: 7 },
    });
    expect(api.action).toHaveBeenCalledWith({ action: "refund", params: { id: 7 }, confirmed: true });
  });

  it("an approval ask action confirms, an auto action does not", async () => {
    const { space, opts } = started({ getSpace: () => WITH_ACTIONS });
    await space.send("action", { name: "note" }).reply;
    expect(opts.confirm).toHaveBeenCalledTimes(1);
    await space.send("action", { name: "tag" }).reply;
    expect(opts.confirm).toHaveBeenCalledTimes(1);
  });

  it("a denied confirmation never reaches the server", async () => {
    const { space, api } = started({ getSpace: () => WITH_ACTIONS, confirm: vi.fn(async () => false) });
    const r = await space.send("action", { name: "refund" }).reply;
    expect(r).toMatchObject({ ok: false, error: { code: "DENIED" } });
    expect(api.action).not.toHaveBeenCalled();
  });

  it("a page-supplied confirmed never reaches the server for an auto action", async () => {
    const { space, api } = started({ getSpace: () => WITH_ACTIONS });
    await space.send("action", { name: "tag", confirmed: true, extra: 1 }).reply;
    expect(api.action).toHaveBeenCalledWith({ action: "tag" });
  });

  it("an action the detail does not list still goes to the server", async () => {
    const { space, api } = started({ getSpace: () => WITH_ACTIONS });
    await space.send("action", { name: "newer" }).reply;
    expect(api.action).toHaveBeenCalledWith({ action: "newer" });
  });

  it("a 428 on a stale detail confirms and retries once with confirmed", async () => {
    const { space, api, opts } = started({ getSpace: () => WITH_ACTIONS });
    api.action
      .mockRejectedValueOnce(new SpaceApiError(428, { code: "CONFIRMATION_REQUIRED", message: "ask", tool: "github_merge_pr", integration: "github" }))
      .mockResolvedValueOnce({ ok: true } as never);
    const r = await space.send("action", { name: "newer", params: { a: 1 } }).reply;
    expect(r).toMatchObject({ ok: true, result: { ok: true } });
    expect(opts.confirm).toHaveBeenCalledTimes(1);
    expect(api.action).toHaveBeenNthCalledWith(2, { action: "newer", params: { a: 1 }, confirmed: true });
  });

  it("rejects a malformed action request", async () => {
    const { space, api } = started({ getSpace: () => WITH_ACTIONS });
    expect((await space.send("action", { name: "x", params: [1] }).reply).error).toMatchObject({ code: "INVALID_ARGS" });
    expect((await space.send("action", {}).reply).error).toMatchObject({ code: "INVALID_ARGS" });
    expect(api.action).not.toHaveBeenCalled();
  });

  it("passes server errors to the page with param and action", async () => {
    const { space, api } = started({ getSpace: () => WITH_ACTIONS });
    api.action.mockRejectedValueOnce(new SpaceApiError(400, { code: "INVALID_PARAMS", message: "bad", param: "status", action: "list_orders" }));
    const r = await space.send("action", { name: "list_orders" }).reply;
    expect(r.error).toMatchObject({ code: "INVALID_PARAMS", param: "status", action: "list_orders" });
  });

  it("REAUTH_REQUIRED tells the shell and the bridge keeps running", async () => {
    const onReauthRequired = vi.fn();
    const { space, api } = started({ getSpace: () => WITH_ACTIONS, onReauthRequired });
    api.action.mockRejectedValueOnce(new SpaceApiError(401, { code: "REAUTH_REQUIRED", message: "Sign in again" }));
    const r = await space.send("action", { name: "list_orders" }).reply;
    expect(r.error).toMatchObject({ code: "REAUTH_REQUIRED" });
    expect(onReauthRequired).toHaveBeenCalledWith("Sign in again");
    expect((await space.send("me").reply).ok).toBe(true);
  });

  it("NOT_CONNECTED on an action raises the connect banner from the server's integration", async () => {
    const { space, api, opts } = started({ getSpace: () => WITH_ACTIONS, onNotConnected: vi.fn() });
    api.action.mockRejectedValueOnce(new SpaceApiError(403, { code: "NOT_CONNECTED", message: "no", integration: "github" }));
    await space.send("action", { name: "list_orders" }).reply;
    expect(opts.onNotConnected).toHaveBeenCalledWith("github", "GitHub");
  });

  it("actions share the confirmation cap with tools", async () => {
    const onPaused = vi.fn();
    const { space } = started({ getSpace: () => WITH_ACTIONS, onPaused });
    for (let i = 0; i < MAX_CONFIRMATIONS + 1; i++) void space.send("action", { name: "refund" });
    await tick(60);
    expect(onPaused).toHaveBeenCalled();
  });

  it("DELEGATION_OFF with actions_required reaches the shell", async () => {
    const onDelegationOff = vi.fn();
    const { space, api } = started({ getSpace: () => WITH_ACTIONS, onDelegationOff });
    api.action.mockRejectedValueOnce(new SpaceApiError(403, { code: "DELEGATION_OFF", message: "m", reason: "actions_required" }));
    await space.send("action", { name: "list_orders" }).reply;
    expect(onDelegationOff).toHaveBeenCalledWith("actions_required", "m");
  });
});

describe("room", () => {
  function fakeRoom(over: Partial<RoomClient> = {}) {
    const client: RoomClient = {
      join: vi.fn(async () => ({
        self: { conn: "c_1", peer: "p_me", name: "Ana", owner: false, state: {}, v: 0, visible: true },
        peers: [],
        count: 2,
      })),
      leave: vi.fn(async () => undefined),
      setPresence: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
      setVisibility: vi.fn(async () => ({ name: null })),
      visibilityChanged: vi.fn(),
      dispose: vi.fn(),
      currentConn: () => "c_1",
      ...over,
    } as RoomClient;
    return client;
  }

  it("each request type reaches the room client with the right arguments", async () => {
    const client = fakeRoom();
    const { space } = started({ room: () => client });
    expect(await space.send("room.join", { ns: "doc1" }).reply).toMatchObject({ ok: true, result: { count: 2 } });
    expect(await space.send("room.presence", { ns: "doc1", patch: { x: 1 } }).reply).toMatchObject({ ok: true });
    expect(await space.send("room.presence", { ns: "doc1", patch: null }).reply).toMatchObject({ ok: true });
    expect(await space.send("room.send", { ns: "doc1", data: [1, "two"] }).reply).toMatchObject({ ok: true });
    expect(await space.send("room.send", { ns: "doc1", data: null }).reply).toMatchObject({ ok: true });
    expect(await space.send("room.leave", { ns: "doc1" }).reply).toMatchObject({ ok: true });
    expect(client.join).toHaveBeenCalledWith("doc1");
    expect(client.setPresence).toHaveBeenNthCalledWith(1, "doc1", { x: 1 });
    expect(client.setPresence).toHaveBeenNthCalledWith(2, "doc1", null);
    expect(client.send).toHaveBeenNthCalledWith(1, "doc1", [1, "two"]);
    expect(client.send).toHaveBeenNthCalledWith(2, "doc1", null);
    expect(client.leave).toHaveBeenCalledWith("doc1");
  });

  it("validates namespaces and payloads before the room client sees them", async () => {
    const client = fakeRoom();
    const { space } = started({ room: () => client });
    const bad: Array<[string, unknown]> = [
      ["room.join", {}],
      ["room.join", { ns: "" }],
      ["room.join", { ns: "x".repeat(257) }],
      ["room.join", { ns: "a\u0000" }],
      ["room.join", "doc1"],
      ["room.leave", { ns: 5 }],
      ["room.presence", { ns: "doc1", patch: [1] }],
      ["room.presence", { ns: "doc1", patch: "x" }],
      ["room.presence", { ns: "doc1" }],
      ["room.send", { ns: "doc1" }],
    ];
    for (const [type, payload] of bad) {
      expect(await space.send(type, payload).reply).toMatchObject({ ok: false, error: { code: "INVALID_ARGS" } });
    }
    expect(client.join).not.toHaveBeenCalled();
    expect(client.setPresence).not.toHaveBeenCalled();
    expect(client.send).not.toHaveBeenCalled();
  });

  it("answers ROOM_NOT_DECLARED without a room, ROOM_UNAVAILABLE when the client is missing", async () => {
    const none = started();
    expect(await none.space.send("room.join", { ns: "*" }).reply).toMatchObject({
      ok: false,
      error: { code: "ROOM_NOT_DECLARED" },
    });
    const off = started({ room: () => null, getSpace: () => ({ ...SPACE, room: true }) });
    expect(await off.space.send("room.join", { ns: "*" }).reply).toMatchObject({
      ok: false,
      error: { code: "ROOM_UNAVAILABLE" },
    });
  });

  it("maps room errors to replies, keeping retryAfterMs", async () => {
    const client = fakeRoom({
      send: vi.fn(async () => {
        throw new SpaceApiError(200, { code: "RATE_LIMITED", message: "slow down", retryAfterMs: 250 });
      }),
    });
    const { space } = started({ room: () => client });
    expect(await space.send("room.send", { ns: "doc1", data: 1 }).reply).toMatchObject({
      ok: false,
      error: { code: "RATE_LIMITED", message: "slow down", retryAfterMs: 250 },
    });
  });

  it("roomEvent posts a room event to the page, with the fixed fields winning", async () => {
    const { space, bridge } = started({ room: () => fakeRoom() });
    bridge.roomEvent("doc1", { kind: "message", from: { conn: "c_b", peer: "p_b", name: "B", owner: false }, data: { t: 1 }, seq: 3, ts: 9 });
    bridge.roomEvent("doc1", { kind: "status", state: "open", gap: true, ...({ type: "spoof", ns: "other", __wb: 2 } as object) } as never);
    await tick();
    expect(space.replies).toEqual([
      { __wb: 1, type: "event", name: "room", ns: "doc1", kind: "message", from: { conn: "c_b", peer: "p_b", name: "B", owner: false }, data: { t: 1 }, seq: 3, ts: 9 },
      { __wb: 1, type: "event", name: "room", ns: "doc1", kind: "status", state: "open", gap: true },
    ]);
  });

  it("roomEvent after dispose posts nothing, and dispose disposes the room client it used", async () => {
    const client = fakeRoom();
    const room = vi.fn(() => client);
    const { space, bridge } = started({ room });
    await space.send("room.join", { ns: "doc1" }).reply;
    bridge.dispose();
    bridge.roomEvent("doc1", { kind: "status", state: "closed" });
    await tick();
    expect(space.replies.filter((r) => r.type === "event")).toEqual([]);
    expect(client.dispose).toHaveBeenCalledTimes(1);
  });

  it("a navigation away disposes the room client; a bridge that never used rooms does not create one", async () => {
    const client = fakeRoom();
    const used = started({ room: () => client });
    await used.space.send("room.join", { ns: "doc1" }).reply;
    used.load();
    expect(client.dispose).toHaveBeenCalledTimes(1);
    const room = vi.fn(() => fakeRoom());
    const unused = started({ room });
    unused.bridge.dispose();
    expect(room).not.toHaveBeenCalled();
  });
});
