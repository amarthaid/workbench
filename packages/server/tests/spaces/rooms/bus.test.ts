import { describe, it, expect, afterAll, afterEach, beforeEach } from "vitest";
import crypto from "node:crypto";
import type { RoomBus } from "../../../src/spaces/rooms/bus";
import { createMemoryBus } from "../../../src/spaces/rooms/bus-memory";
import { createRedisBus } from "../../../src/spaces/rooms/bus-redis";
import { deletePrefix, redisTestUrl, waitFor } from "./redis-env";

const redisUrl = await redisTestUrl();
const prefix = `wb:test-${crypto.randomBytes(6).toString("hex")}:`;

/** The same behaviour from every bus. */
function contract(make: () => Promise<RoomBus>) {
  const open: RoomBus[] = [];
  const bus = async () => {
    const b = await make();
    open.push(b);
    return b;
  };
  afterEach(async () => {
    for (const b of open.splice(0)) await b.close();
  });
  // Redis keeps keys between tests of one run: every test uses its own names.
  let tag = "";
  beforeEach(() => {
    tag = crypto.randomBytes(4).toString("hex");
  });
  const r = (name: string) => `${name}-${tag}`;

  it("is available once connected", async () => {
    const b = await bus();
    expect(b.available()).toBe(true);
  });

  it("delivers a published payload to every subscriber of the channel, refcounted", async () => {
    const b = await bus();
    const got1: string[] = [];
    const got2: string[] = [];
    const other: string[] = [];
    const off1 = b.subscribe("room:a", (p) => got1.push(p));
    const off2 = b.subscribe("room:a", (p) => got2.push(p));
    b.subscribe("room:b", (p) => other.push(p));
    await b.ready?.();
    await b.publish("room:a", "one\n{\"x\":1}");
    await waitFor(() => got1.length === 1 && got2.length === 1);
    expect(got1).toEqual(["one\n{\"x\":1}"]);
    off1();
    await b.publish("room:a", "two");
    await waitFor(() => got2.length === 2);
    expect(got1).toHaveLength(1);
    off2();
    off2(); // a second call is a no-op
    await b.publish("room:a", "three");
    await new Promise((r) => setTimeout(r, 30));
    expect(got2).toHaveLength(2);
    expect(other).toEqual([]);
  });

  it("keeps members with their last-seen score; touch only refreshes present ones", async () => {
    const b = await bus();
    await b.putMember(r("r1"), "c1", '{"a":1}', 1000);
    await b.putMember(r("r1"), "c2", '{"a":2}', 2000);
    await b.putMember(r("r2"), "c3", '{"a":3}', 2000);
    expect(sorted(await b.members(r("r1"), 0))).toEqual([
      { conn: "c1", json: '{"a":1}' },
      { conn: "c2", json: '{"a":2}' },
    ]);
    expect(await b.members(r("r1"), 1500)).toEqual([{ conn: "c2", json: '{"a":2}' }]);
    await b.touchMember(r("r1"), "c1", 3000);
    await b.touchMember(r("r1"), "ghost", 3000);
    expect(sorted(await b.members(r("r1"), 1500)).map((m) => m.conn)).toEqual(["c1", "c2"]);
    await b.putMember(r("r1"), "c1", '{"a":9}', 3000);
    expect((await b.members(r("r1"), 0)).find((m) => m.conn === "c1")!.json).toBe('{"a":9}');
    await b.dropMember(r("r1"), "c1");
    expect((await b.members(r("r1"), 0)).map((m) => m.conn)).toEqual(["c2"]);
  });

  it("prune removes stale members once, returning them", async () => {
    const b = await bus();
    await b.putMember(r("r1"), "old", '{"h":1}', 1000);
    await b.putMember(r("r1"), "new", '{"a":1}', 5000);
    expect(await b.prune(r("r1"), 2000)).toEqual([{ conn: "old", json: '{"h":1}' }]);
    expect(await b.prune(r("r1"), 2000)).toEqual([]);
    expect((await b.members(r("r1"), 0)).map((m) => m.conn)).toEqual(["new"]);
    expect(await b.prune(r("nothing-here"), 2000)).toEqual([]);
  });

  it("stores conn records with a TTL that touch extends and drop ends", async () => {
    const b = await bus();
    await b.putConn(r("c1"), '{"u":"u1"}', 80);
    expect(await b.getConn(r("c1"))).toBe('{"u":"u1"}');
    await b.touchConn(r("c1"), 400);
    await new Promise((r) => setTimeout(r, 150));
    expect(await b.getConn(r("c1"))).toBe('{"u":"u1"}');
    await b.putConn(r("c2"), "{}", 40);
    await new Promise((r) => setTimeout(r, 120));
    expect(await b.getConn(r("c2"))).toBeNull();
    await b.dropConn(r("c1"));
    expect(await b.getConn(r("c1"))).toBeNull();
    expect(await b.getConn("never")).toBeNull();
  });

  it("counts hits in a fixed window", async () => {
    const b = await bus();
    const key = `send:${crypto.randomUUID()}`;
    const now = 10_000_250;
    for (let i = 0; i < 10; i++) expect((await b.hit(key, 10, 1000, now)).allowed).toBe(true);
    const refused = await b.hit(key, 10, 1000, now);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterMs).toBe(750);
    expect((await b.hit(key, 10, 1000, now + 750)).allowed).toBe(true);
  });
}

