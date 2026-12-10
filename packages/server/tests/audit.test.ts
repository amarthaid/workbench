import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  DbDestination,
  StdoutDestination,
  FanOutDestination,
  auditThroughKafka,
  createDestination,
  parseAuditDest,
  startConfiguredAuditConsumer,
} from "../src/audit/destinations";
import { KafkaPublisher, kafkaSettingsFromConfig, type KafkaMessage, type KafkaSender } from "../src/audit/kafka";
import { auditStored } from "../src/audit/query";
import { config } from "../src/config";
import { db } from "../src/db";
import type { AuditEvent } from "@a-workbench/shared";

const ev = (user_id = "alice", extra: Partial<AuditEvent> = {}): AuditEvent => ({
  user_id,
  action: "EXECUTE",
  success: true,
  timestamp: "2024-01-01T00:00:00Z",
  ...extra,
});

beforeEach(async () => {
  await db.exec("DELETE FROM audit_log");
  vi.restoreAllMocks();
});

describe("audit destinations", () => {
  it("db destination writes to the configured database", async () => {
    await new DbDestination().log(ev());
    const count = await db.get<{ c: number }>("SELECT COUNT(*) as c FROM audit_log");
    expect(Number(count?.c)).toBe(1);
  });

  it("db destination writes the actor columns", async () => {
    await new DbDestination().log(ev("u1", { actor_user_id: "u2", actor_email: "qa@example.com" }));
    await new DbDestination().log(ev("u3"));
    const rows = await db.all<{ user_id: string; actor_user_id: string | null; actor_email: string | null }>(
      "SELECT user_id, actor_user_id, actor_email FROM audit_log ORDER BY user_id"
    );
    expect(rows).toEqual([
      { user_id: "u1", actor_user_id: "u2", actor_email: "qa@example.com" },
      { user_id: "u3", actor_user_id: null, actor_email: null },
    ]);
  });

  it("stdout destination prints json", () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => void logs.push(msg));
    new StdoutDestination().log(ev());
    expect(JSON.parse(logs[0]).user_id).toBe("alice");
  });

  it("fan-out writes every destination and still surfaces a database error", async () => {
    const seen: string[] = [];
    const sync = { log: (e: AuditEvent) => void seen.push(`sync:${e.user_id}`) };
    const failing = { log: async () => { throw new Error("db down"); } };
    await expect(new FanOutDestination([sync, failing]).log(ev())).rejects.toThrow("db down");
    expect(seen).toEqual(["sync:alice"]);
  });
});

describe("AUDIT_LOG_DEST parsing", () => {
  it.each([
    [undefined, ["db"]],
    ["", ["db"]],
    ["db", ["db"]],
    ["stdout", ["stdout"]],
    ["kafka", ["db", "kafka"]], // kafka always ends in the database
    ["stdout,kafka", ["db", "stdout", "kafka"]],
    [" kafka , db ", ["db", "kafka"]],
    ["db,stdout", ["db", "stdout"]],
  ])("%j → %j", (raw, want) => {
    expect(parseAuditDest(raw as string | undefined)).toEqual(want);
  });

  it("config rejects an unknown destination", async () => {
    const { configSchema } = await import("../src/config");
    expect(configSchema.safeParse({ AUDIT_LOG_DEST: "db,s3" }).success).toBe(false);
    expect(configSchema.safeParse({ AUDIT_LOG_DEST: "db,kafka" }).success).toBe(true);
  });

  describe("with the live config", () => {
    const original = config.AUDIT_LOG_DEST;
    const brokers = config.AUDIT_LOG_KAFKA_BROKERS;
    afterEach(() => {
      config.AUDIT_LOG_DEST = original;
      config.AUDIT_LOG_KAFKA_BROKERS = brokers;
    });

    it("defaults to the database", () => {
      expect(createDestination()).toBeInstanceOf(DbDestination);
      expect(auditStored()).toBe(true);
    });

    it("stdout alone is not stored", () => {
      config.AUDIT_LOG_DEST = "stdout";
      expect(createDestination()).toBeInstanceOf(StdoutDestination);
      expect(auditStored()).toBe(false);
    });

    it("kafka publishes and leaves the database to the consumer: still stored", () => {
      config.AUDIT_LOG_DEST = "kafka";
      config.AUDIT_LOG_KAFKA_BROKERS = "broker-1.example.com:9092";
      expect(createDestination()).toBeInstanceOf(KafkaPublisher);
      expect(auditStored()).toBe(true);
      expect(auditThroughKafka()).toBe(true);
    });

    it("stdout with kafka fans out to both", () => {
      config.AUDIT_LOG_DEST = "stdout,kafka";
      config.AUDIT_LOG_KAFKA_BROKERS = "broker-1.example.com:9092";
      expect(createDestination()).toBeInstanceOf(FanOutDestination);
    });

    it("without kafka the consumer is not started", () => {
      expect(auditThroughKafka()).toBe(false);
      expect(startConfiguredAuditConsumer()).toBeNull();
    });

    it("kafka without brokers fails at startup with a clear message", () => {
      config.AUDIT_LOG_DEST = "kafka";
      config.AUDIT_LOG_KAFKA_BROKERS = undefined;
      expect(() => createDestination()).toThrow(/AUDIT_LOG_KAFKA_BROKERS/);
    });
  });
});

