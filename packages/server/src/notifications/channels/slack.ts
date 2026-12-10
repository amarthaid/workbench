import { escapeSlack, type Message } from "../messages";
import type { Target } from "../recipients";
import type { Channel, SendResult } from "./types";

// One instance Slack bot. Recipients are found by email (users.lookupByEmail)
// and messaged by Slack user id (chat.postMessage opens the DM); the optional
// admin channel is posted to by id. Scopes: chat:write, users:read,
// users:read.email.
//
// Slack answers most errors as HTTP 200 with `{ ok: false, error }` (see
// docs/findings/2026-06-11-slack-user-token-oauth.md), so `ok` decides, not
// the status. The token is only ever put in the Authorization header: no log
// line or returned value carries it, and error logs name the Slack error code
// only (never an upstream message or a URL).

const API = "https://slack.com/api";
const MAX_ATTEMPTS = 3;
const RETRY_AFTER_CAP_MS = 30_000;
const BACKOFF_MS = [500, 1_000];
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 1_000;
const AUTH_WARN_EVERY_MS = 60_000;

const PERMANENT = new Set([
  "invalid_auth",
  "not_authed",
  "account_inactive",
  "token_revoked",
  "token_expired",
  "missing_scope",
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "users_not_found",
  "user_not_found",
]);
const AUTH = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "missing_scope"]);
const RETRYABLE = new Set(["internal_error", "fatal_error", "service_unavailable", "request_timeout", "ratelimited"]);

export interface SlackChannelOptions {
  token: string | undefined;
  adminChannel: string | undefined;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  warn?: (m: string) => void;
  debug?: (m: string) => void;
}

/** Per-delivery retry budget. */
interface Budget {
  rateLimited: boolean;
}

type CallResult = { ok: true; data: Record<string, unknown> } | { ok: false; code: string };

/** A Slack error code as we log it: Slack's vocabulary is snake_case; anything else is not echoed. */
function safeCode(v: unknown): string {
  return typeof v === "string" && /^[a-z0-9_]{1,64}$/.test(v) ? v : "unknown_error";
}

/**
 * Block Kit mrkdwn for the body: fixed copy and values, every piece escaped.
 * Values are not wrapped in formatting (a `*`, `_`, `~` or backtick inside one
 * would break it), and the section is sent `verbatim` so Slack does not
 * auto-link anything either.
 */
export function slackMrkdwn(message: Message): string {
  return message.parts.map((p) => escapeSlack(p.value)).join("");
}

/** Retry-After in ms, capped; 1 s when missing, empty or not a number (Number(null) is 0). */
export function retryAfterMs(header: string | null): number {
  const raw = header?.trim();
  if (!raw) return 1_000;
  const secs = Number(raw);
  return Number.isFinite(secs) && secs >= 0 ? Math.min(secs * 1000, RETRY_AFTER_CAP_MS) : 1_000;
}

export function slackPayload(channel: string, message: Message): Record<string, unknown> {
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: slackMrkdwn(message), verbatim: true } }];
  if (message.link) {
    blocks.push({
      type: "actions",
      elements: [{ type: "button", text: { type: "plain_text", text: message.link.label }, url: message.link.url }],
    });
  }
  return {
    channel,
    // `text` is parsed as mrkdwn too, so it is escaped like the blocks.
    text: escapeSlack(message.text),
    blocks,
    unfurl_links: false,
    unfurl_media: false,
  };
}

