import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Consumer } from "kafkajs";
import type { AuditEvent } from "@a-workbench/shared";
import { db } from "../src/db";
import { decodeEvent, startAuditConsumer, startAuditConsumerWithRetry, storeMessages } from "../src/audit/consumer";
import { encodeEvent } from "../src/audit/kafka";
import { insertAuditEvent } from "../src/audit/store";

const ev = (id: string, extra: Partial<AuditEvent> = {}): AuditEvent => ({
  event_id: id,
  user_id: "alice",
  action: "EXECUTE",
  success: true,
  timestamp: "2024-01-01T00:00:00Z",
  ...extra,
});
const msg = (e: AuditEvent) => encodeEvent(e).value;
const ids = async () => (await db.all<{ event_id: string }>("SELECT event_id FROM audit_log ORDER BY id")).map((r) => r.event_id);

beforeEach(async () => {
  await db.exec("DELETE FROM audit_log");
});

describe("insertAuditEvent", () => {
  it("stores an event once, however often it is written", async () => {
    expect(await insertAuditEvent(db, ev("e-1"))).toBe("inserted");
    expect(await insertAuditEvent(db, ev("e-1"))).toBe("duplicate");
    expect(await ids()).toEqual(["e-1"]);
  });

  it("a duplicate does not get a second payload row", async () => {
    const e = ev("e-1", { args: '{"q":1}', args_bytes: 7, args_truncated: false });
    await insertAuditEvent(db, e);
    await insertAuditEvent(db, e);
    const n = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_payload");
    expect(Number(n?.n)).toBe(1);
  });

  it("events without an id (rows from before the column) never collide", async () => {
    const { event_id: _drop, ...bare } = ev("x");
    expect(await insertAuditEvent(db, bare)).toBe("inserted");
    expect(await insertAuditEvent(db, bare)).toBe("inserted");
  });

  it("keeps the event's own time, not the time it was stored", async () => {
    await insertAuditEvent(db, ev("e-1", { timestamp: "2024-03-01T12:00:00Z" }));
    const row = await db.get<{ created_at: number }>("SELECT created_at FROM audit_log");
    expect(Number(row?.created_at)).toBe(Date.UTC(2024, 2, 1, 12) / 1000);
  });
});

describe("decodeEvent", () => {
  it("returns the event without the wire mark", () => {
    expect(decodeEvent(msg(ev("e-1")))).toEqual(ev("e-1"));
  });
  it("a message not marked for storing is not ours: the old Kafka copy, or an old pod mid-deploy", () => {
    expect(decodeEvent(JSON.stringify({ ...ev("abc-1") }))).toBeNull();
  });
  it.each([
    ["empty", ""],
    ["not JSON", "{nope"],
    ["no event_id", JSON.stringify({ persist: true, user_id: "u", action: "EXECUTE", success: true, timestamp: "2024-01-01T00:00:00Z" })],
    ["success not boolean", JSON.stringify({ ...ev("e"), persist: true, success: 1 })],
    ["bad timestamp", JSON.stringify({ ...ev("e"), persist: true, timestamp: "yesterday" })],
  ])("refuses %s", (_name, value) => {
    expect(() => decodeEvent(value)).toThrow();
  });
});

describe("storeMessages", () => {
  const quiet = () => undefined;

  it("stores a batch, skips what is not marked, drops what is not an event", async () => {
    const r = await storeMessages(db, [msg(ev("e-1")), JSON.stringify(ev("old-copy")), "{broken", msg(ev("e-2")), null], quiet);
    expect(r).toEqual({ inserted: 2, duplicate: 0, skipped: 1, invalid: 2 });
    expect(await ids()).toEqual(["e-1", "e-2"]);
  });

  it("a replayed batch changes nothing", async () => {
    const batch = [msg(ev("e-1")), msg(ev("e-2"))];
    await storeMessages(db, batch, quiet);
    expect(await storeMessages(db, batch, quiet)).toEqual({ inserted: 0, duplicate: 2, skipped: 0, invalid: 0 });
    expect(await ids()).toEqual(["e-1", "e-2"]);
  });

  it("an event the fallback already wrote is not written again by the consumer", async () => {
    await insertAuditEvent(db, ev("e-1"), { payloadBestEffort: true });
    expect((await storeMessages(db, [msg(ev("e-1"))], quiet)).duplicate).toBe(1);
    expect(await ids()).toEqual(["e-1"]);
  });

  it("one row the database refuses does not take the rest of the batch with it", async () => {
    const warnings: string[] = [];
    // duration_ms is INTEGER: a value that does not fit is a data error (class 22).
    const bad = ev("e-bad", { duration_ms: 9_999_999_999 });
    const r = await storeMessages(db, [msg(ev("e-1")), msg(bad), msg(ev("e-2"))], (m) => void warnings.push(m));
    expect(r).toEqual({ inserted: 2, duplicate: 0, skipped: 0, invalid: 1 });
    expect(await ids()).toEqual(["e-1", "e-2"]);
    expect(warnings.join()).toMatch(/dropping event e-bad/);
  });

  it("a database that is down throws, so the offsets are not committed", async () => {
    const spy = vi.spyOn(db, "transaction").mockRejectedValue(Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }));
    await expect(storeMessages(db, [msg(ev("e-1"))], quiet)).rejects.toThrow("connection refused");
    spy.mockRestore();
    expect(await ids()).toEqual([]);
  });

  it("stores the captured payload with its event", async () => {
    await storeMessages(db, [msg(ev("e-1", { args: '{"a":1}', args_bytes: 7, result: "ok", result_bytes: 2, result_truncated: true }))], quiet);
    const row = await db.get<{ args: string; result: string; result_truncated: boolean }>(
      "SELECT p.args, p.result, p.result_truncated FROM audit_payload p JOIN audit_log a ON a.id = p.audit_id WHERE a.event_id = ?",
      ["e-1"]
    );
    expect(row).toEqual({ args: '{"a":1}', result: "ok", result_truncated: true });
  });
});