function sorted(list: Array<{ conn: string; json: string }>) {
  return [...list].sort((a, b) => (a.conn < b.conn ? -1 : 1));
}

describe("RoomBus: memory", () => {
  contract(async () => createMemoryBus());
});

describe.skipIf(!redisUrl)(redisUrl ? "RoomBus: redis" : "RoomBus: redis (SKIPPED: no Redis; set REDIS_TEST_URL or run redis on 127.0.0.1:6379)", () => {
  afterAll(async () => {
    if (redisUrl) await deletePrefix(redisUrl, prefix);
  });

  contract(async () => {
    const b = createRedisBus(redisUrl!, { prefix });
    await b.ready!();
    return b;
  });

  it("carries messages between two buses on one Redis (two processes)", async () => {
    const a = createRedisBus(redisUrl!, { prefix });
    const b = createRedisBus(redisUrl!, { prefix });
    try {
      await a.ready!();
      await b.ready!();
      const got: string[] = [];
      b.subscribe("room:x", (p) => got.push(p));
      await b.ready!();
      await a.publish("room:x", "hello");
      await waitFor(() => got.length === 1);
      expect(got).toEqual(["hello"]);
      await a.putMember("rx", "c1", "{}", 1);
      expect(await b.members("rx", 0)).toEqual([{ conn: "c1", json: "{}" }]);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("is unavailable and fails fast while Redis cannot be reached", async () => {
    const b = createRedisBus("redis://127.0.0.1:1", { prefix });
    try {
      expect(b.available()).toBe(false);
      const t = Date.now();
      await expect(b.publish("room:x", "x")).rejects.toThrow();
      expect(Date.now() - t).toBeLessThan(1000);
    } finally {
      await b.close();
    }
  });

  it("keeps keys under the instance prefix", async () => {
    const b = createRedisBus(redisUrl!, { prefix });
    try {
      await b.ready!();
      await b.putMember("rk", "c1", "{}", 1);
      await b.putConn("ck", "{}", 10_000);
      const { Redis } = await import("ioredis");
      const r = new Redis(redisUrl!);
      try {
        const keys = (await r.keys(`${prefix}*`)).sort();
        expect(keys).toEqual(expect.arrayContaining([`${prefix}conn:ck`, `${prefix}room:rk:m`, `${prefix}room:rk:s`]));
        expect(await r.pttl(`${prefix}room:rk:m`)).toBeGreaterThan(3_500_000);
      } finally {
        r.disconnect();
      }
    } finally {
      await b.close();
    }
  });
});

describe("roomsUsableNow", () => {
  // The Redis client is created on the first room request, so that request
  // finds it still connecting. It must wait briefly, not answer 503.
  function connecting(after: number | null): RoomBus {
    let up = false;
    const base = createMemoryBus();
    return {
      ...base,
      available: () => up,
      ready: () =>
        after === null
          ? new Promise<void>(() => {})
          : new Promise<void>((resolve) => setTimeout(() => { up = true; resolve(); }, after)),
    };
  }

  it("waits for a bus that is still connecting", async () => {
    const { roomsUsableNow } = await import("../../../src/spaces/rooms/bus");
    expect(await roomsUsableNow(connecting(30), 1000)).toEqual({ ok: true });
  });

  it("gives up after the wait and reports unavailable", async () => {
    const { roomsUsableNow } = await import("../../../src/spaces/rooms/bus");
    const t0 = Date.now();
    const r = await roomsUsableNow(connecting(null), 100);
    expect(r.ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("answers at once for a bus that is up", async () => {
    const { roomsUsableNow } = await import("../../../src/spaces/rooms/bus");
    expect(await roomsUsableNow(createMemoryBus(), 1000)).toEqual({ ok: true });
  });
});