export function createSlackChannel(opts: SlackChannelOptions): Channel {
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.()));
  const now = opts.now ?? Date.now;
  const warn = opts.warn ?? ((m: string) => console.warn(`[notify:slack] ${m}`));
  const debug = opts.debug ?? (() => undefined);
  const token = opts.token?.trim() || undefined;
  const adminChannel = opts.adminChannel?.trim() || undefined;

  // email (lower case) -> Slack user id, or null for users_not_found.
  const cache = new Map<string, { id: string | null; expires: number }>();
  let lastAuthWarn = -Infinity;

  function report(method: string, code: string): void {
    if (AUTH.has(code)) {
      const t = now();
      if (t - lastAuthWarn < AUTH_WARN_EVERY_MS) return;
      lastAuthWarn = t;
      warn(`${method} failed: ${code} (check SLACK_NOTIFY_BOT_TOKEN and the app's scopes)`);
      return;
    }
    warn(`${method} failed: ${code}`);
  }

  async function call(
    method: string,
    body: Record<string, string> | Record<string, unknown>,
    form: boolean,
    budget: Budget
  ): Promise<CallResult> {
    let last = "unknown_error";
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const retry = attempt < MAX_ATTEMPTS;
      let res: Response;
      try {
        res = await doFetch(`${API}/${method}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8",
          },
          body: form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        last = "network_error";
        if (retry) await sleep(BACKOFF_MS[attempt - 1] ?? 1_000);
        continue;
      }
      if (res.status === 429) {
        last = "ratelimited";
        await res.body?.cancel().catch(() => undefined);
        // One wait on a 429 per delivery (lookup and post share it): a second
        // fails the delivery, so one slow event cannot hold the loop for minutes.
        if (budget.rateLimited || !retry) break;
        budget.rateLimited = true;
        await sleep(retryAfterMs(res.headers.get("retry-after")));
        continue;
      }
      if (res.status >= 500) {
        last = `http_${res.status}`;
        await res.body?.cancel().catch(() => undefined);
        if (retry) await sleep(BACKOFF_MS[attempt - 1] ?? 1_000);
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, code: `http_${res.status}` };
      }
      let data: Record<string, unknown>;
      try {
        data = (await res.json()) as Record<string, unknown>;
      } catch {
        return { ok: false, code: "bad_response" };
      }
      if (data?.ok === true) return { ok: true, data };
      const code = safeCode(data?.error);
      if (PERMANENT.has(code) || !RETRYABLE.has(code)) return { ok: false, code };
      last = code;
      if (retry) await sleep(BACKOFF_MS[attempt - 1] ?? 1_000);
    }
    return { ok: false, code: last };
  }

  /** Slack user id, null when Slack has nobody with that email, "failed" otherwise. */
  async function lookup(email: string, budget: Budget): Promise<string | null | "failed"> {
    const key = email.trim().toLowerCase();
    const hit = cache.get(key);
    if (hit && hit.expires > now()) return hit.id;
    if (hit) cache.delete(key);
    const r = await call("users.lookupByEmail", { email: key }, true, budget);
    let id: string | null;
    if (r.ok) {
      const user = r.data.user as { id?: unknown } | undefined;
      if (typeof user?.id !== "string" || !user.id) return "failed";
      id = user.id;
    } else if (r.code === "users_not_found") {
      id = null;
    } else {
      report("users.lookupByEmail", r.code);
      return "failed";
    }
    if (cache.size >= CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { id, expires: now() + CACHE_TTL_MS });
    return id;
  }

  return {
    name: "slack",
    enabled: () => !!token,
    async send(target: Target, message: Message): Promise<SendResult> {
      try {
        if (!token) return "skipped";
        const budget: Budget = { rateLimited: false };
        let channel: string;
        let email: string | null = null;
        if (target.type === "admin_channel") {
          if (!adminChannel) return "skipped";
          channel = adminChannel;
        } else {
          email = target.email;
          const id = await lookup(target.email, budget);
          if (id === "failed") return "failed";
          if (id === null) {
            debug("users.lookupByEmail: users_not_found, skipped");
            return "skipped";
          }
          channel = id;
        }
        const r = await call("chat.postMessage", slackPayload(channel, message), false, budget);
        if (r.ok) return "sent";
        // A cached id that no longer resolves: look it up again next time.
        if (email && (r.code === "channel_not_found" || r.code === "user_not_found")) cache.delete(email.trim().toLowerCase());
        report("chat.postMessage", r.code);
        return "failed";
      } catch {
        warn("send failed: unexpected_error");
        return "failed";
      }
    },
  };
}
