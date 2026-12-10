// The audit log through Kafka.
//
// With `kafka` in AUDIT_LOG_DEST the server does not write `audit_log` itself.
// It publishes each event and waits for the broker to acknowledge it
// (acks=all); a consumer (src/audit/consumer.ts, in the worker process or in
// the server) reads the topic and writes the database. The tool call pays one
// round trip to the broker instead of the insert.
//
// When the broker does not acknowledge in time, the event is written straight
// to the database instead, and when that fails too it goes to stdout as one
// JSON line. A tool call never fails because of its audit event. After a
// failed publish the broker is not tried again for a short while, so an outage
// costs one timeout and not one per call.
//
// Delivery is at-least-once in two ways: a publish that timed out may still
// have been written by the broker (so the fallback row and the consumer's row
// are the same event), and a consumer can see a message twice. Every event has
// an `event_id` and `audit_log.event_id` is unique, so the second write is a
// no-op.

import { Kafka, logLevel, type Consumer, type Producer, type SASLOptions } from "kafkajs";
import type { AuditEvent } from "@a-workbench/shared";
import { config } from "../config";
import { auditKafkaErrors, auditKafkaFallback, auditKafkaSent } from "../telemetry/metrics";
import type { AuditDestination } from "./destinations";

export interface KafkaMessage {
  key: string;
  value: string;
}

/** What the publisher needs from a producer; the real one wraps kafkajs. */
export interface KafkaSender {
  send(topic: string, messages: KafkaMessage[]): Promise<void>;
  disconnect(): Promise<void>;
}

export interface KafkaSettings {
  brokers: string[];
  topic: string;
  clientId: string;
  groupId: string;
  ssl: boolean;
  sasl?: SASLOptions;
  publishTimeoutMs: number;
}

/** Read and check the AUDIT_LOG_KAFKA_* settings. Throws a message naming what is wrong. */
export function kafkaSettingsFromConfig(c: typeof config = config): KafkaSettings {
  const brokers = (c.AUDIT_LOG_KAFKA_BROKERS ?? "")
    .split(",")
    .map((b) => b.trim())
    .filter(Boolean);
  if (!brokers.length) throw new Error("AUDIT_LOG_DEST lists kafka but AUDIT_LOG_KAFKA_BROKERS is empty");
  let sasl: SASLOptions | undefined;
  if (c.AUDIT_LOG_KAFKA_SASL_MECHANISM) {
    const username = c.AUDIT_LOG_KAFKA_SASL_USERNAME;
    const password = c.AUDIT_LOG_KAFKA_SASL_PASSWORD;
    if (!username || !password) {
      throw new Error("AUDIT_LOG_KAFKA_SASL_MECHANISM is set but AUDIT_LOG_KAFKA_SASL_USERNAME or _PASSWORD is empty");
    }
    sasl = { mechanism: c.AUDIT_LOG_KAFKA_SASL_MECHANISM, username, password } as SASLOptions;
  }
  return {
    brokers,
    topic: c.AUDIT_LOG_KAFKA_TOPIC,
    clientId: c.AUDIT_LOG_KAFKA_CLIENT_ID,
    groupId: c.AUDIT_LOG_KAFKA_GROUP_ID,
    ssl: c.AUDIT_LOG_KAFKA_SSL,
    sasl,
    publishTimeoutMs: c.AUDIT_LOG_KAFKA_PUBLISH_TIMEOUT_MS,
  };
}

function client(s: KafkaSettings, retries: number): Kafka {
  return new Kafka({
    clientId: s.clientId,
    brokers: s.brokers,
    ssl: s.ssl,
    sasl: s.sasl,
    retry: { retries },
    logLevel: logLevel.WARN,
  });
}

/** A kafkajs producer, connected on first use. */
export function createKafkajsSender(s: KafkaSettings): KafkaSender {
  // Its own retries stay short: the publisher has a deadline and a fallback.
  const kafka = client(s, 1);
  let producer: Producer | null = null;
  let connecting: Promise<Producer> | null = null;
  const connect = (): Promise<Producer> => {
    if (producer) return Promise.resolve(producer);
    if (!connecting) {
      const p = kafka.producer({ allowAutoTopicCreation: false });
      connecting = p.connect().then(
        () => {
          producer = p;
          connecting = null;
          // A dropped connection reconnects on the next send.
          p.on(p.events.DISCONNECT, () => {
            if (producer === p) producer = null;
          });
          return p;
        },
        (e) => {
          connecting = null;
          throw e;
        }
      );
    }
    return connecting;
  };
  return {
    async send(topic, messages) {
      const p = await connect();
      await p.send({ topic, messages, acks: -1 });
    },
    async disconnect() {
      const p = producer;
      producer = null;
      await p?.disconnect();
    },
  };
}

