import { describe, it, expect } from "vitest";
import { configSchema } from "../../src/config";

describe("notification config", () => {
  it("is off by default", () => {
    const c = configSchema.parse({});
    expect(c.SLACK_NOTIFY_BOT_TOKEN).toBeUndefined();
    expect(c.SLACK_NOTIFY_ADMIN_CHANNEL).toBeUndefined();
    expect(c.NOTIFY_QUEUE_MAX).toBe(1000);
  });

  it("accepts a bot token and refuses anything else without echoing it", () => {
    expect(configSchema.parse({ SLACK_NOTIFY_BOT_TOKEN: "xoxb-test-token" }).SLACK_NOTIFY_BOT_TOKEN).toBe("xoxb-test-token");
    const bad = configSchema.safeParse({ SLACK_NOTIFY_BOT_TOKEN: "xoxp-user-token-value" });
    expect(bad.success).toBe(false);
    if (!bad.success) expect(JSON.stringify(bad.error.issues)).not.toContain("xoxp-user-token-value");
  });

  it("accepts a channel id and refuses a channel name", () => {
    expect(configSchema.parse({ SLACK_NOTIFY_ADMIN_CHANNEL: "C0123456789" }).SLACK_NOTIFY_ADMIN_CHANNEL).toBe("C0123456789");
    expect(configSchema.safeParse({ SLACK_NOTIFY_ADMIN_CHANNEL: "#admins" }).success).toBe(false);
  });

  it("NOTIFY_QUEUE_MAX must be a positive integer", () => {
    expect(configSchema.parse({ NOTIFY_QUEUE_MAX: "5" }).NOTIFY_QUEUE_MAX).toBe(5);
    expect(configSchema.safeParse({ NOTIFY_QUEUE_MAX: "0" }).success).toBe(false);
  });
});