describe("kafkaSettingsFromConfig", () => {
  const base = { ...config, AUDIT_LOG_KAFKA_BROKERS: " a.example.com:9092, b.example.com:9093 ," };
  it("splits brokers and passes SASL through", () => {
    const s = kafkaSettingsFromConfig({
      ...base,
      AUDIT_LOG_KAFKA_SSL: true,
      AUDIT_LOG_KAFKA_SASL_MECHANISM: "scram-sha-512",
      AUDIT_LOG_KAFKA_SASL_USERNAME: "svc",
      AUDIT_LOG_KAFKA_SASL_PASSWORD: "pw-fake",
    } as typeof config);
    expect(s.brokers).toEqual(["a.example.com:9092", "b.example.com:9093"]);
    expect(s.ssl).toBe(true);
    expect(s.sasl).toEqual({ mechanism: "scram-sha-512", username: "svc", password: "pw-fake" });
    expect(s.groupId).toBe("workbench-audit-writer");
    expect(s.publishTimeoutMs).toBe(2000);
  });
  it("a SASL mechanism without credentials is refused", () => {
    expect(() =>
      kafkaSettingsFromConfig({ ...base, AUDIT_LOG_KAFKA_SASL_MECHANISM: "plain" } as typeof config)
    ).toThrow(/SASL_USERNAME/);
  });
});

