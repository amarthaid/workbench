import { describe, it, expect, afterEach, vi } from "vitest";
import { config } from "../../src/config";
import {
  _setNotificationStateForTest,
  flushNotifications,
  logNotificationsStatusOnce,
  notificationsEnabled,
  notify,
} from "../../src/notifications";
import type { Channel } from "../../src/notifications/channels/types";
import type { NotificationEvent } from "../../src/notifications/events";

const cfg = config as unknown as { SLACK_NOTIFY_BOT_TOKEN?: string; SLACK_NOTIFY_ADMIN_CHANNEL?: string };
const saved = { token: cfg.SLACK_NOTIFY_BOT_TOKEN, channel: cfg.SLACK_NOTIFY_ADMIN_CHANNEL };

const event: NotificationEvent = {
  type: "approval.requested",
  requestId: "r1",
  kind: "space.access",
  subject: "acme",
  requesterId: "u1",
};

afterEach(() => {
  cfg.SLACK_NOTIFY_BOT_TOKEN = saved.token;
  cfg.SLACK_NOTIFY_ADMIN_CHANNEL = saved.channel;
  _setNotificationStateForTest(null);
});

function fakeState(enabled: boolean, push: (e: NotificationEvent) => void = () => undefined) {
  const channel: Channel = { name: "fake", enabled: () => enabled, send: async () => "sent" };
  const queue = { push: vi.fn(push), flush: vi.fn(async () => undefined), depth: () => 0 };
  _setNotificationStateForTest({ channels: [channel], queue });
  return queue;
}

describe("notify", () => {
  it("is off by default: no token, nothing enabled, nothing queued", () => {
    cfg.SLACK_NOTIFY_BOT_TOKEN = undefined;
    _setNotificationStateForTest(null);
    expect(notificationsEnabled()).toBe(false);
    const queue = fakeState(false);
    notify(event);
    expect(queue.push).not.toHaveBeenCalled();
  });

  it("is on with a bot token", () => {
    cfg.SLACK_NOTIFY_BOT_TOKEN = "xoxb-test-token";
    _setNotificationStateForTest(null);
    expect(notificationsEnabled()).toBe(true);
  });

  it("queues when a channel is enabled, and returns at once", () => {
    const queue = fakeState(true);
    expect(notify(event)).toBeUndefined();
    expect(queue.push).toHaveBeenCalledWith(event);
  });

  it("never throws, even if the queue push throws", () => {
    fakeState(true, () => {
      throw new Error("boom");
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => notify(event)).not.toThrow();
    spy.mockRestore();
  });

  it("flushNotifications never throws and does nothing before first use", async () => {
    await expect(flushNotifications(10)).resolves.toBeUndefined();
    const queue = fakeState(true);
    queue.flush.mockRejectedValueOnce(new Error("boom"));
    await expect(flushNotifications(10)).resolves.toBeUndefined();
  });

  it("logs the status once, without the token", () => {
    cfg.SLACK_NOTIFY_BOT_TOKEN = "xoxb-test-token";
    cfg.SLACK_NOTIFY_ADMIN_CHANNEL = "C0123456789";
    _setNotificationStateForTest(null);
    const lines: string[] = [];
    logNotificationsStatusOnce((m) => lines.push(m));
    logNotificationsStatusOnce((m) => lines.push(m));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("on");
    expect(lines[0]).not.toContain("xoxb");
    expect(lines[0]).not.toContain("C0123456789");
  });

  it("logs that it is off without a token", () => {
    cfg.SLACK_NOTIFY_BOT_TOKEN = undefined;
    _setNotificationStateForTest(null);
    const lines: string[] = [];
    logNotificationsStatusOnce((m) => lines.push(m));
    expect(lines[0]).toContain("off");
  });
});
