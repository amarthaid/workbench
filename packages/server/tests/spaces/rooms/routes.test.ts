import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";

let tmp: string;
vi.mock("../../../src/spaces/dir", () => ({ spacesRoot: () => tmp }));

import { config } from "../../../src/config";
import { installAuditContext } from "../../../src/audit/context";
import { signSession } from "../../../src/auth/session";
import { setApiKey } from "../../../src/auth/users";
import { setUserDisabled } from "../../../src/auth/user-status";
import { registerSpaceApiRoutes } from "../../../src/spaces/api";
import { getSpace, grantConsent, setShares, upsertSpace } from "../../../src/spaces/store";
import { createMemoryBus } from "../../../src/spaces/rooms/bus-memory";
import { createRedisBus } from "../../../src/spaces/rooms/bus-redis";
import type { RoomBus } from "../../../src/spaces/rooms/bus";
import { RoomHub, type HubTimings } from "../../../src/spaces/rooms/hub";
import { roomKey } from "../../../src/spaces/rooms/protocol";
import { resetSpacesDb, seedUser, writeSpaceFiles } from "../helpers";
import { openSse, type SseClient, type SseEvent } from "./sse";
import { deletePrefix, redisTestUrl, waitFor } from "./redis-env";

const redisUrl = await redisTestUrl();
const redisPrefix = `wb:test-${crypto.randomBytes(6).toString("hex")}:`;

const FAST: Partial<HubTimings> = { graceMs: 250, tickMs: 40, staleMs: 400, touchMs: 100, pruneMs: 100, pingMs: 15_000, recheckMs: 60_000 };

const tokens: Record<string, string> = {};
const as = (user: string) => ({ authorization: `Bearer ${tokens[user]}` });

interface Pod {
  app: FastifyInstance;
  hub: RoomHub;
  base: string;
}

const pods: Pod[] = [];
const streams: SseClient[] = [];

async function startPod(bus: RoomBus, timings: Partial<HubTimings> = FAST): Promise<Pod> {
  const hub = new RoomHub(bus, timings);
  const app = Fastify();
  installAuditContext(app);
  await registerSpaceApiRoutes(app, { roomHub: hub });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address() as { port: number };
  const pod = { app, hub, base: `http://127.0.0.1:${addr.port}` };
  pods.push(pod);
  return pod;
}

async function stream(pod: Pod, user: string, query = "", name = "r1"): Promise<SseClient> {
  const s = await openSse(`${pod.base}/api/spaces/${name}/room/events${query ? `?${query}` : ""}`, as(user));
  streams.push(s);
  return s;
}

async function ready(s: SseClient) {
  return (await s.next((e) => e.event === "ready")).data as { conn: string; peer: string; resumed: boolean; name: string | null; visible: boolean };
}

async function post(pod: Pod, user: string, body: unknown, name = "r1") {
  return pod.app.inject({ method: "POST", url: `/api/spaces/${name}/room`, headers: as(user), payload: body as object });
}

async function ops(pod: Pod, user: string, conn: string, list: unknown[], name = "r1") {
  const res = await post(pod, user, { conn, ops: list }, name);
  expect(res.statusCode).toBe(200);
  return res.json().results as any[];
}

const isRoom = (t: string, ns?: string) => (e: SseEvent) => e.event === "room" && e.data.t === t && (ns === undefined || e.data.ns === ns);

async function consentAll(name: string, users: string[]) {
  const space = (await getSpace(name))!;
  for (const u of users) await grantConsent(space, u);
}

beforeAll(() => {
  config.ROOMS_ENABLED = true;
});

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spaces-rooms-"));
  await resetSpacesDb();
  for (const [id, email] of [
    ["u1", "dev@example.com"],
    ["u2", "qa@example.com"],
    ["u3", "ops@example.com"],
  ] as const) {
    await seedUser(id, email);
    tokens[id] = await signSession({ userId: id, email });
  }
  await upsertSpace({ name: "r1", ownerId: "u1", title: "Room", tools: [], visibility: "users", room: true });
  await setShares("r1", "u1", ["qa@example.com", "ops@example.com"]);
  writeSpaceFiles(tmp, "r1", { "index.html": "<p>r1</p>" });
  await upsertSpace({ name: "plain", ownerId: "u1", title: "Plain", tools: [], visibility: "org" });
  writeSpaceFiles(tmp, "plain", { "index.html": "<p>plain</p>" });
  await consentAll("r1", ["u1", "u2", "u3"]);
});