/** A sender the test controls: each send waits for the test to resolve or reject it. */
function fakeSender() {
  const calls: Array<{ topic: string; messages: KafkaMessage[]; resolve: () => void; reject: (e: Error) => void }> = [];
  let disconnected = false;
  const sender: KafkaSender = {
    send: (topic, messages) =>
      new Promise<void>((resolve, reject) => calls.push({ topic, messages: [...messages], resolve, reject })),
    disconnect: async () => {
      disconnected = true;
    },
  };
  return { sender, calls, isDisconnected: () => disconnected };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("KafkaPublisher", () => {
  const dbFallback = () => {
    const seen: AuditEvent[] = [];
    return { seen, dest: { log: async (e: AuditEvent) => void seen.push(e) } };
  };
  const make = (f: ReturnType<typeof fakeSender>, over: Partial<ConstructorParameters<typeof KafkaPublisher>[0]> = {}) => {
    const fb = dbFallback();
    const warnings: string[] = [];
    const lines: string[] = [];
    const pub = new KafkaPublisher({
      topic: "audit-log",
      sender: f.sender,
      fallback: fb.dest,
      publishTimeoutMs: 1000,
      warn: (m) => void warnings.push(m),
      stdout: (l) => void lines.push(l),
      ...over,
    });
    return { pub, fb, warnings, lines };
  };

  it("waits for the broker's acknowledgement and writes nothing else", async () => {
    const f = fakeSender();
    const { pub, fb } = make(f);
    let done = false;
    const p = pub.log(ev("alice", { event_id: "e-1" })).then(() => (done = true));
    await tick();
    expect(done).toBe(false);
    f.calls[0].resolve();
    await p;
    expect(fb.seen).toHaveLength(0);
    expect(f.calls[0].topic).toBe("audit-log");
    expect(f.calls[0].messages[0].key).toBe("alice");
    expect(JSON.parse(f.calls[0].messages[0].value)).toMatchObject({ user_id: "alice", event_id: "e-1", persist: true });
  });

  it("a rejected publish is written to the database instead, and never throws", async () => {
    const f = fakeSender();
    const { pub, fb, warnings } = make(f);
    const p = pub.log(ev("alice", { event_id: "e-1" }));
    await tick();
    f.calls[0].reject(new Error("broker down"));
    await expect(p).resolves.toBeUndefined();
    expect(fb.seen.map((e) => e.event_id)).toEqual(["e-1"]);
    expect(warnings[0]).toMatch(/publish failed.*broker down/);
  });

  it("no acknowledgement within the timeout falls back too", async () => {
    const f = fakeSender();
    const { pub, fb } = make(f, { publishTimeoutMs: 20 });
    await pub.log(ev("alice", { event_id: "e-1" }));
    expect(fb.seen).toHaveLength(1);
    // The abandoned send failing later must not surface anywhere.
    f.calls[0].reject(new Error("late"));
    await tick();
  });

  it("after a failure the broker is skipped for the cooldown, then tried again", async () => {
    const f = fakeSender();
    let t = 1_000_000;
    const { pub, fb } = make(f, { now: () => t, cooldownMs: 10_000 });
    const first = pub.log(ev("a"));
    await tick();
    f.calls[0].reject(new Error("down"));
    await first;
    await pub.log(ev("b"));
    await pub.log(ev("c"));
    expect(f.calls).toHaveLength(1); // b and c never waited on the broker
    expect(fb.seen.map((e) => e.user_id)).toEqual(["a", "b", "c"]);
    t += 10_001;
    const again = pub.log(ev("d"));
    await tick();
    expect(f.calls).toHaveLength(2);
    f.calls[1].resolve();
    await again;
    expect(fb.seen).toHaveLength(3);
  });

  it("when the database fallback fails as well, the whole event goes to stdout", async () => {
    const f = fakeSender();
    const { pub, lines, warnings } = make(f, { fallback: { log: async () => { throw new Error("db down"); } }, now: (() => { let t = 0; return () => (t += 120_000); })() });
    const p = pub.log(ev("alice", { event_id: "e-1" }));
    await tick();
    f.calls[0].reject(new Error("broker down"));
    await expect(p).resolves.toBeUndefined();
    expect(JSON.parse(lines[0])).toMatchObject({ audit_unstored: true, event_id: "e-1", user_id: "alice" });
    expect(warnings.join()).toMatch(/database fallback failed too/);
  });

  it("warns at most once a minute during an outage", async () => {
    const f = fakeSender();
    let t = 1_000_000;
    const { pub, warnings } = make(f, { now: () => t, cooldownMs: 0 });
    for (let i = 0; i < 3; i++) {
      const p = pub.log(ev());
      await tick();
      f.calls[i].reject(new Error("down"));
      await p;
      t += 1000;
    }
    expect(warnings).toHaveLength(1);
  });

  it("close disconnects, and later events go to the database", async () => {
    const f = fakeSender();
    const { pub, fb } = make(f);
    await pub.close(100);
    expect(f.isDisconnected()).toBe(true);
    await pub.log(ev("late"));
    expect(f.calls).toHaveLength(0);
    expect(fb.seen.map((e) => e.user_id)).toEqual(["late"]);
  });
});

describe("the logger gives every event an id", () => {
  it("event_id is a fresh UUID per event and is stored", async () => {
    const { AuditLogger } = await import("../src/audit/logger");
    const logger = new AuditLogger();
    await logger.log({ user_id: "u1", action: "EXECUTE", success: true });
    await logger.log({ user_id: "u1", action: "EXECUTE", success: true });
    const rows = await db.all<{ event_id: string }>("SELECT event_id FROM audit_log");
    expect(rows).toHaveLength(2);
    expect(rows[0].event_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rows[0].event_id).not.toBe(rows[1].event_id);
  });
});
