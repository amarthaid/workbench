import { AuditEvent } from "@a-workbench/shared";
import { config } from "../config";
import { db } from "../db";
import { createKafkajsConsumer, createKafkajsSender, KafkaPublisher, kafkaSettingsFromConfig } from "./kafka";
import { startAuditConsumerWithRetry, type AuditConsumer } from "./consumer";
import { insertAuditEvent } from "./store";

export interface AuditDestination {
  log(event: AuditEvent): void | Promise<void>;
}

/**
 * The `audit_log` table, written by this process as part of the call. Captured
 * arguments / results (AUDIT_PAYLOAD) go to the separate `audit_payload` table
 * keyed by the audit row's id, so the summary queries (Activity, Overview)
 * never read the wide columns. See ./store.ts.
 */
export class DbDestination implements AuditDestination {
  async log(event: AuditEvent): Promise<void> {
    // Not in a transaction: the audit row stands even if its payload is lost.
    await insertAuditEvent(db, event, { payloadBestEffort: true });
  }
}

export class StdoutDestination implements AuditDestination {
  log(event: AuditEvent): void {
    console.log(JSON.stringify(event));
  }
}

export type AuditDestName = "db" | "stdout" | "kafka";

/**
 * The destinations AUDIT_LOG_DEST names, in a fixed order. `kafka` always
 * ends in the database too (the consumer writes it), so listing it adds `db`:
 * `kafka` alone means `db,kafka` and the admin Activity tab keeps working.
 */
export function parseAuditDest(raw: string | undefined): AuditDestName[] {
  const names = new Set<AuditDestName>();
  for (const part of (raw || "db").split(",")) {
    const s = part.trim();
    if (s === "db") names.add("db");
    else if (s === "stdout" || s === "kafka") names.add(s);
  }
  if (names.has("kafka")) names.add("db");
  if (!names.size) names.add("db");
  return (["db", "stdout", "kafka"] as const).filter((n) => names.has(n));
}

/**
 * Fan an event out to several destinations. stdout is synchronous and never
 * throws; the Kafka publisher never throws either. A database write's error,
 * if any, still reaches the caller as before.
 */
export class FanOutDestination implements AuditDestination {
  constructor(private readonly dests: AuditDestination[]) {}
  async log(event: AuditEvent): Promise<void> {
    const pending: Array<void | Promise<void>> = [];
    for (const d of this.dests) pending.push(d.log(event));
    await Promise.all(pending);
  }
}

let publisher: KafkaPublisher | null = null;

/** True when the database is written by the consumer, not by this process. */
export function auditThroughKafka(): boolean {
  return parseAuditDest(config.AUDIT_LOG_DEST).includes("kafka");
}

export function createDestination(): AuditDestination {
  const names = parseAuditDest(config.AUDIT_LOG_DEST);
  const dests: AuditDestination[] = [];
  if (names.includes("stdout")) dests.push(new StdoutDestination());
  if (names.includes("kafka")) {
    // The database is written by the consumer; this process only writes it
    // when the broker does not take an event.
    const s = kafkaSettingsFromConfig(config);
    publisher = new KafkaPublisher({
      topic: s.topic,
      sender: createKafkajsSender(s),
      fallback: new DbDestination(),
      publishTimeoutMs: s.publishTimeoutMs,
    });
    dests.push(publisher);
  } else if (names.includes("db")) {
    dests.push(new DbDestination());
  }
  return dests.length === 1 ? dests[0] : new FanOutDestination(dests);
}

/**
 * On shutdown. The early call (`final: false`, while HTTP drains) has nothing
 * to do: every event is acknowledged or stored before its request returns.
 * The final one disconnects the producer. No-op without Kafka.
 */
export async function flushAuditDestinations(timeoutMs: number, opts: { final?: boolean } = {}): Promise<void> {
  if (opts.final === false) return;
  await publisher?.close(timeoutMs);
}

/**
 * The audit writer for this process, or null when the audit log does not go
 * through Kafka. Who calls it is AUDIT_CONSUMER_MODE's business.
 */
export function startConfiguredAuditConsumer(): AuditConsumer | null {
  if (!auditThroughKafka()) return null;
  const s = kafkaSettingsFromConfig(config);
  return startAuditConsumerWithRetry({ make: () => createKafkajsConsumer(s), topic: s.topic, db });
}
