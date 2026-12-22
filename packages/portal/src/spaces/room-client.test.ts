import { describe, it, expect, vi } from "vitest";
import {
  createRoomClient,
  parseSse,
  ROOM_BACKOFF_MIN_MS,
  ROOM_FLUSH_MS,
  ROOM_HIDDEN_CLOSE_MS,
  type RoomClientOptions,
  type RoomOp,
  type RoomOpResult,
  type RoomPortEvent,
} from "./room-client";
import { SpaceApiError } from "../spaces-api";

/** Let promise chains (stream reads, POST results) run. */
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** A manual clock: timers run only when the test advances it. */
function fakeClock() {
  let t = 1_000_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => t,
    setTimer: ((fn: () => void, ms?: number) => {
      const id = nextId++;
      timers.set(id, { at: t + (ms ?? 0), fn });
      return id;
    }) as unknown as typeof setTimeout,
    clearTimer: ((id: number) => void timers.delete(id)) as unknown as typeof clearTimeout,
    pending: () => timers.size,
    async advance(ms: number) {
      const end = t + ms;
      for (;;) {
        await settle();
        let due: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of timers) if (entry[1].at <= end && (!due || entry[1].at < due[1].at)) due = entry;
        if (!due) break;
        timers.delete(due[0]);
        t = Math.max(t, due[1].at);
        due[1].fn();
      }
      t = end;
      await settle();
    },
  };
}

function fakeStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let done = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const enc = new TextEncoder();
  const write = (text: string) => {
    if (!done) controller.enqueue(enc.encode(text));
  };
  return {
    res: { ok: true, status: 200, body, json: async () => ({}) } as unknown as Response,
    write,
    event: (name: string, data: unknown) => write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`),
    end() {
      if (done) return;
      done = true;
      controller.close();
    },
    fail() {
      if (done) return;
      done = true;
      controller.error(new Error("network"));
    },
    get done() {
      return done;
    },
  };
}

type Post = { conn: string; ops: RoomOp[]; resolve(r: RoomOpResult[]): void; reject(e: unknown): void };

const SELF = (conn: string) => ({ conn, peer: "p_me", name: "Ana", owner: false, state: {}, v: 0 });
const BOB = { conn: "c_bob", peer: "p_bob", name: "Bob", owner: false };

function okFor(op: RoomOp, conn: string): RoomOpResult {
  if (op.op === "join") return { ok: true, self: SELF(conn), peers: [], count: 0 };
  if (op.op === "send") return { ok: true, seq: 1 };
  if (op.op === "visibility") return { ok: true, name: op.visible ? (op.name ?? null) : null };
  return { ok: true };
}

function harness(over: Partial<RoomClientOptions> = {}) {
  const clock = fakeClock();
  const streams: Array<{ query: string; signal: AbortSignal; s: ReturnType<typeof fakeStream> }> = [];
  let connectResponse: (() => Response | Promise<Response>) | null = null;
  const fetchStream = vi.fn(async (query: string, signal: AbortSignal) => {
    if (connectResponse) return connectResponse();
    const s = fakeStream();
    signal.addEventListener("abort", () => s.fail());
    streams.push({ query, signal, s });
    return s.res;
  });
  const posts: Post[] = [];
  const postOps = vi.fn(
    (conn: string, ops: RoomOp[]) =>
      new Promise<RoomOpResult[]>((resolve, reject) => posts.push({ conn, ops, resolve, reject }))
  );
  const events: Array<[string, RoomPortEvent]> = [];
  const rafQueue: Array<() => void> = [];
  let hidden = false;
  const ident = { visible: true, name: "Ana" as string | null };
  const onClosed = vi.fn();
  const onPeers = vi.fn();
  const client = createRoomClient({
    spaceName: "demo",
    fetchStream,
    postOps,
    identity: () => ({ ...ident }),
    onEvent: (ns, e) => events.push([ns, e]),
    onPeers,
    onClosed,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    raf: (cb) => void rafQueue.push(cb),
    visibility: () => (hidden ? "hidden" : "visible"),
    random: () => 0.5,
    ...over,
  });
  const last = () => streams[streams.length - 1];
  return {
    client,
    clock,
    streams,
    last,
    fetchStream,
    posts,
    postOps,
    events,
    onClosed,
    onPeers,
    ident,
    setHidden(v: boolean) {
      hidden = v;
      client.visibilityChanged();
    },
    failConnect(fn: (() => Response | Promise<Response>) | null) {
      connectResponse = fn;
    },
    runRaf() {
      for (const cb of rafQueue.splice(0)) cb();
    },
    /** The stream says ready. */
    async ready(data: Partial<{ conn: string; peer: string; resumed: boolean; name: string | null; visible: boolean }> = {}) {
      last().s.event("ready", { conn: "c_1", peer: "p_me", resumed: false, name: "Ana", visible: true, ...data });
      await settle();
    },
    /** Answer the oldest unanswered POST with ok results (or the given ones). */
    async answer(results?: RoomOpResult[]) {
      const p = posts.shift()!;
      p.resolve(results ?? p.ops.map((op) => okFor(op, p.conn)));
      await settle();
      return p;
    },
    statuses: (ns: string) =>
      events.filter(([n, e]) => n === ns && e.kind === "status").map(([, e]) => e as Extract<RoomPortEvent, { kind: "status" }>),
    presences: (ns: string) =>
      events.filter(([n, e]) => n === ns && e.kind === "presence").map(([, e]) => e as Extract<RoomPortEvent, { kind: "presence" }>),
  };
}

/** A client that has joined `ns` and had its join answered. */
async function joinedHarness(ns = "doc1", over: Partial<RoomClientOptions> = {}, ready = {}) {
  const h = harness(over);
  const joined = h.client.join(ns);
  await settle();
  await h.ready(ready);
  await h.clock.advance(0);
  await h.answer();
  await joined;
  await h.clock.advance(ROOM_FLUSH_MS);
  return { ...h, joined };
}

const env = (e: Record<string, unknown>) => ({ ns: "doc1", from: BOB, seq: 1, ts: 5, ...e });

describe("parseSse", () => {
  it("reads event and data, joins multi-line data, skips comments", () => {
    expect(parseSse("event: room\ndata: {\"a\":1}")).toEqual({ event: "room", data: "{\"a\":1}" });
    expect(parseSse(": ping")).toBeNull();
    expect(parseSse("event: x\ndata: a\ndata: b")).toEqual({ event: "x", data: "a\nb" });
    expect(parseSse("data: only")).toBeNull();
  });
});

describe("RoomClient: connecting", () => {
  it("opens no stream until the first join, then waits for ready before posting", async () => {
    const h = harness();
    await h.clock.advance(5_000);
    expect(h.fetchStream).not.toHaveBeenCalled();
    const joined = h.client.join("doc1");
    await settle();
    expect(h.fetchStream).toHaveBeenCalledTimes(1);
    expect(h.streams[0].query).toBe("visible=1&display=Ana");
    expect(h.statuses("doc1")).toEqual([{ kind: "status", state: "connecting" }]);
    await h.clock.advance(1_000);
    expect(h.postOps).not.toHaveBeenCalled();
    await h.ready();
    await h.clock.advance(0);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0].conn).toBe("c_1");
    expect(h.posts[0].ops).toEqual([{ op: "join", ns: "doc1" }]);
    await h.answer([{ ok: true, self: SELF("c_1"), peers: [{ ...BOB, state: { x: 1 }, v: 2 }], count: 3 }]);
    expect(await joined).toEqual({
      self: { ...SELF("c_1"), visible: true },
      peers: [{ ...SELF("c_1"), state: {} }, { ...BOB, state: { x: 1 }, v: 2 }],
      count: 3,
    });
    expect(h.statuses("doc1")).toEqual([
      { kind: "status", state: "connecting" },
      { kind: "status", state: "open" },
    ]);
  });

  it("a hidden identity opens with visible=0 and no name, and lists no self entry", async () => {
    const h = harness();
    h.ident.visible = false;
    h.ident.name = null;
    const joined = h.client.join("*");
    await settle();
    expect(h.streams[0].query).toBe("visible=0");
    await h.ready({ visible: false, name: null });
    await h.clock.advance(0);
    await h.answer();
    expect((await joined).peers).toEqual([]);
  });

  it("join of a held namespace is one join; a fifth room is ROOM_LIMIT locally", async () => {
    const h = harness();
    const a = h.client.join("a");
    const a2 = h.client.join("a");
    expect(a2).toBe(a);
    h.client.join("b");
    h.client.join("c");
    h.client.join("d");
    await expect(h.client.join("e")).rejects.toMatchObject({ code: "ROOM_LIMIT" });
    await settle();
    await h.ready();
    await h.clock.advance(0);
    expect(h.posts[0].ops.map((o) => o.op === "join" && o.ns)).toEqual(["a", "b", "c", "d"]);
  });

  it("a join refused by the server rejects and frees the namespace", async () => {
    const h = harness();
    const joined = h.client.join("doc1");
    await settle();
    await h.ready();
    await h.clock.advance(0);
    await h.answer([{ ok: false, code: "ROOM_FULL", message: "full" }]);
    await expect(joined).rejects.toMatchObject({ code: "ROOM_FULL" });
    expect(h.statuses("doc1").slice(-1)[0]).toEqual({ kind: "status", state: "closed", reason: "ROOM_FULL" });
    await h.clock.advance(ROOM_FLUSH_MS);
    const again = h.client.join("doc1");
    await h.clock.advance(0);
    expect(h.posts[0].ops).toEqual([{ op: "join", ns: "doc1" }]);
    await h.answer();
    await again;
  });
});

describe("RoomClient: sending", () => {
  it("coalesces presence per namespace into one merged op per flush", async () => {
    const h = await joinedHarness();
    const p1 = h.client.setPresence("doc1", { cursor: { x: 1 }, field: "title" });
    const p2 = h.client.setPresence("doc1", { cursor: { x: 2 } });
    const p3 = h.client.setPresence("doc1", { field: null, draft: "hi" });
    await h.clock.advance(0);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0].ops).toEqual([{ op: "presence", ns: "doc1", patch: { cursor: { x: 2 }, draft: "hi" } }]);
    await h.answer();
    await Promise.all([p1, p2, p3]);
  });

  it("sends only what changed, null for removed keys, and setPresence(null) clears", async () => {
    const h = await joinedHarness();
    void h.client.setPresence("doc1", { a: 1, b: 2 });
    await h.clock.advance(0);
    await h.answer();
    await h.clock.advance(ROOM_FLUSH_MS);
    void h.client.setPresence("doc1", { a: null });
    void h.client.setPresence("doc1", { c: 3, b: 2 });
    await h.clock.advance(0);
    expect(h.posts[0].ops).toEqual([{ op: "presence", ns: "doc1", patch: { a: null, c: 3 } }]);
    await h.answer();
    await h.clock.advance(ROOM_FLUSH_MS);
    void h.client.setPresence("doc1", null);
    void h.client.setPresence("doc1", { d: 4 });
    await h.clock.advance(0);
    expect(h.posts[0].ops).toEqual([{ op: "presence", ns: "doc1", patch: { b: null, c: null, d: 4 } }]);
    await h.answer();
    await h.clock.advance(ROOM_FLUSH_MS);
    // No change: no request at all.
    await h.client.setPresence("doc1", { d: 4 });
    await h.clock.advance(ROOM_FLUSH_MS);
    expect(h.posts).toHaveLength(0);
  });

  it("posts at most once per 100 ms with one request in flight", async () => {
    const h = await joinedHarness();
    void h.client.send("doc1", { n: 1 });
    await h.clock.advance(0);
    expect(h.posts).toHaveLength(1);
    void h.client.send("doc1", { n: 2 });
    void h.client.setPresence("doc1", { x: 1 });
    await h.clock.advance(ROOM_FLUSH_MS * 3);
    // Still in flight: nothing else goes out.
    expect(h.posts).toHaveLength(1);
    await h.answer();
    await h.clock.advance(0);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0].ops).toEqual([
      { op: "send", ns: "doc1", data: { n: 2 } },
      { op: "presence", ns: "doc1", patch: { x: 1 } },
    ]);
    await h.answer();
    void h.client.send("doc1", { n: 3 });
    await h.clock.advance(ROOM_FLUSH_MS - 1);
    expect(h.posts).toHaveLength(0);
    await h.clock.advance(1);
    expect(h.posts).toHaveLength(1);
  });

  it("keeps send order and rejects a refused op with its code and retryAfterMs", async () => {
    const h = await joinedHarness();
    const a = h.client.send("doc1", "a");
    const b = h.client.send("doc1", "b");
    await h.clock.advance(0);
    expect(h.posts[0].ops).toEqual([
      { op: "send", ns: "doc1", data: "a" },
      { op: "send", ns: "doc1", data: "b" },
    ]);
    await h.answer([{ ok: true, seq: 1 }, { ok: false, code: "RATE_LIMITED", message: "slow", retryAfterMs: 300 }]);
    await expect(a).resolves.toBeUndefined();
    const err = await b.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SpaceApiError);
    expect(err).toMatchObject({ code: "RATE_LIMITED", message: "slow", retryAfterMs: 300 });
  });

  it("a hidden viewer's presence and sends fail with NOT_VISIBLE without a request", async () => {
    const h = await joinedHarness("doc1", {}, { visible: false, name: null });
    await expect(h.client.setPresence("doc1", { x: 1 })).rejects.toMatchObject({ code: "NOT_VISIBLE" });
    await expect(h.client.send("doc1", 1)).rejects.toMatchObject({ code: "NOT_VISIBLE" });
    await h.clock.advance(ROOM_FLUSH_MS);
    expect(h.posts).toHaveLength(0);
  });

  it("ops on a namespace that is not held are refused", async () => {
    const h = await joinedHarness();
    await expect(h.client.send("other", 1)).rejects.toMatchObject({ code: "INVALID_ARGS" });
    await expect(h.client.setPresence("other", {})).rejects.toMatchObject({ code: "INVALID_ARGS" });
  });

  it("leave posts a leave op and stops delivering that namespace", async () => {
    const h = await joinedHarness();
    const left = h.client.leave("doc1");
    await h.clock.advance(0);
    expect(h.posts[0].ops).toEqual([{ op: "leave", ns: "doc1" }]);
    await h.answer();
    await left;
    h.last().s.event("room", env({ t: "msg", data: 1 }));
    await settle();
    expect(h.events.filter(([, e]) => e.kind === "message")).toHaveLength(0);
    await expect(h.client.leave("doc1")).resolves.toBeUndefined();
  });

  it("setVisibility posts a visibility op, answers the server's name, and resends presence", async () => {
    const h = await joinedHarness("doc1", {}, { visible: false, name: null });
    await expect(h.client.setPresence("doc1", { x: 1 })).rejects.toMatchObject({ code: "NOT_VISIBLE" });
    const v = h.client.setVisibility(true, "Ana");
    await h.clock.advance(0);
    expect(h.posts[0].ops).toEqual([{ op: "visibility", visible: true, name: "Ana" }]);
    await h.answer([{ ok: true, name: "Ana (2)" }]);
    expect(await v).toEqual({ name: "Ana (2)" });
    await h.clock.advance(ROOM_FLUSH_MS);
    expect(h.posts[0].ops).toEqual([{ op: "presence", ns: "doc1", patch: { x: 1 } }]);
  });
});

describe("RoomClient: receiving", () => {
  it("keeps the highest version per conn and delivers presence once per frame", async () => {
    const h = await joinedHarness();
    h.runRaf();
    h.events.length = 0;
    const s = h.last().s;
    s.event("room", env({ t: "presence", v: 3, state: { x: 3 } }));
    s.event("room", env({ t: "presence", v: 4, state: { x: 4 } }));
    s.event("room", env({ t: "presence", v: 2, state: { x: 2 } }));
    await settle();
    expect(h.presences("doc1")).toHaveLength(0);
    h.runRaf();
    expect(h.presences("doc1")).toEqual([
      {
        kind: "presence",
        peers: [{ ...SELF("c_1") }, { ...BOB, state: { x: 4 }, v: 4 }],
        count: 0,
      },
    ]);
    expect(h.onPeers).toHaveBeenLastCalledWith("doc1", h.presences("doc1")[0].peers, 0);
    h.runRaf();
    expect(h.presences("doc1")).toHaveLength(1);
  });

  it("a leave removes a conn unless a higher version arrives later", async () => {
    const h = await joinedHarness();
    const s = h.last().s;
    s.event("room", env({ t: "presence", v: 3, state: {} }));
    s.event("room", env({ t: "leave", v: 3 }));
    s.event("room", env({ t: "presence", v: 3, state: { late: true } }));
    await settle();
    h.runRaf();
    expect((h.presences("doc1").slice(-1)[0] as { peers: Array<{ conn: string }> }).peers.map((p) => p.conn)).toEqual(["c_1"]);
    s.event("room", env({ t: "presence", v: 5, state: { back: true } }));
    await settle();
    h.runRaf();
    expect((h.presences("doc1").slice(-1)[0] as { peers: Array<{ conn: string }> }).peers.map((p) => p.conn)).toEqual([
      "c_1",
      "c_bob",
    ]);
  });

  it("a count envelope updates the hidden-viewer count and redelivers presence", async () => {
    const h = await joinedHarness();
    h.runRaf();
    h.events.length = 0;
    const s = h.last().s;
    s.event("room", { ns: "doc1", t: "count", count: 3, ts: 1 });
    s.event("room", { ns: "doc1", t: "count", count: -1, ts: 2 });
    s.event("room", { ns: "doc2", t: "count", count: 9, ts: 3 });
    await settle();
    h.runRaf();
    const got = h.presences("doc1");
    expect(got).toHaveLength(1);
    expect(got[0].count).toBe(3);
    expect(h.presences("doc2")).toHaveLength(0);
  });

  it("passes messages through at once, untouched", async () => {
    const h = await joinedHarness();
    const data = { text: "<img src=x onerror=alert(1)>", nested: { a: [1, 2] } };
    h.last().s.event("room", env({ t: "msg", seq: 9, ts: 77, data }));
    await settle();
    expect(h.events.filter(([, e]) => e.kind === "message")).toEqual([
      ["doc1", { kind: "message", from: BOB, data, seq: 9, ts: 77 }],
    ]);
  });

  it("ignores envelopes for other namespaces, its own conn, and malformed frames", async () => {
    const h = await joinedHarness();
    h.events.length = 0;
    const s = h.last().s;
    s.event("room", env({ ns: "doc2", t: "msg", data: 1 }));
    s.event("room", env({ t: "msg", data: 1, from: { ...BOB, conn: "c_1" } }));
    s.event("room", env({ t: "msg", data: 1, from: "nope" }));
    s.event("room", env({ t: "what", data: 1 }));
    s.write("event: room\ndata: {not json\n\n");
    await settle();
    h.runRaf();
    expect(h.events).toEqual([]);
  });

  it("buffers envelopes that arrive before the join result and applies the newer ones", async () => {
    const h = harness();
    const joined = h.client.join("doc1");
    await settle();
    await h.ready();
    await h.clock.advance(0);
    const s = h.last().s;
    s.event("room", env({ t: "presence", v: 2, state: { old: true } }));
    s.event("room", env({ t: "presence", v: 4, state: { fresh: true } }));
    await settle();
    await h.answer([{ ok: true, self: SELF("c_1"), peers: [{ ...BOB, state: { snap: true }, v: 3 }], count: 1 }]);
    const r = await joined;
    expect(r.peers).toEqual([SELF("c_1"), { ...BOB, state: { fresh: true }, v: 4 }]);
  });
});

describe("RoomClient: reconnecting", () => {
  it("reconnects with jittered backoff and ?conn=, replays joins and presence, reports a gap", async () => {
    const h = await joinedHarness();
    void h.client.setPresence("doc1", { x: 1 });
    await h.clock.advance(0);
    await h.answer();
    h.events.length = 0;
    h.last().s.end();
    await settle();
    expect(h.statuses("doc1")).toEqual([{ kind: "status", state: "connecting" }]);
    // random() = 0.5 puts the first retry at 75% of the minimum backoff.
    await h.clock.advance(ROOM_BACKOFF_MIN_MS * 0.75 - 1);
    expect(h.streams).toHaveLength(1);
    await h.clock.advance(1);
    expect(h.streams).toHaveLength(2);
    expect(h.streams[1].query).toBe("conn=c_1&visible=1&display=Ana");
    await h.ready({ resumed: true });
    await h.clock.advance(0);
    expect(h.posts[0].ops).toEqual([
      { op: "join", ns: "doc1" },
      { op: "presence", ns: "doc1", patch: { x: 1 } },
    ]);
    await h.answer();
    expect(h.statuses("doc1").slice(-1)[0]).toEqual({ kind: "status", state: "open", gap: true });
  });

  it("backs off further on repeated failures and drops ?conn= after 10 s", async () => {
    const h = await joinedHarness();
    h.failConnect(() => Promise.reject(new TypeError("offline")));
    h.last().s.fail();
    await settle();
    // 375, 750, 1500, 3000, 6000 ms: the fifth retry is past the grace window.
    await h.clock.advance(375 + 750 + 1500 + 3000);
    expect(h.fetchStream).toHaveBeenCalledTimes(5);
    expect(h.fetchStream.mock.calls[4][0]).toContain("conn=c_1");
    h.failConnect(null);
    await h.clock.advance(6000);
    expect(h.fetchStream).toHaveBeenCalledTimes(6);
    expect(h.last().query).toBe("visible=1&display=Ana");
  });

  it("a final close stops retrying and closes every namespace", async () => {
    const h = await joinedHarness();
    const other = h.client.join("doc2");
    await h.clock.advance(0);
    h.last().s.event("closed", { reason: "ACCESS_REVOKED" });
    await settle();
    await expect(other).rejects.toMatchObject({ code: "ACCESS_REVOKED" });
    expect(h.statuses("doc1").slice(-1)[0]).toEqual({ kind: "status", state: "closed", reason: "ACCESS_REVOKED" });
    expect(h.statuses("doc2").slice(-1)[0]).toEqual({ kind: "status", state: "closed", reason: "ACCESS_REVOKED" });
    expect(h.onClosed).toHaveBeenCalledWith("ACCESS_REVOKED");
    await h.clock.advance(60_000);
    expect(h.fetchStream).toHaveBeenCalledTimes(1);
    await expect(h.client.join("doc3")).rejects.toMatchObject({ code: "ACCESS_REVOKED" });
    await expect(h.client.send("doc1", 1)).rejects.toMatchObject({ code: "ACCESS_REVOKED" });
  });

  it.each([
    [409, "ROOM_NOT_DECLARED"],
    [403, "CONSENT_REQUIRED"],
    [404, "NOT_FOUND"],
  ])("a %i on connect is final (%s)", async (status, code) => {
    const h = harness();
    h.failConnect(() => ({ ok: false, status, body: null, json: async () => ({ code, message: "no" }) }) as unknown as Response);
    const joined = h.client.join("doc1");
    await expect(joined).rejects.toMatchObject({ code });
    expect(h.onClosed).toHaveBeenCalledWith(code);
    await h.clock.advance(60_000);
    expect(h.fetchStream).toHaveBeenCalledTimes(1);
  });

  it("a 503 on connect is retried", async () => {
    const h = harness();
    h.failConnect(() => ({ ok: false, status: 503, body: null, json: async () => ({ code: "ROOM_UNAVAILABLE" }) }) as unknown as Response);
    void h.client.join("doc1");
    await settle();
    await h.clock.advance(ROOM_BACKOFF_MIN_MS);
    expect(h.fetchStream).toHaveBeenCalledTimes(2);
    expect(h.onClosed).not.toHaveBeenCalled();
  });

  it("a whole-request ROOM_NOT_DECLARED on a POST is final", async () => {
    const h = await joinedHarness();
    const sent = h.client.send("doc1", 1);
    await h.clock.advance(0);
    h.posts.shift()!.reject(new SpaceApiError(409, { code: "ROOM_NOT_DECLARED", message: "no room" }));
    await expect(sent).rejects.toMatchObject({ code: "ROOM_NOT_DECLARED" });
    await settle();
    expect(h.onClosed).toHaveBeenCalledWith("ROOM_NOT_DECLARED");
    expect(h.last().s.done).toBe(true);
  });

  it("CONN_GONE on a POST reconnects without ?conn= and rejoins", async () => {
    const h = await joinedHarness();
    const sent = h.client.send("doc1", 1);
    await h.clock.advance(0);
    h.posts.shift()!.reject(new SpaceApiError(410, { code: "CONN_GONE", message: "gone" }));
    await expect(sent).rejects.toMatchObject({ code: "CONN_GONE" });
    await h.clock.advance(ROOM_BACKOFF_MIN_MS);
    expect(h.streams).toHaveLength(2);
    expect(h.last().query).toBe("visible=1&display=Ana");
    await h.ready({ conn: "c_2" });
    await h.clock.advance(0);
    expect(h.posts[0]).toMatchObject({ conn: "c_2", ops: [{ op: "join", ns: "doc1" }] });
  });
});

describe("RoomClient: hidden tab", () => {
  it("drops presence while hidden, closes after 60 s, and resumes with the latest presence when visible", async () => {
    const h = await joinedHarness();
    h.setHidden(true);
    await expect(h.client.setPresence("doc1", { x: 1 })).resolves.toBeUndefined();
    await h.client.setPresence("doc1", { x: 2 });
    await h.clock.advance(ROOM_FLUSH_MS * 5);
    expect(h.posts).toHaveLength(0);
    // Messages still go out while hidden.
    void h.client.send("doc1", "still here");
    await h.clock.advance(0);
    expect(h.posts[0].ops).toEqual([{ op: "send", ns: "doc1", data: "still here" }]);
    await h.answer();
    await h.clock.advance(ROOM_HIDDEN_CLOSE_MS);
    expect(h.last().s.done).toBe(true);
    await h.clock.advance(60_000);
    expect(h.streams).toHaveLength(1);
    h.setHidden(false);
    await settle();
    expect(h.streams).toHaveLength(2);
    await h.ready({ conn: "c_2" });
    await h.clock.advance(0);
    expect(h.posts[0].ops).toEqual([
      { op: "join", ns: "doc1" },
      { op: "presence", ns: "doc1", patch: { x: 2 } },
    ]);
  });

  it("coming back before 60 s keeps the stream and sends the held presence", async () => {
    const h = await joinedHarness();
    h.setHidden(true);
    await h.client.setPresence("doc1", { x: 1 });
    await h.clock.advance(30_000);
    h.setHidden(false);
    await h.clock.advance(ROOM_HIDDEN_CLOSE_MS);
    expect(h.streams).toHaveLength(1);
    expect(h.last().s.done).toBe(false);
    expect(h.posts[0].ops).toEqual([{ op: "presence", ns: "doc1", patch: { x: 1 } }]);
  });
});

describe("RoomClient: dispose", () => {
  it("aborts the stream and sends nothing more", async () => {
    const h = await joinedHarness();
    void h.client.send("doc1", 1).catch(() => {});
    h.client.dispose();
    await h.clock.advance(60_000);
    expect(h.last().s.done).toBe(true);
    expect(h.posts).toHaveLength(0);
    expect(h.streams).toHaveLength(1);
    expect(h.clock.pending()).toBe(0);
  });
});

describe("RoomClient: failures in flight", () => {
  it("a network failure on a POST rejects its sends, retries the join after a pause", async () => {
    const h = harness();
    const joined = h.client.join("doc1");
    await settle();
    await h.ready();
    await h.clock.advance(0);
    h.posts.shift()!.reject(new SpaceApiError(0, { code: "UPSTREAM_ERROR", message: "Network request failed" }));
    await settle();
    await h.clock.advance(ROOM_BACKOFF_MIN_MS * 2 - 1);
    expect(h.posts).toHaveLength(0);
    await h.clock.advance(1);
    expect(h.posts[0].ops).toEqual([{ op: "join", ns: "doc1" }]);
    await h.answer();
    await expect(joined).resolves.toMatchObject({ count: 0 });
    expect(h.onClosed).not.toHaveBeenCalled();
  });

  it("leaving a room whose rejoin is still queued sends only the leave", async () => {
    const h = await joinedHarness();
    h.last().s.end();
    await settle();
    await h.clock.advance(ROOM_BACKOFF_MIN_MS);
    await h.ready({ resumed: true });
    const left = h.client.leave("doc1");
    await h.clock.advance(0);
    expect(h.posts[0].ops).toEqual([{ op: "leave", ns: "doc1" }]);
    await h.answer();
    await left;
  });
});