/** A kafkajs consumer in the audit writer's group. The caller connects and runs it. */
export function createKafkajsConsumer(s: KafkaSettings): Consumer {
  // The consumer keeps kafkajs's own retry policy: it has nowhere else to go.
  return client(s, 8).consumer({ groupId: s.groupId, allowAutoTopicCreation: false });
}

/** The wire form: the event, plus the mark that tells the consumer to store it. */
export function encodeEvent(event: AuditEvent): KafkaMessage {
  return { key: event.user_id, value: JSON.stringify({ ...event, persist: true }) };
}

export interface KafkaPublisherOptions {
  topic: string;
  sender: KafkaSender;
  /** Where an event goes when the broker does not take it: the database. */
  fallback: AuditDestination;
  publishTimeoutMs: number;
  /** After a failed publish, skip the broker for this long. */
  cooldownMs?: number;
  /** Test seams. */
  now?: () => number;
  warn?: (msg: string) => void;
  stdout?: (line: string) => void;
}

const WARN_EVERY_MS = 60_000;

export class KafkaPublisher implements AuditDestination {
  private downUntil = 0;
  private lastWarn = 0;
  private stopped = false;
  private readonly now: () => number;
  private readonly warnFn: (msg: string) => void;
  private readonly stdout: (line: string) => void;
  private readonly cooldownMs: number;

  constructor(private readonly opts: KafkaPublisherOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.warnFn = opts.warn ?? ((m) => console.warn(`[audit:kafka] ${m}`));
    this.stdout = opts.stdout ?? ((line) => console.log(line));
    this.cooldownMs = opts.cooldownMs ?? 10_000;
  }

  /** Publish and wait for the acknowledgement. Never throws. */
  async log(event: AuditEvent): Promise<void> {
    if (!this.stopped && this.now() >= this.downUntil) {
      try {
        await this.publish(event);
        auditKafkaSent.inc();
        return;
      } catch (e) {
        auditKafkaErrors.inc();
        this.downUntil = this.now() + this.cooldownMs;
        this.warn(`publish failed, writing the database directly for ${Math.round(this.cooldownMs / 1000)} s: ${(e as Error)?.message ?? e}`);
      }
    }
    try {
      await this.opts.fallback.log(event);
      auditKafkaFallback.inc({ to: "db" });
    } catch (e) {
      // Last resort, and the reason the log line is the whole event: it can be
      // replayed from the log.
      auditKafkaFallback.inc({ to: "stdout" });
      this.warn(`database fallback failed too, event written to stdout: ${(e as Error)?.message ?? e}`);
      this.stdout(JSON.stringify({ audit_unstored: true, ...event }));
    }
  }

  /** On shutdown: stop publishing (later events go to the database) and disconnect. */
  async close(timeoutMs: number): Promise<void> {
    this.stopped = true;
    const deadline = new Promise<void>((r) => setTimeout(r, timeoutMs).unref());
    await Promise.race([this.opts.sender.disconnect().catch(() => undefined), deadline]);
  }

  private publish(event: AuditEvent): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no acknowledgement in ${this.opts.publishTimeoutMs} ms`)), this.opts.publishTimeoutMs);
      timer.unref?.();
    });
    const send = this.opts.sender.send(this.opts.topic, [encodeEvent(event)]);
    // A send that loses the race may still fail later; that is already handled.
    send.catch(() => undefined);
    return Promise.race([send, deadline]).finally(() => clearTimeout(timer));
  }

  // At most one line a minute, so a broker outage does not flood the log.
  private warn(msg: string): void {
    const now = this.now();
    if (now - this.lastWarn < WARN_EVERY_MS && this.lastWarn !== 0) return;
    this.lastWarn = now;
    this.warnFn(msg);
  }
}
