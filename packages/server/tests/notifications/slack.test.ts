import { describe, it, expect, vi } from "vitest";
import { createSlackChannel } from "../../src/notifications/channels/slack";
import type { Message } from "../../src/notifications/messages";
import type { Target } from "../../src/notifications/recipients";

const TOKEN = "xoxb-test-token";
const user: Target = { type: "user", userId: "u1", email: "Dev@Example.com" };
const message: Message = {
  text: "<!channel> asks for access to Space acme",
  parts: [
    { kind: "value", value: "<!channel>" },
    { kind: "text", value: " asks for access to Space " },
    { kind: "value", value: "a&b" },
  ],
  link: { label: "Open Spaces", url: "https://portal.example.com/spaces" },
};

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | Error;

/** A fake fetch: per Slack method, a list of replies consumed in order (the last one repeats). */
function fakeSlack(replies: Record<string, Reply[]>) {
  const calls: Array<{ method: string; init: RequestInit }> = [];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).replace("https://slack.com/api/", "");
    calls.push({ method, init: init ?? {} });
    const list = replies[method] ?? [{ body: { ok: false, error: "unknown_method" } }];
    const r = list.length > 1 ? list.shift()! : list[0];
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body ?? { ok: true }), { status: r.status ?? 200, headers: r.headers });
  });
  return { fetch: fetchFn as unknown as typeof fetch, calls };
}

function channel(f: ReturnType<typeof fakeSlack>, extra: Partial<Parameters<typeof createSlackChannel>[0]> = {}) {
  const logs: string[] = [];
  const sleeps: number[] = [];
  let t = 1_000_000;
  const ch = createSlackChannel({
    token: TOKEN,
    adminChannel: "C0123456789",
    fetch: f.fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => t,
    warn: (m) => logs.push(`warn ${m}`),
    debug: (m) => logs.push(`debug ${m}`),
    ...extra,
  });
  return { ch, logs, sleeps, advance: (ms: number) => (t += ms) };
}

const LOOKUP_OK = { body: { ok: true, user: { id: "U111" } } };
const POST_OK = { body: { ok: true } };

