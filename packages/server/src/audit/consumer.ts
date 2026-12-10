// The audit writer: reads the audit topic, writes `audit_log`.
//
// Runs in the worker process by default (AUDIT_CONSUMER_MODE=worker) or inside
// the server (inline). Any number of them may run: they share one consumer
// group, so Kafka gives each partition to one of them.
//
// Offsets are committed only after the rows are committed, so a crash replays
// messages and never skips them; `audit_log.event_id` makes the replay a no-op.
//
// Only messages marked `persist: true` are stored. Anything else on the topic
// was written by a server that inserted the row itself (the Kafka copy of
// earlier versions, or an old pod during a rolling deploy), and storing it
// again would duplicate it.
import type { Consumer } from "kafkajs";
import type { AuditEvent } from "@a-workbench/shared";
import type { DbAdapter } from "../db-adapter";
import { auditConsumerEvents, auditConsumerLag } from "../telemetry/metrics";
import { insertAuditEvent } from "./store";

export type Outcome = "inserted" | "duplicate" | "skipped" | "invalid";

/** Parse one message. `null`: not ours to store. Throws on a message we cannot store. */
export function decodeEvent(value: string | null | undefined): AuditEvent | null {
  if (!value) throw new Error("empty message");
  const o = JSON.parse(value) as Record<string, unknown>;
  if (!o || typeof o !== "object") throw new Error("not an object");
  if (o.persist !== true) return null;
  const need = (k: string, t: string) => {
    if (typeof o[k] !== t) throw new Error(`${k} missing`);
  };
  need("event_id", "string");
  need("user_id", "string");
  need("action", "string");
  need("success", "boolean");
  need("timestamp", "string");
  if (Number.isNaN(new Date(o.timestamp as string).getTime())) throw new Error("timestamp is not a date");
  const { persist: _persist, ...event } = o;
  return event as unknown as AuditEvent;
}

// SQLSTATE classes that say "this row is wrong", as opposed to "the database
// is unavailable": 22 data exception, 23 integrity constraint violation.
function isDataError(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  return typeof code === "string" && (code.startsWith("22") || code.startsWith("23"));
}

export interface StoreResult {
  inserted: number;
  duplicate: number;
  skipped: number;
  invalid: number;
}

/**
 * Store one chunk of messages. One transaction for the chunk; if that fails on
 * a bad row, the rows are retried one by one and only the bad one is dropped,
 * so a single malformed event cannot block the partition. A database that is
 * down throws, and the caller must not commit the offsets.
 */
export async function storeMessages(
  db: DbAdapter,
  values: Array<string | null | undefined>,
  warn: (m: string) => void = (m) => console.warn(`[audit:consumer] ${m}`)
): Promise<StoreResult> {
  const result: StoreResult = { inserted: 0, duplicate: 0, skipped: 0, invalid: 0 };
  const events: AuditEvent[] = [];
  for (const v of values) {
    try {
      const e = decodeEvent(v);
      if (e) events.push(e);
      else result.skipped += 1;
    } catch (e) {
      result.invalid += 1;
      warn(`dropping a message that is not an audit event: ${(e as Error).message}`);
    }
  }
  if (!events.length) return result;
  try {
    const outcomes = await db.transaction(async (tx) => {
      const out: Array<"inserted" | "duplicate"> = [];
      for (const e of events) out.push(await insertAuditEvent(tx, e));
      return out;
    });
    for (const o of outcomes) result[o] += 1;
    return result;
  } catch (e) {
    if (!isDataError(e)) throw e;
  }
  for (const e of events) {
    try {
      result[await db.transaction((tx) => insertAuditEvent(tx, e))] += 1;
    } catch (err) {
      if (!isDataError(err)) throw err;
      result.invalid += 1;
      warn(`dropping event ${e.event_id}: ${(err as Error).message}`);
    }
  }
  return result;
}

const CHUNK = 200;

export interface AuditConsumer {
  stop(): Promise<void>;
}

/** Connect, join the group and start storing. Resolves once the consumer is running. */
export async function startAuditConsumer(opts: {
  consumer: Consumer;
  topic: string;
  db: DbAdapter;
  warn?: (m: string) => void;
}): Promise<AuditConsumer> {
  const { consumer, db } = opts;
  await consumer.connect();
  // From the beginning for a group with no offsets yet: events published
  // before the first consumer ever started are stored, not skipped.
  await consumer.subscribe({ topic: opts.topic, fromBeginning: true });
  await consumer.run({
    eachBatchAutoResolve: false,
    eachBatch: async ({ batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale }) => {
      for (let i = 0; i < batch.messages.length; i += CHUNK) {
        if (!isRunning() || isStale()) return;
        const chunk = batch.messages.slice(i, i + CHUNK);
        const r = await storeMessages(
          db,
          chunk.map((m) => m.value?.toString("utf8")),
          opts.warn
        );
        for (const k of ["inserted", "duplicate", "skipped", "invalid"] as const) {
          if (r[k]) auditConsumerEvents.inc({ result: k }, r[k]);
        }
        const last = chunk[chunk.length - 1];
        resolveOffset(last.offset);
        auditConsumerLag.set({ partition: String(batch.partition) }, Math.max(0, Number(batch.highWatermark) - Number(last.offset) - 1));
        await commitOffsetsIfNecessary();
        await heartbeat();
      }
    },
  });
  return {
    async stop() {
      await consumer.disconnect();
    },
  };
}

/**
 * Start the consumer AUDIT_LOG_KAFKA_* describes and keep trying until it is
 * up: a broker that is down at boot must not keep the process from starting,
 * nor leave it without a consumer once the broker is back. Returns at once.
 */
export function startAuditConsumerWithRetry(opts: {
  make: () => Consumer;
  topic: string;
  db: DbAdapter;
  warn?: (m: string) => void;
  log?: (m: string) => void;
  retryMs?: { min: number; max: number };
}): AuditConsumer {
  const warn = opts.warn ?? ((m: string) => console.warn(`[audit:consumer] ${m}`));
  const log = opts.log ?? ((m: string) => console.log(`[audit:consumer] ${m}`));
  const { min, max } = opts.retryMs ?? { min: 2_000, max: 60_000 };
  let stopped = false;
  let running: AuditConsumer | null = null;
  let wake: (() => void) | null = null;
  const loop = (async () => {
    let delay = min;
    while (!stopped) {
      const consumer = opts.make();
      try {
        running = await startAuditConsumer({ consumer, topic: opts.topic, db: opts.db, warn });
        log(`storing events from ${opts.topic}`);
        return;
      } catch (e) {
        await consumer.disconnect().catch(() => undefined);
        // stop() may have been called while this attempt was failing, before
        // there was a wait for it to cut short.
        if (stopped) return;
        warn(`could not start, retrying in ${Math.round(delay / 1000)} s: ${(e as Error)?.message ?? e}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, delay).unref?.();
        });
        delay = Math.min(delay * 2, max);
      }
    }
  })();
  return {
    async stop() {
      stopped = true;
      wake?.();
      await loop.catch(() => undefined);
      // A start that finished while we were stopping is stopped here too.
      await (running as AuditConsumer | null)?.stop().catch(() => undefined);
    },
  };
}
