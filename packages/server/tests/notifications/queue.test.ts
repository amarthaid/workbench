import { describe, it, expect } from "vitest";
import { createNotificationQueue } from "../../src/notifications/queue";
import type { Channel, SendResult } from "../../src/notifications/channels/types";
import type { NotificationEvent } from "../../src/notifications/events";
import type { Delivery } from "../../src/notifications/recipients";

const ev = (n: number): NotificationEvent => ({
  type: "approval.requested",
  requestId: `r${n}`,
  kind: "space.access",
  subject: "acme",
  requesterId: "u1",
});
const delivery = (id: string): Delivery => ({
  target: { type: "user", userId: id, email: `${id}@example.com` },
  message: { text: "hi", parts: [{ kind: "text", value: "hi" }] },
});

function recordingChannel(impl?: (d: string) => Promise<SendResult>): Channel & { sent: string[] } {
  const sent: string[] = [];
  return {
    name: "test",
    sent,
    enabled: () => true,
    async send(target) {
      const id = target.type === "user" ? (target.userId as string) : "channel";
      sent.push(id);
      return impl ? impl(id) : "sent";
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("notification queue", () => {
  it("sends every delivery, in order, one at a time", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const ch = recordingChannel(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await tick();
      inFlight--;
      return "sent";
    });
    const results: string[] = [];
    const q = createNotificationQueue({
      max: 10,
      resolve: async (e) => [delivery(`${e.requestId}a`), delivery(`${e.requestId}b`)],
      channels: [ch],
      onResult: (e, c, r) => results.push(`${e.requestId}:${c}:${r}`),
    });
    q.push(ev(1));
    q.push(ev(2));
    await q.flush(1000);
    expect(ch.sent).toEqual(["r1a", "r1b", "r2a", "r2b"]);
    expect(maxInFlight).toBe(1);
    expect(results).toEqual(["r1:test:sent", "r1:test:sent", "r2:test:sent", "r2:test:sent"]);
    expect(q.depth()).toBe(0);
  });

  it("is bounded: past max the newest is dropped and reported", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const results: string[] = [];
    const depths: number[] = [];
    const q = createNotificationQueue({
      max: 2,
      resolve: async (e) => {
        await gate;
        return [delivery(e.requestId)];
      },
      channels: [recordingChannel()],
      onResult: (e, _c, r) => results.push(`${e.requestId}:${r}`),
      onDepth: (n) => depths.push(n),
      warn: () => undefined,
    });
    q.push(ev(1)); // taken by the loop at once
    q.push(ev(2));
    q.push(ev(3));
    q.push(ev(4)); // over the bound
    expect(q.depth()).toBe(2);
    expect(results).toEqual(["r4:dropped"]);
    release();
    await q.flush(1000);
    expect(results.filter((r) => r.endsWith(":sent"))).toEqual(["r1:sent", "r2:sent", "r3:sent"]);
    expect(depths.at(-1)).toBe(0);
  });

  it("a throwing resolver or channel does not stop the loop", async () => {
    const results: string[] = [];
    const ch: Channel = {
      name: "test",
      enabled: () => true,
      send: async (t) => {
        if (t.type === "user" && t.userId === "r2") throw new Error("boom");
        return "sent";
      },
    };
    const q = createNotificationQueue({
      max: 10,
      resolve: async (e) => {
        if (e.requestId === "r1") throw new Error("db down");
        return [delivery(e.requestId)];
      },
      channels: [ch],
      onResult: (e, _c, r) => results.push(`${e.requestId}:${r}`),
      warn: () => undefined,
    });
    q.push(ev(1));
    q.push(ev(2));
    q.push(ev(3));
    await q.flush(1000);
    // A resolver that throws counts as failed, like a channel that throws.
    expect(results).toEqual(["r1:failed", "r2:failed", "r3:sent"]);
  });

  it("skips a channel that is not enabled", async () => {
    const results: string[] = [];
    const off: Channel = { name: "off", enabled: () => false, send: async () => "sent" };
    const q = createNotificationQueue({
      max: 10,
      resolve: async (e) => [delivery(e.requestId)],
      channels: [off],
      onResult: (e, c, r) => results.push(`${c}:${r}`),
    });
    q.push(ev(1));
    await q.flush(1000);
    expect(results).toEqual([]);
  });

  it("flush resolves by its deadline even if a send hangs", async () => {
    const hang: Channel = { name: "hang", enabled: () => true, send: () => new Promise<SendResult>(() => undefined) };
    const warnings: string[] = [];
    const q = createNotificationQueue({
      max: 10,
      resolve: async (e) => [delivery(e.requestId)],
      channels: [hang],
      warn: (m) => warnings.push(m),
    });
    q.push(ev(1));
    q.push(ev(2));
    const start = Date.now();
    await q.flush(50);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(q.depth()).toBe(1);
    // The hung in-flight event counts as not sent, as does the queued one.
    expect(warnings).toContain("2 notification(s) not sent before shutdown");
  });

  it("stops after flush: the loop does not run on against a closing DB, and later pushes are ignored", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const resolved: string[] = [];
    const q = createNotificationQueue({
      max: 10,
      resolve: async (e) => {
        resolved.push(e.requestId);
        if (e.requestId === "r1") await gate;
        return [delivery(e.requestId)];
      },
      channels: [recordingChannel()],
      warn: () => undefined,
    });
    q.push(ev(1));
    q.push(ev(2));
    await q.flush(20);
    release();
    await tick();
    await tick();
    q.push(ev(3));
    await tick();
    expect(resolved).toEqual(["r1"]);
    expect(q.depth()).toBe(1);
  });
});