describe("slack channel", () => {
  it("is disabled without a token and skips everything", async () => {
    const f = fakeSlack({});
    const ch = createSlackChannel({ token: undefined, adminChannel: undefined, fetch: f.fetch });
    expect(ch.enabled()).toBe(false);
    expect(await ch.send(user, message)).toBe("skipped");
    expect(f.calls).toHaveLength(0);
  });

  it("looks up by email, then posts a DM with an escaped Block Kit body", async () => {
    const f = fakeSlack({ "users.lookupByEmail": [LOOKUP_OK], "chat.postMessage": [POST_OK] });
    const { ch } = channel(f);
    expect(ch.enabled()).toBe(true);
    expect(await ch.send(user, message)).toBe("sent");
    expect(f.calls.map((c) => c.method)).toEqual(["users.lookupByEmail", "chat.postMessage"]);
    const lookup = f.calls[0].init;
    expect(String(lookup.body)).toBe("email=dev%40example.com");
    const post = f.calls[1].init;
    expect((post.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect((post.headers as Record<string, string>)["Content-Type"]).toContain("application/json");
    const body = JSON.parse(String(post.body));
    expect(body).toMatchObject({ channel: "U111", unfurl_links: false, unfurl_media: false });
    expect(body.text).toBe("&lt;!channel&gt; asks for access to Space acme");
    expect(body.blocks[0]).toEqual({
      type: "section",
      text: { type: "mrkdwn", text: "&lt;!channel&gt; asks for access to Space a&amp;b", verbatim: true },
    });
    expect(body.blocks[1]).toEqual({
      type: "actions",
      elements: [{ type: "button", text: { type: "plain_text", text: "Open Spaces" }, url: "https://portal.example.com/spaces" }],
    });
    expect(JSON.stringify(body)).not.toContain("<!channel>");
  });

  it("caches a lookup: the second send does not call users.lookupByEmail", async () => {
    const f = fakeSlack({ "users.lookupByEmail": [LOOKUP_OK], "chat.postMessage": [POST_OK] });
    const { ch } = channel(f);
    await ch.send(user, message);
    await ch.send({ ...user, email: "dev@example.com" }, message);
    expect(f.calls.filter((c) => c.method === "users.lookupByEmail")).toHaveLength(1);
    expect(f.calls.filter((c) => c.method === "chat.postMessage")).toHaveLength(2);
  });

  it("looks up again after an hour", async () => {
    const f = fakeSlack({ "users.lookupByEmail": [LOOKUP_OK], "chat.postMessage": [POST_OK] });
    const { ch, advance } = channel(f);
    await ch.send(user, message);
    advance(60 * 60 * 1000 + 1);
    await ch.send(user, message);
    expect(f.calls.filter((c) => c.method === "users.lookupByEmail")).toHaveLength(2);
  });

  it("users_not_found is a skip, negative-cached, logged at debug only, never retried", async () => {
    const f = fakeSlack({ "users.lookupByEmail": [{ body: { ok: false, error: "users_not_found" } }] });
    const { ch, logs } = channel(f);
    expect(await ch.send(user, message)).toBe("skipped");
    expect(await ch.send(user, message)).toBe("skipped");
    expect(f.calls).toHaveLength(1);
    expect(logs.every((l) => l.startsWith("debug"))).toBe(true);
  });

  it("429 waits Retry-After, capped at 30 s, and retries", async () => {
    for (const [header, wait] of [["5", 5_000], ["600", 30_000]] as const) {
      const f = fakeSlack({
        "users.lookupByEmail": [LOOKUP_OK],
        "chat.postMessage": [{ status: 429, headers: { "Retry-After": header } }, POST_OK],
      });
      const { ch, sleeps } = channel(f);
      expect(await ch.send(user, message)).toBe("sent");
      expect(sleeps).toEqual([wait]);
    }
  });

  it("a 429 with no or an empty Retry-After waits 1 s, not 0", async () => {
    for (const headers of [{}, { "Retry-After": "" }] as Array<Record<string, string>>) {
      const f = fakeSlack({ "chat.postMessage": [{ status: 429, headers }, POST_OK] });
      const { ch, sleeps } = channel(f);
      expect(await ch.send({ type: "admin_channel" }, message)).toBe("sent");
      expect(sleeps).toEqual([1_000]);
    }
  });

  it("allows one 429 wait per delivery: a second 429 fails it", async () => {
    const f = fakeSlack({
      "users.lookupByEmail": [{ status: 429, headers: { "Retry-After": "2" } }, LOOKUP_OK],
      "chat.postMessage": [{ status: 429, headers: { "Retry-After": "2" } }, POST_OK],
    });
    const { ch, sleeps } = channel(f);
    expect(await ch.send(user, message)).toBe("failed");
    expect(sleeps).toEqual([2_000]);
    expect(f.calls.map((c) => c.method)).toEqual(["users.lookupByEmail", "users.lookupByEmail", "chat.postMessage"]);
  });

  it("does not wrap values in formatting: * _ ~ and backticks stay as text", async () => {
    const f = fakeSlack({ "chat.postMessage": [POST_OK] });
    const { ch } = channel(f);
    const m: Message = { text: "x", parts: [{ kind: "text", value: "Space " }, { kind: "value", value: "a*b_c~d`e" }] };
    await ch.send({ type: "admin_channel" }, m);
    const body = JSON.parse(String(f.calls[0].init.body));
    expect(body.blocks[0].text).toEqual({ type: "mrkdwn", text: "Space a*b_c~d`e", verbatim: true });
  });

  it("5xx and network errors are retried, at most 3 attempts, then failed", async () => {
    const f = fakeSlack({
      "users.lookupByEmail": [LOOKUP_OK],
      "chat.postMessage": [{ status: 503 }, new TypeError("fetch failed"), { status: 502 }],
    });
    const { ch, logs } = channel(f);
    expect(await ch.send(user, message)).toBe("failed");
    expect(f.calls.filter((c) => c.method === "chat.postMessage")).toHaveLength(3);
    expect(logs.some((l) => l.includes("chat.postMessage failed: http_502"))).toBe(true);
  });

  it("a transient error then success is sent", async () => {
    const f = fakeSlack({ "users.lookupByEmail": [LOOKUP_OK], "chat.postMessage": [{ status: 500 }, POST_OK] });
    const { ch } = channel(f);
    expect(await ch.send(user, message)).toBe("sent");
  });

  it("ok:false with a permanent code is not retried", async () => {
    for (const code of ["channel_not_found", "not_in_channel", "is_archived"]) {
      const f = fakeSlack({ "chat.postMessage": [{ body: { ok: false, error: code } }] });
      const { ch } = channel(f);
      expect(await ch.send({ type: "admin_channel" }, message)).toBe("failed");
      expect(f.calls).toHaveLength(1);
    }
  });

  it("ok:false with a retryable code is retried", async () => {
    const f = fakeSlack({ "chat.postMessage": [{ body: { ok: false, error: "internal_error" } }, POST_OK] });
    const { ch } = channel(f);
    expect(await ch.send({ type: "admin_channel" }, message)).toBe("sent");
    expect(f.calls).toHaveLength(2);
  });

  it("auth errors are not retried and warn at most once a minute", async () => {
    const f = fakeSlack({ "chat.postMessage": [{ body: { ok: false, error: "invalid_auth" } }] });
    const { ch, logs, advance } = channel(f);
    for (let i = 0; i < 3; i++) expect(await ch.send({ type: "admin_channel" }, message)).toBe("failed");
    expect(f.calls).toHaveLength(3);
    expect(logs.filter((l) => l.includes("invalid_auth"))).toHaveLength(1);
    advance(60_001);
    await ch.send({ type: "admin_channel" }, message);
    expect(logs.filter((l) => l.includes("invalid_auth"))).toHaveLength(2);
  });

  it("never puts the token in a log line, whatever Slack or the network says", async () => {
    const f = fakeSlack({
      "users.lookupByEmail": [new Error(`boom ${TOKEN}`)],
      "chat.postMessage": [{ body: { ok: false, error: `bad ${TOKEN}` } }],
    });
    const { ch, logs } = channel(f);
    await ch.send(user, message);
    await ch.send({ type: "admin_channel" }, message);
    expect(logs.length).toBeGreaterThan(0);
    for (const l of logs) expect(l).not.toContain("xoxb");
  });

  it("an admin channel target without a configured channel is skipped", async () => {
    const f = fakeSlack({});
    const { ch } = channel(f, { adminChannel: undefined });
    expect(await ch.send({ type: "admin_channel" }, message)).toBe("skipped");
    expect(f.calls).toHaveLength(0);
  });

  it("posts to the configured admin channel id", async () => {
    const f = fakeSlack({ "chat.postMessage": [POST_OK] });
    const { ch } = channel(f);
    expect(await ch.send({ type: "admin_channel" }, message)).toBe("sent");
    expect(JSON.parse(String(f.calls[0].init.body)).channel).toBe("C0123456789");
  });
});
