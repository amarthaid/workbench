import type { Channel, SendResult } from "./channels/types";
import type { NotificationEvent } from "./events";
import type { Delivery } from "./recipients";

// Best-effort, in-memory delivery, the same shape as the Kafka audit copy
// (audit/kafka.ts): `push` appends and returns, one background loop drains in
// order, one send at a time. Bounded: past `max`, the newest event is dropped
// and counted. A restart loses what is queued; the approval itself is durable
// and visible in the portal, so what is lost is only the ping.

export interface NotificationQueueOptions {
  max: number;
  resolve: (e: NotificationEvent) => Promise<Delivery[]>;
  channels: Channel[];
  onResult?: (event: NotificationEvent, channel: string, result: SendResult | "dropped") => void;
  /** Called with the queue depth after every change (metrics gauge). */
  onDepth?: (depth: number) => void;
  warn?: (m: string) => void;
}

export interface NotificationQueue {
  push(e: NotificationEvent): void;
  flush(timeoutMs: number): Promise<void>;
  depth(): number;
}

export function createNotificationQueue(opts: NotificationQueueOptions): NotificationQueue {
  const items: NotificationEvent[] = [];
  const warn = opts.warn ?? ((m: string) => console.warn(`[notify] ${m}`));
  let draining: Promise<void> | null = null;
  // Set by flush: shutdown is closing the DB, so the loop must not start more work.
  let stopped = false;
  // The event being resolved or sent right now (not in `items` any more).
  let inFlight = 0;

  const result = (e: NotificationEvent, channel: string, r: SendResult | "dropped") => {
    try {
      opts.onResult?.(e, channel, r);
    } catch {
      /* metrics must not stop delivery */
    }
  };
  const depthChanged = () => {
    try {
      opts.onDepth?.(items.length);
    } catch {
      /* same */
    }
  };

  const safeEnabled = (ch: Channel) => {
    try {
      return ch.enabled();
    } catch {
      return false;
    }
  };

  async function deliver(e: NotificationEvent): Promise<void> {
    let deliveries: Delivery[];
    try {
      deliveries = await opts.resolve(e);
    } catch (err) {
      warn(`could not resolve recipients for ${e.type}: ${err instanceof Error ? err.name : "error"}`);
      for (const ch of opts.channels) if (safeEnabled(ch)) result(e, ch.name, "failed");
      return;
    }
    for (const d of deliveries) {
      if (stopped) return;
      for (const ch of opts.channels) {
        let r: SendResult;
        try {
          if (!ch.enabled()) continue;
          r = await ch.send(d.target, d.message);
        } catch {
          r = "failed";
        }
        result(e, ch.name, r);
      }
    }
  }

  async function drain(): Promise<void> {
    while (items.length && !stopped) {
      const e = items.shift()!;
      depthChanged();
      inFlight = 1;
      try {
        await deliver(e);
      } finally {
        inFlight = 0;
      }
    }
  }

  function kick(): void {
    if (!draining && !stopped) draining = drain().finally(() => (draining = null));
  }

  return {
    push(e) {
      if (stopped) return;
      if (items.length >= opts.max) {
        for (const ch of opts.channels) result(e, ch.name, "dropped");
        warn(`queue full (${opts.max}); dropping a notification`);
        return;
      }
      items.push(e);
      depthChanged();
      kick();
    },
    async flush(timeoutMs) {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<void>((r) => {
        timer = setTimeout(r, timeoutMs);
        timer.unref?.();
      });
      const idle = (async () => {
        while (draining) await draining;
      })();
      await Promise.race([idle, deadline]);
      clearTimeout(timer);
      // From here the DB is closing: the loop stops after the current send, and
      // later pushes are ignored.
      stopped = true;
      const left = items.length + inFlight;
      if (left) warn(`${left} notification(s) not sent before shutdown`);
    },
    depth: () => items.length,
  };
}
