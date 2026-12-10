import { config } from "../config";
import { notificationsQueueDepth, notificationsTotal } from "../telemetry/metrics";
import { createSlackChannel } from "./channels/slack";
import type { Channel } from "./channels/types";
import type { NotificationEvent } from "./events";
import { createNotificationQueue, type NotificationQueue } from "./queue";
import { resolveDeliveries } from "./recipients";

// The only thing callers import. `notify()` does no I/O and cannot fail the
// caller: it appends to an in-memory queue and returns. Recipients are
// resolved and messages sent by the queue's background loop. Call it only
// after the transaction that made the event true has committed.

export type { NotificationEvent } from "./events";

interface State {
  channels: Channel[];
  queue: NotificationQueue;
}

let state: State | null = null;

function build(): State {
  const channels: Channel[] = [
    createSlackChannel({ token: config.SLACK_NOTIFY_BOT_TOKEN, adminChannel: config.SLACK_NOTIFY_ADMIN_CHANNEL }),
  ];
  const queue = createNotificationQueue({
    max: config.NOTIFY_QUEUE_MAX ?? 1000,
    resolve: resolveDeliveries,
    channels,
    onResult: (event, channel, result) => notificationsTotal.inc({ channel, event: event.type, result }),
    onDepth: (n) => notificationsQueueDepth.set(n),
  });
  return { channels, queue };
}

function current(): State {
  if (!state) state = build();
  return state;
}

/** Whether any channel would send (Slack: a bot token is configured). */
export function notificationsEnabled(): boolean {
  try {
    return current().channels.some((c) => c.enabled());
  } catch {
    return false;
  }
}

/** Queue an event. Sync, void, never throws; nothing is queued when no channel is enabled. */
export function notify(event: NotificationEvent): void {
  try {
    if (!notificationsEnabled()) return;
    current().queue.push(event);
  } catch (err) {
    try {
      console.error(`[notify] could not queue ${event?.type}: ${err instanceof Error ? err.name : "error"}`);
    } catch {
      /* never throw */
    }
  }
}

/** Send what is queued, giving up at the deadline. Never throws. */
export async function flushNotifications(timeoutMs: number): Promise<void> {
  if (!state) return;
  try {
    await state.queue.flush(timeoutMs);
  } catch {
    /* shutdown must go on */
  }
}

let statusLogged = false;

/** One boot line saying whether notifications are on. Never logs the token. */
export function logNotificationsStatusOnce(log: (m: string) => void = console.log): void {
  if (statusLogged) return;
  statusLogged = true;
  if (notificationsEnabled()) {
    log(`[notify] Slack notifications on (admin channel ${config.SLACK_NOTIFY_ADMIN_CHANNEL ? "set" : "not set"})`);
  } else {
    log("[notify] notifications off: SLACK_NOTIFY_BOT_TOKEN is not set");
  }
}

/** Test seam: replace (or with null, reset) the channels and queue; also re-arms the boot log. */
export function _setNotificationStateForTest(next: State | null): void {
  state = next;
  statusLogged = false;
}