/** A kafkajs Consumer reduced to what the audit writer touches. */
function fakeConsumer(over: Partial<Record<"connect" | "subscribe", () => Promise<void>>> = {}) {
  const calls: string[] = [];
  let eachBatch: ((p: unknown) => Promise<void>) | null = null;
  const consumer = {
    connect: async () => {
      calls.push("connect");
      await over.connect?.();
    },
    subscribe: async (o: { topic: string; fromBeginning: boolean }) => {
      calls.push(`subscribe:${o.topic}:${o.fromBeginning}`);
      await over.subscribe?.();
    },
    run: async (o: { eachBatch: (p: unknown) => Promise<void> }) => {
      calls.push("run");
      eachBatch = o.eachBatch;
    },
    disconnect: async () => void calls.push("disconnect"),
  } as unknown as Consumer;
  const deliver = async (values: string[], startOffset = 0, highWatermark = values.length) => {
    const resolved: string[] = [];
    let commits = 0;
    await eachBatch!({
      batch: {
        partition: 0,
        highWatermark: String(highWatermark),
        messages: values.map((v, i) => ({ value: Buffer.from(v), offset: String(startOffset + i) })),
      },
      resolveOffset: (o: string) => void resolved.push(o),
      heartbeat: async () => undefined,
      commitOffsetsIfNecessary: async () => void (commits += 1),
      isRunning: () => true,
      isStale: () => false,
    });
    return { resolved, commits };
  };
  return { consumer, calls, deliver };
}

describe("startAuditConsumer", () => {
  it("subscribes from the beginning and resolves offsets only after the rows are stored", async () => {
    const f = fakeConsumer();
    const c = await startAuditConsumer({ consumer: f.consumer, topic: "audit-log", db });
    expect(f.calls).toEqual(["connect", "subscribe:audit-log:true", "run"]);
    const { resolved, commits } = await f.deliver([msg(ev("e-1")), msg(ev("e-2"))]);
    expect(await ids()).toEqual(["e-1", "e-2"]);
    expect(resolved).toEqual(["1"]);
    expect(commits).toBe(1);
    await c.stop();
    expect(f.calls.at(-1)).toBe("disconnect");
  });

  it("a failed store resolves nothing: the batch comes back", async () => {
    const f = fakeConsumer();
    await startAuditConsumer({ consumer: f.consumer, topic: "t", db });
    const spy = vi.spyOn(db, "transaction").mockRejectedValue(new Error("db down"));
    await expect(f.deliver([msg(ev("e-1"))])).rejects.toThrow("db down");
    spy.mockRestore();
    const { resolved } = await f.deliver([msg(ev("e-1"))]);
    expect(resolved).toEqual(["0"]);
    expect(await ids()).toEqual(["e-1"]);
  });

  it("stores a large batch in chunks, committing as it goes", async () => {
    const f = fakeConsumer();
    await startAuditConsumer({ consumer: f.consumer, topic: "t", db });
    const { resolved, commits } = await f.deliver(Array.from({ length: 450 }, (_, i) => msg(ev(`e-${i}`))));
    expect(resolved).toEqual(["199", "399", "449"]);
    expect(commits).toBe(3);
    expect(await ids()).toHaveLength(450);
  });
});

describe("startAuditConsumerWithRetry", () => {
  it("keeps trying while the broker is down, with a fresh consumer each time", async () => {
    let attempts = 0;
    const made: ReturnType<typeof fakeConsumer>[] = [];
    const warnings: string[] = [];
    const c = startAuditConsumerWithRetry({
      make: () => {
        attempts += 1;
        const f = fakeConsumer(attempts < 3 ? { connect: async () => { throw new Error("no broker"); } } : {});
        made.push(f);
        return f.consumer;
      },
      topic: "t",
      db,
      warn: (m) => void warnings.push(m),
      log: () => undefined,
      retryMs: { min: 5, max: 10 },
    });
    await vi.waitFor(() => expect(made[2]?.calls).toContain("run"));
    expect(warnings).toHaveLength(2);
    expect(made[0].calls).toEqual(["connect", "disconnect"]);
    await c.stop();
    expect(made[2].calls.at(-1)).toBe("disconnect");
  });

  it("stop during the wait ends the loop", async () => {
    let attempts = 0;
    const c = startAuditConsumerWithRetry({
      make: () => {
        attempts += 1;
        return fakeConsumer({ connect: async () => { throw new Error("no broker"); } }).consumer;
      },
      topic: "t",
      db,
      warn: () => undefined,
      retryMs: { min: 60_000, max: 60_000 },
    });
    await vi.waitFor(() => expect(attempts).toBe(1));
    await c.stop();
    expect(attempts).toBe(1);
  });
});