afterEach(async () => {
  for (const s of streams.splice(0)) s.close();
  for (const p of pods.splice(0)) {
    p.hub.closeAll();
    await p.app.close();
  }
  config.ROOMS_ENABLED = true;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("GET /api/spaces/:name/room/events: refusals", () => {
  it("refuses before streaming: 404, 409, 403, 401 and 503", async () => {
    const pod = await startPod(createMemoryBus());
    await upsertSpace({ name: "priv", ownerId: "u1", title: "P", tools: [], visibility: "private", room: true });
    writeSpaceFiles(tmp, "priv", { "index.html": "x" });
    const get = (user: string | null, name: string, headers: Record<string, string> = {}) =>
      pod.app.inject({ method: "GET", url: `/api/spaces/${name}/room/events`, headers: { ...(user ? as(user) : {}), ...headers } });

    let r = await get("u2", "priv");
    expect([r.statusCode, r.json().code]).toEqual([404, "NOT_FOUND"]);
    r = await get("u2", "plain");
    expect([r.statusCode, r.json().code]).toEqual([409, "ROOM_NOT_DECLARED"]);
    await upsertSpace({ name: "r2", ownerId: "u1", title: "R2", tools: [], visibility: "org", room: true });
    writeSpaceFiles(tmp, "r2", { "index.html": "x" });
    r = await get("u2", "r2");
    expect([r.statusCode, r.json().code]).toEqual([403, "CONSENT_REQUIRED"]);
    const { apiKey } = await setApiKey("u2");
    r = await get(null, "r1", { "x-workbench-api-key": apiKey });
    expect(r.statusCode).toBe(401);
    config.ROOMS_ENABLED = false;
    r = await get("u2", "r1");
    expect([r.statusCode, r.json().code]).toEqual([503, "ROOM_UNAVAILABLE"]);
  });

  it("refuses a new stream at ROOM_MAX_STREAMS", async () => {
    const pod = await startPod(createMemoryBus());
    const prev = config.ROOM_MAX_STREAMS;
    config.ROOM_MAX_STREAMS = 1;
    try {
      await ready(await stream(pod, "u2"));
      const r = await pod.app.inject({ method: "GET", url: "/api/spaces/r1/room/events", headers: as("u3") });
      expect([r.statusCode, r.json().code]).toEqual([503, "ROOM_UNAVAILABLE"]);
    } finally {
      config.ROOM_MAX_STREAMS = prev;
    }
  });

  it("the Space detail says whether it has a room", async () => {
    const pod = await startPod(createMemoryBus());
    expect((await pod.app.inject({ method: "GET", url: "/api/spaces/r1", headers: as("u2") })).json().room).toBe(true);
    expect((await pod.app.inject({ method: "GET", url: "/api/spaces/plain", headers: as("u2") })).json().room).toBe(false);
  });
});

describe("room streams and ops (memory bus)", () => {
  it("opens hidden by default, or visible with a chosen name, with SSE headers", async () => {
    const pod = await startPod(createMemoryBus());
    const hidden = await stream(pod, "u2");
    expect(hidden.status).toBe(200);
    const r1 = await ready(hidden);
    expect(r1).toMatchObject({ resumed: false, name: null, visible: false });
    expect(r1.conn).toMatch(/^c_/);
    expect(r1.peer).toMatch(/^p_/);
    const vis = await ready(await stream(pod, "u3", "visible=1&display=%20Ana%20"));
    expect(vis).toMatchObject({ name: "Ana", visible: true });
    // An invalid name opens hidden rather than failing.
    const bad = await ready(await stream(pod, "u1", "visible=1&display=" + encodeURIComponent("a\u202Eb")));
    expect(bad).toMatchObject({ name: null, visible: false });
  });

  it("relays presence stamped with the sender's identity; a client-sent from is ignored", async () => {
    const pod = await startPod(createMemoryBus());
    const a = await stream(pod, "u2", "visible=1&display=Ana");
    const b = await stream(pod, "u3", "visible=1&display=Bo");
    const ra = await ready(a);
    const rb = await ready(b);
    expect((await ops(pod, "u2", ra.conn, [{ op: "join", ns: "doc1" }]))[0]).toMatchObject({ ok: true, peers: [], count: 0 });
    const joined = (await ops(pod, "u3", rb.conn, [{ op: "join", ns: "doc1" }]))[0];
    expect(joined.self).toMatchObject({ conn: rb.conn, peer: rb.peer, name: "Bo", owner: false, state: {} });
    expect(joined.peers).toEqual([{ conn: ra.conn, peer: ra.peer, name: "Ana", owner: false, state: {}, v: expect.any(Number) }]);
    // A saw B arrive.
    expect((await a.next(isRoom("presence", "doc1"))).data.from).toEqual({ conn: rb.conn, peer: rb.peer, name: "Bo", owner: false });

    const res = await ops(pod, "u2", ra.conn, [
      { op: "presence", ns: "doc1", patch: { x: 1, y: 2 }, from: { conn: "c_forged", name: "Owner", owner: true } },
      { op: "presence", ns: "doc1", patch: { y: null, field: "title" } },
    ]);
    expect(res).toEqual([{ ok: true }, { ok: true }]);
    const first = await b.next(isRoom("presence", "doc1"));
    expect(first.data).toMatchObject({ ns: "doc1", t: "presence", from: { conn: ra.conn, peer: ra.peer, name: "Ana", owner: false }, state: { x: 1, y: 2 } });
    expect(typeof first.data.ts).toBe("number");
    const second = await b.next(isRoom("presence", "doc1"));
    expect(second.data.state).toEqual({ x: 1, field: "title" });
    expect(second.data.v).toBeGreaterThan(first.data.v);
    expect(second.data.seq).toBeGreaterThan(first.data.seq);
    // Never echoed to the sender.
    expect(await a.none((e) => e.event === "room" && e.data.from.conn === ra.conn)).toEqual([]);
    // A late joiner's snapshot has the merged state.
    const c = await stream(pod, "u1");
    const rc = await ready(c);
    const snap = (await ops(pod, "u1", rc.conn, [{ op: "join", ns: "doc1" }]))[0];
    expect(snap.peers.find((p: any) => p.conn === ra.conn).state).toEqual({ x: 1, field: "title" });
  });

  it("relays messages with seq, not echoed, isolated by namespace", async () => {
    const pod = await startPod(createMemoryBus());
    const a = await stream(pod, "u2", "visible=1&display=Ana");
    const b = await stream(pod, "u3");
    const c = await stream(pod, "u1");
    const [ra, rb, rc] = [await ready(a), await ready(b), await ready(c)];
    await ops(pod, "u2", ra.conn, [{ op: "join", ns: "doc1" }]);
    await ops(pod, "u3", rb.conn, [{ op: "join", ns: "doc1" }]);
    await ops(pod, "u1", rc.conn, [{ op: "join", ns: "doc2" }]);
    const sent = await ops(pod, "u2", ra.conn, [{ op: "send", ns: "doc1", data: { type: "saved", text: "<img src=x onerror=alert(1)>" } }]);
    expect(sent[0]).toMatchObject({ ok: true, seq: expect.any(Number) });
    const msg = await b.next(isRoom("msg", "doc1"));
    expect(msg.data).toMatchObject({ t: "msg", seq: sent[0].seq, data: { type: "saved", text: "<img src=x onerror=alert(1)>" }, from: { conn: ra.conn, name: "Ana" } });
    expect(await c.none((e) => e.event === "room" && e.data.t !== "count")).toEqual([]);
    expect(await a.none((e) => isRoom("msg")(e))).toEqual([]);
  });

  it("a hidden viewer is counted, not listed, and cannot send or set presence", async () => {
    const pod = await startPod(createMemoryBus());
    const a = await stream(pod, "u2", "visible=1&display=Ana");
    const h = await stream(pod, "u3");
    const [ra, rh] = [await ready(a), await ready(h)];
    await ops(pod, "u3", rh.conn, [{ op: "join", ns: "doc1" }]);
    const res = await ops(pod, "u3", rh.conn, [
      { op: "presence", ns: "doc1", patch: { x: 1 } },
      { op: "send", ns: "doc1", data: "hi" },
    ]);
    expect(res.map((r) => r.code)).toEqual(["NOT_VISIBLE", "NOT_VISIBLE"]);
    const snap = (await ops(pod, "u2", ra.conn, [{ op: "join", ns: "doc1" }]))[0];
    expect(snap.peers).toEqual([]);
    expect(snap.count).toBe(1);
    // A hidden join is never announced.
    expect(await a.none((e) => e.event === "room" && e.data.t !== "count")).toEqual([]);
  });

  it("visibility: turning visible announces the viewer, numbers a duplicate name, turning hidden announces a leave", async () => {
    const pod = await startPod(createMemoryBus());
    const a = await stream(pod, "u2", "visible=1&display=Ana");
    const b = await stream(pod, "u3");
    const [ra, rb] = [await ready(a), await ready(b)];
    await ops(pod, "u2", ra.conn, [{ op: "join", ns: "doc1" }]);
    await ops(pod, "u3", rb.conn, [{ op: "join", ns: "doc1" }]);
    expect(await ops(pod, "u3", rb.conn, [{ op: "visibility", visible: true, name: "Ana" }])).toEqual([{ ok: true, name: "Ana (2)" }]);
    const shown = await a.next(isRoom("presence", "doc1"));
    expect(shown.data.from).toMatchObject({ conn: rb.conn, name: "Ana (2)" });
    expect(shown.data.state).toEqual({});
    await ops(pod, "u3", rb.conn, [{ op: "presence", ns: "doc1", patch: { cursor: [1, 2] } }]);
    expect(await ops(pod, "u3", rb.conn, [{ op: "visibility", visible: false }])).toEqual([{ ok: true, name: null }]);
    const left = await a.next(isRoom("leave", "doc1"));
    expect(left.data.from.conn).toBe(rb.conn);
    const snap = (await ops(pod, "u2", ra.conn, [{ op: "join", ns: "doc1" }]))[0];
    expect(snap.peers).toEqual([]);
    expect(snap.count).toBe(1);
    // Visible again without a name reuses the chosen one; the state was cleared.
    expect(await ops(pod, "u3", rb.conn, [{ op: "visibility", visible: true }])).toEqual([{ ok: true, name: "Ana (2)" }]);
    expect((await a.next(isRoom("presence", "doc1"))).data.state).toEqual({});
    expect((await ops(pod, "u1", (await ready(await stream(pod, "u1"))).conn, [{ op: "visibility", visible: true }]))[0].code).toBe("INVALID_DATA");
  });

  it("announces the hidden count to everyone in the room whenever it changes", async () => {
    const pod = await startPod(createMemoryBus());
    const a = await stream(pod, "u2", "visible=1&display=Ana");
    const b = await stream(pod, "u3");
    const [ra, rb] = [await ready(a), await ready(b)];
    const isCount = (n: number) => (e: SseEvent) => e.event === "room" && e.data.t === "count" && e.data.ns === "doc1" && e.data.count === n;
    await ops(pod, "u2", ra.conn, [{ op: "join", ns: "doc1" }]);
    // A hidden join: everyone gets it, the joiner included.
    const joined = (await ops(pod, "u3", rb.conn, [{ op: "join", ns: "doc1" }]))[0];
    expect(joined.count).toBe(1);
    const c1 = await a.next(isCount(1));
    expect(c1.data).toEqual({ ns: "doc1", t: "count", count: 1, ts: expect.any(Number) });
    await b.next(isCount(1));
    // Hidden to visible and back.
    await ops(pod, "u3", rb.conn, [{ op: "visibility", visible: true, name: "Bo" }]);
    await a.next(isCount(0));
    await b.next(isCount(0));
    await ops(pod, "u3", rb.conn, [{ op: "visibility", visible: false }]);
    await a.next(isCount(1));
    // A hidden leave.
    await ops(pod, "u3", rb.conn, [{ op: "leave", ns: "doc1" }]);
    await a.next(isCount(0));
    // A hidden tab whose stream ends: counted down after the grace.
    const c = await stream(pod, "u1");
    const rc = await ready(c);
    await ops(pod, "u1", rc.conn, [{ op: "join", ns: "doc1" }]);
    await a.next(isCount(1));
    c.close();
    await a.next(isCount(0), 2000);
    // A hidden member whose process died is pruned and counted down.
    const space = (await getSpace("r1"))!;
    await pod.hub.bus.putMember(roomKey(space, "doc1"), "c_ghost", JSON.stringify({ h: 1, peer: "p_ghost", ns: "doc1" }), Date.now() - 10_000);
    await a.next(isCount(0), 2000);
    expect(a.events.filter((e) => e.event === "room" && e.data.t === "leave" && e.data.from.conn === "c_ghost")).toEqual([]);
  });

  it("marks the owner, server side", async () => {
    const pod = await startPod(createMemoryBus());
    const o = await stream(pod, "u1", "visible=1&display=Owner");
    const v = await stream(pod, "u2");
    const [ro, rv] = [await ready(o), await ready(v)];
    await ops(pod, "u2", rv.conn, [{ op: "join", ns: "*" }]);
    await ops(pod, "u1", ro.conn, [{ op: "join", ns: "*" }]);
    expect((await v.next(isRoom("presence", "*"))).data.from).toMatchObject({ name: "Owner", owner: true });
  });

  it("enforces the limits", async () => {
    const pod = await startPod(createMemoryBus());
    const a = await stream(pod, "u2", "visible=1&display=Ana");
    const ra = await ready(a);
    const joins = await ops(pod, "u2", ra.conn, ["a", "b", "c", "d", "e"].map((ns) => ({ op: "join", ns })));
    expect(joins.map((r) => r.ok ? "ok" : r.code)).toEqual(["ok", "ok", "ok", "ok", "ROOM_LIMIT"]);
    // Rejoining a room it is in is not a fifth room.
    expect((await ops(pod, "u2", ra.conn, [{ op: "join", ns: "a" }]))[0].ok).toBe(true);

    const deep = (n: number): unknown => (n === 0 ? 1 : { d: deep(n - 1) });
    const res = await ops(pod, "u2", ra.conn, [
      { op: "presence", ns: "a", patch: { k: "x".repeat(1024 - 8 + 1) } },
      { op: "presence", ns: "a", patch: { k: "x".repeat(1024 - 8) } },
      { op: "presence", ns: "a", patch: [1] },
      { op: "presence", ns: "a", patch: { d: deep(8) } },
      { op: "send", ns: "a", data: "x".repeat(4095) },
      { op: "send", ns: "a", data: deep(9) },
      { op: "send", ns: "zz", data: 1 },
      { op: "presence", ns: "", patch: {} },
      { op: "nope" },
      "junk",
      { op: "visibility", visible: true, name: "x".repeat(33) },
    ]);
    expect(res.map((r) => (r.ok ? "ok" : r.code))).toEqual([
      "TOO_LARGE",
      "ok",
      "INVALID_DATA",
      "INVALID_DATA",
      "TOO_LARGE",
      "INVALID_DATA",
      "INVALID_DATA",
      "INVALID_DATA",
      "INVALID_DATA",
      "INVALID_DATA",
      "INVALID_DATA",
    ]);

    const sends = await ops(pod, "u2", ra.conn, Array.from({ length: 11 }, (_, i) => ({ op: "send", ns: "a", data: i })));
    expect(sends.slice(0, 10).every((r) => r.ok)).toBe(true);
    expect(sends[10]).toMatchObject({ ok: false, code: "RATE_LIMITED", retryAfterMs: expect.any(Number) });
    expect(sends[10].retryAfterMs).toBeGreaterThan(0);
    expect(sends[10].retryAfterMs).toBeLessThanOrEqual(1000);

    const tooMany = await post(pod, "u2", { conn: ra.conn, ops: Array.from({ length: 33 }, () => ({ op: "leave", ns: "q" })) });
    expect([tooMany.statusCode, tooMany.json().code]).toEqual([400, "INVALID_DATA"]);
    const big = await post(pod, "u2", { conn: ra.conn, ops: [{ op: "send", ns: "a", data: "x".repeat(50_000) }] });
    expect([big.statusCode, big.json().code]).toEqual([413, "TOO_LARGE"]);
    const notJson = await pod.app.inject({
      method: "POST",
      url: "/api/spaces/r1/room",
      headers: { ...as("u2"), "content-type": "application/json" },
      payload: "{nope",
    });
    expect([notJson.statusCode, notJson.json().code]).toEqual([400, "INVALID_DATA"]);
  });

  it("ROOM_FULL at 50 tabs in a room and at 5 tabs of one person", async () => {
    const pod = await startPod(createMemoryBus());
    const space = (await getSpace("r1"))!;
    const now = Date.now();
    const full = roomKey(space, "full");
    for (let i = 0; i < 50; i++) await pod.hub.bus.putMember(full, `c_seed${i}`, JSON.stringify({ h: 1, peer: `p_seed${i}`, ns: "full" }), now);
    const r = await ready(await stream(pod, "u2"));
    expect((await ops(pod, "u2", r.conn, [{ op: "join", ns: "full" }]))[0].code).toBe("ROOM_FULL");

    const conns: string[] = [];
    for (let i = 0; i < 6; i++) conns.push((await ready(await stream(pod, "u3"))).conn);
    for (const c of conns.slice(0, 5)) expect((await ops(pod, "u3", c, [{ op: "join", ns: "five" }]))[0].ok).toBe(true);
    expect((await ops(pod, "u3", conns[5], [{ op: "join", ns: "five" }]))[0].code).toBe("ROOM_FULL");
    // The refused join left no listener behind.
    expect(pod.hub.streams.get(conns[5])!.rooms.size).toBe(0);
  });

  it("a conn works only for its own user and Space: 410 CONN_GONE otherwise", async () => {
    const pod = await startPod(createMemoryBus());
    const ra = await ready(await stream(pod, "u2"));
    let r = await post(pod, "u3", { conn: ra.conn, ops: [{ op: "join", ns: "x" }] });
    expect([r.statusCode, r.json().code]).toEqual([410, "CONN_GONE"]);
    r = await post(pod, "u2", { conn: "c_unknown", ops: [{ op: "join", ns: "x" }] });
    expect([r.statusCode, r.json().code]).toEqual([410, "CONN_GONE"]);
    r = await post(pod, "u2", { conn: ra.conn, ops: [{ op: "join", ns: "x" }] }, "plain");
    expect([r.statusCode, r.json().code]).toEqual([410, "CONN_GONE"]);
    r = await pod.app.inject({ method: "POST", url: "/api/spaces/r1/room", payload: { conn: ra.conn, ops: [] } });
    expect(r.statusCode).toBe(401);
  });

  it("access revoked: removing the share kicks the stream closed, and the conn is gone", async () => {
    const pod = await startPod(createMemoryBus());
    const a = await stream(pod, "u2", "visible=1&display=Ana");
    const b = await stream(pod, "u3");
    const [ra, rb] = [await ready(a), await ready(b)];
    await ops(pod, "u2", ra.conn, [{ op: "join", ns: "doc1" }]);
    await ops(pod, "u3", rb.conn, [{ op: "join", ns: "doc1" }]);
    const patch = await pod.app.inject({ method: "PATCH", url: "/api/spaces/r1/sharing", headers: as("u1"), payload: { remove_users: ["qa@example.com"] } });
    expect(patch.statusCode).toBe(200);
    expect((await a.next((e) => e.event === "closed")).data).toEqual({ reason: "ACCESS_REVOKED" });
    await a.ended;
    // Dropped at once, no grace: the others see the leave and the conn is gone.
    expect((await b.next(isRoom("leave", "doc1"))).data.from.conn).toBe(ra.conn);
    await waitFor(() => !pod.hub.streams.has(ra.conn));
    const r = await post(pod, "u2", { conn: ra.conn, ops: [{ op: "send", ns: "doc1", data: 1 }] });
    expect(r.statusCode).toBe(410);
    // u3 still has access and stays.
    expect(pod.hub.streams.has(rb.conn)).toBe(true);
  });

  it("the periodic recheck closes the stream of a user disabled meanwhile", async () => {
    const pod = await startPod(createMemoryBus(), { ...FAST, recheckMs: 100 });
    const a = await stream(pod, "u2");
    await ready(a);
    await setUserDisabled("u2", true);
    expect((await a.next((e) => e.event === "closed", 3000)).data).toEqual({ reason: "ACCESS_REVOKED" });
  });

  it("resume within the grace keeps the conn and peers see no leave; after the grace they do", async () => {
    const pod = await startPod(createMemoryBus());
    const a = await stream(pod, "u2", "visible=1&display=Ana");
    const b = await stream(pod, "u3");
    const [ra, rb] = [await ready(a), await ready(b)];
    await ops(pod, "u2", ra.conn, [{ op: "join", ns: "doc1" }, { op: "presence", ns: "doc1", patch: { x: 1 } }]);
    await ops(pod, "u3", rb.conn, [{ op: "join", ns: "doc1" }]);
    a.close();
    await waitFor(() => !pod.hub.streams.has(ra.conn));
    const a2 = await stream(pod, "u2", `conn=${ra.conn}&visible=1&display=Ana`);
    const r2 = await ready(a2);
    expect(r2).toMatchObject({ conn: ra.conn, resumed: true, name: "Ana", visible: true });
    // Already listening to its rooms before the client rejoins.
    await ops(pod, "u3", rb.conn, [{ op: "visibility", visible: true, name: "Bo" }]);
    expect((await a2.next(isRoom("presence", "doc1"))).data.from.name).toBe("Bo");
    await new Promise((r) => setTimeout(r, FAST.graceMs! + 100));
    expect(b.events.filter(isRoom("leave"))).toEqual([]);
    // Another user cannot take the conn over.
    const thief = await ready(await stream(pod, "u3", `conn=${ra.conn}`));
    expect(thief.conn).not.toBe(ra.conn);

    a2.close();
    expect((await b.next(isRoom("leave", "doc1"), 2000)).data.from.conn).toBe(ra.conn);
    await waitFor(() => pod.hub.graces.size === 0);
    const gone = await post(pod, "u2", { conn: ra.conn, ops: [{ op: "join", ns: "doc1" }] });
    expect(gone.statusCode).toBe(410);
  });

  it("a second stream for the same conn replaces the first", async () => {
    const pod = await startPod(createMemoryBus());
    const a = await stream(pod, "u2");
    const ra = await ready(a);
    const a2 = await stream(pod, "u2", `conn=${ra.conn}`);
    expect((await ready(a2)).resumed).toBe(true);
    expect((await a.next((e) => e.event === "closed")).data).toEqual({ reason: "REPLACED" });
    expect(pod.hub.streams.size).toBe(1);
  });

  it("leaves no timers, subscriptions or map entries behind after many streams open and close", async () => {
    const pod = await startPod(createMemoryBus());
    const opened: Array<{ s: SseClient; conn: string; user: string }> = [];
    for (let i = 0; i < 30; i++) {
      const user = ["u1", "u2", "u3"][i % 3];
      const s = await stream(pod, user, i % 2 ? "visible=1&display=V" : "");
      const r = await ready(s);
      await ops(pod, user, r.conn, [{ op: "join", ns: `n${i % 4}` }, { op: "join", ns: "*" }]);
      opened.push({ s, conn: r.conn, user });
    }
    expect(pod.hub.streams.size).toBe(30);
    expect(pod.hub.roomSubs.size).toBe(5);
    // Half leave explicitly, all disconnect.
    for (const o of opened.slice(0, 15)) await ops(pod, o.user, o.conn, [{ op: "leave", ns: "*" }]);
    for (const o of opened) o.s.close();
    await waitFor(() => pod.hub.streams.size === 0);
    expect(pod.hub.roomSubs.size).toBe(0);
    await waitFor(() => pod.hub.graces.size === 0, 3000);
    expect((pod.hub as any).timer).toBeNull();
    expect((pod.hub as any).ctlOff).toBeNull();
    for (const o of opened) expect(await pod.hub.bus.getConn(o.conn)).toBeNull();
  });

  it("an unavailable bus answers 503 and closes open streams ROOM_UNAVAILABLE", async () => {
    const mem = createMemoryBus();
    let up = true;
    const bus: RoomBus = { ...mem, available: () => up };
    const pod = await startPod(bus);
    const a = await stream(pod, "u2");
    const ra = await ready(a);
    up = false;
    expect((await a.next((e) => e.event === "closed")).data).toEqual({ reason: "ROOM_UNAVAILABLE" });
    const r = await post(pod, "u2", { conn: ra.conn, ops: [{ op: "join", ns: "x" }] });
    expect([r.statusCode, r.json().code]).toEqual([503, "ROOM_UNAVAILABLE"]);
    const g = await pod.app.inject({ method: "GET", url: "/api/spaces/r1/room/events", headers: as("u2") });
    expect(g.statusCode).toBe(503);
    // The Space itself still serves.
    expect((await pod.app.inject({ method: "GET", url: "/api/spaces/r1", headers: as("u2") })).statusCode).toBe(200);
  });

  it("refuses ROOM_UNAVAILABLE with CLUSTER_ENABLED and no REDIS_URL", async () => {
    const pod = await startPod(createMemoryBus());
    const prev = [config.CLUSTER_ENABLED, config.REDIS_URL] as const;
    config.CLUSTER_ENABLED = true;
    config.REDIS_URL = undefined;
    try {
      const g = await pod.app.inject({ method: "GET", url: "/api/spaces/r1/room/events", headers: as("u2") });
      expect([g.statusCode, g.json().code]).toEqual([503, "ROOM_UNAVAILABLE"]);
    } finally {
      [config.CLUSTER_ENABLED, config.REDIS_URL] = prev;
    }
  });

  it("closes a stream whose client stops reading as SLOW", async () => {
    const pod = await startPod(createMemoryBus(), { ...FAST, maxBufferBytes: 64 });
    const a = await stream(pod, "u2", "visible=1&display=Ana");
    const b = await stream(pod, "u3");
    const [ra, rb] = [await ready(a), await ready(b)];
    await ops(pod, "u2", ra.conn, [{ op: "join", ns: "doc1" }]);
    await ops(pod, "u3", rb.conn, [{ op: "join", ns: "doc1" }]);
    // Pretend B's socket has a backlog.
    const res = (pod.hub.streams.get(rb.conn) as any).init.res;
    Object.defineProperty(res, "writableLength", { get: () => 10_000 });
    await ops(pod, "u2", ra.conn, [{ op: "send", ns: "doc1", data: "x" }]);
    await waitFor(() => !pod.hub.streams.has(rb.conn));
  });
});

describe.skipIf(!redisUrl)(redisUrl ? "rooms across two processes on one Redis" : "rooms across two processes on one Redis (SKIPPED: no Redis; set REDIS_TEST_URL or run redis on 127.0.0.1:6379)", () => {
  const buses: RoomBus[] = [];
  const bus = async () => {
    const b = createRedisBus(redisUrl!, { prefix: redisPrefix });
    await b.ready();
    buses.push(b);
    return b;
  };
  afterEach(async () => {
    for (const b of buses.splice(0)) await b.close();
  });
  afterAll(async () => {
    if (redisUrl) await deletePrefix(redisUrl, redisPrefix);
  });

  it("delivers presence and messages between viewers on different processes, and POSTs work on either", async () => {
    const p1 = await startPod(await bus());
    const p2 = await startPod(await bus());
    const a = await stream(p1, "u2", "visible=1&display=Ana");
    const b = await stream(p2, "u3", "visible=1&display=Bo");
    const [ra, rb] = [await ready(a), await ready(b)];
    await ops(p1, "u2", ra.conn, [{ op: "join", ns: "doc1" }]);
    // B's POST lands on the other process than its stream.
    const snap = (await ops(p1, "u3", rb.conn, [{ op: "join", ns: "doc1" }]))[0];
    expect(snap.peers.map((p: any) => p.name)).toEqual(["Ana"]);
    expect((await a.next(isRoom("presence", "doc1"))).data.from.name).toBe("Bo");
    await waitFor(() => p2.hub.streams.get(rb.conn)!.rooms.size === 1);
    await ops(p1, "u2", ra.conn, [{ op: "presence", ns: "doc1", patch: { x: 5 } }, { op: "send", ns: "doc1", data: "hello" }]);
    expect((await b.next(isRoom("presence", "doc1"))).data.state).toEqual({ x: 5 });
    expect((await b.next(isRoom("msg", "doc1"))).data.data).toBe("hello");
    // Isolation across processes too.
    const c = await stream(p2, "u1");
    const rc = await ready(c);
    await ops(p2, "u1", rc.conn, [{ op: "join", ns: "doc2" }]);
    await ops(p1, "u2", ra.conn, [{ op: "send", ns: "doc1", data: "again" }]);
    expect(await c.none((e) => e.event === "room" && e.data.t !== "count")).toEqual([]);
  });

  it("a member whose process stopped refreshing it is pruned and announced as a leave", async () => {
    const p1 = await startPod(await bus());
    const b = await stream(p1, "u3");
    const rb = await ready(b);
    await ops(p1, "u3", rb.conn, [{ op: "join", ns: "doc1" }]);
    const space = (await getSpace("r1"))!;
    const key = roomKey(space, "doc1");
    // A visible member written by a process that has since crashed.
    const ghost = { conn: "c_ghost", peer: "p_ghost", name: "Ghost", owner: false, state: {}, v: 3, ns: "doc1" };
    await p1.hub.bus.putMember(key, "c_ghost", JSON.stringify(ghost), Date.now() - 10_000);
    const left = await b.next(isRoom("leave", "doc1"), 3000);
    expect(left.data.from).toMatchObject({ conn: "c_ghost", name: "Ghost" });
    expect((await p1.hub.bus.members(key, 0)).map((m) => m.conn)).toEqual([rb.conn]);
  });

  it("a kick from one process closes a revoked stream on another", async () => {
    const p1 = await startPod(await bus());
    const p2 = await startPod(await bus());
    const a = await stream(p2, "u2");
    await ready(a);
    const patch = await p1.app.inject({ method: "PATCH", url: "/api/spaces/r1/sharing", headers: as("u1"), payload: { remove_users: ["qa@example.com"] } });
    expect(patch.statusCode).toBe(200);
    // The kick goes through the process's default hub; p2 hears it on the shared control channel.
    p1.hub.kick("r1");
    expect((await a.next((e) => e.event === "closed", 3000)).data).toEqual({ reason: "ACCESS_REVOKED" });
  });
});
