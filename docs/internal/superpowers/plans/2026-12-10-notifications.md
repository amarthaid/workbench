# Notifications (Slack first): implementation plan

Spec: `docs/internal/superpowers/specs/2026-12-10-notifications-design.md`.
Read it first; it is the contract. This file fixes interfaces and task order.

Abbreviations: `S` = `packages/server/src`, `T` = `packages/server/tests`.

## Ground rules for every task

- Test-first. Server tests: `cd packages/server && npx vitest run tests/<file>`.
- Public repo: synthetic fixtures only (`dev@example.com`, `admin@example.com`,
  `acme`, `xoxb-test-token`). No real names, no company refs, no real tokens.
- No emoji, no em-dashes in any text (code comments, log lines, Slack copy, docs).
- Do not commit. Leave changes in the working tree; the coordinator commits.
- Do not edit files outside your task's list without saying so in the report.
- No DDL. No new dependency: use global `fetch`.
- Finish with `npm run build` at the repo root and the server's full test run.
  Report failures with output; do not hide them.

## Interfaces (fixed)

```ts
// S/notifications/events.ts
export type NotificationEvent =
  | { type: "approval.requested"; requestId: string; kind: string; subject: string; requesterId: string }
  | { type: "approval.decided"; requestId: string; kind: string; subject: string; requesterId: string;
      actorId: string; outcome: "approved" | "rejected" };

// S/notifications/index.ts
export function notify(event: NotificationEvent): void;          // sync, never throws
export function flushNotifications(timeoutMs: number): Promise<void>;
export function notificationsEnabled(): boolean;                  // any channel enabled
export function logNotificationsStatusOnce(log?: (m: string) => void): void;

// S/notifications/messages.ts
export interface Message {
  /** Plain fallback text (notifications, screen readers). No markup. */
  text: string;
  /** One line of body. Dynamic parts are already given as separate values so a channel escapes them. */
  parts: Array<{ kind: "text"; value: string } | { kind: "value"; value: string }>;
  link?: { label: string; url: string };
}
export function escapeSlack(s: string): string; // & < > escaped, control + bidi chars stripped

// S/notifications/recipients.ts
export type Target = { type: "user"; userId: string | null; email: string } | { type: "admin_channel" };
export interface Delivery { target: Target; message: Message }
export function resolveDeliveries(event: NotificationEvent): Promise<Delivery[]>;

// S/notifications/channels/types.ts
export type SendResult = "sent" | "skipped" | "failed";
export interface Channel {
  name: string;
  enabled(): boolean;
  /** Owns retries for transient errors. Never throws. */
  send(target: Target, message: Message): Promise<SendResult>;
}

// S/notifications/channels/slack.ts
export function createSlackChannel(opts: {
  token: string | undefined; adminChannel: string | undefined;
  fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number;
  warn?: (m: string) => void; debug?: (m: string) => void;
}): Channel;

// S/notifications/queue.ts
export function createNotificationQueue(opts: {
  max: number; resolve: (e: NotificationEvent) => Promise<Delivery[]>; channels: Channel[];
  onResult?: (event: NotificationEvent, channel: string, result: SendResult | "dropped") => void;
}): { push(e: NotificationEvent): void; flush(timeoutMs: number): Promise<void>; depth(): number };
```

Links (all from `config.PORTAL_URL`, trailing slash trimmed):
- account requested: `/admin/approvals`
- space requested: `/spaces`
- account approved: `/` (sign in)
- space decided: approved `/s/<encodeURIComponent(name)>`, rejected `/spaces`

## Task 1: notifications module (new files only)

Files: `S/notifications/{events,index,queue,recipients,messages}.ts`,
`S/notifications/channels/{types,slack}.ts`, `S/config.ts` (three keys),
`S/telemetry/metrics.ts` (counter + gauge),
tests `T/notifications/{messages,recipients,slack,queue,notify}.test.ts`.

Config keys:
- `SLACK_NOTIFY_BOT_TOKEN`: optional string; if set must match `/^xoxb-/`
  (refine; the error message must not echo the value).
- `SLACK_NOTIFY_ADMIN_CHANNEL`: optional string, `/^[CG][A-Z0-9]{6,}$/`.
- `NOTIFY_QUEUE_MAX`: int, positive, default 1000.

Metrics: `workbench_notifications_total{channel,event,result}`,
`workbench_notifications_queue_depth` gauge.

Behaviour, each with a test:
- messages: text never contains the request's `message` or decision note
  (the event does not carry them; assert the renderer API cannot take them);
  `escapeSlack` covers `&<>`, `<!channel>`, control and bidi chars; Space name
  URL-encoded in links.
- recipients: one row of the spec table per test. Admins come from
  `config.ADMIN_EMAILS`; admin channel added only when configured. Space owner
  via `getSpace`; Space gone → no deliveries. Requester and owner read from
  `users`; disabled or pending user skipped (except the approved activation
  requester). Actor never a recipient. `account.activate` + `rejected` → [].
- slack: lookup cache hit avoids a second `users.lookupByEmail`; negative cache
  on `users_not_found` (result `skipped`); 429 waits `Retry-After` (capped at
  30 s) then retries; 5xx/network retried, max 3 attempts → `failed`;
  `ok:false` permanent codes not retried; auth errors warn at most once per
  minute; token never in any log line; `enabled()` false without token; admin
  channel target without configured channel → `skipped`. Request body: JSON,
  `Authorization: Bearer`, `unfurl_links:false`, `unfurl_media:false`, `text`
  and `blocks` (section mrkdwn with escaped values + actions button with url).
- queue: bounded (drop newest, `onResult` "dropped"); sequential; a throwing
  resolver or channel does not stop the loop; `flush` resolves by its deadline
  even if a send hangs.
- notify: no channel enabled → nothing queued; never throws even if the queue
  push throws.

## Task 2: wiring (depends on Task 1)

Files: `S/approvals/engine.ts`, `S/approvals/signup.ts`, `S/index.ts`,
tests `T/approvals/notify-emit.test.ts`.

- `engine.createRequest`: after `insertRequest` returns an id, `notify(requested)`.
- `engine.decide` → `settle`: `notify(decided)` for `approved`/`rejected` only.
- `signup.createUserForSignup`: capture the id from `insertRequest` inside the
  tx, `notify(requested)` after the tx resolves. A throwing tx emits nothing.
- `signup.ensurePendingRequest`: `notify(requested)` when an id was inserted.
- `index.ts`: call `logNotificationsStatusOnce()` at boot; shutdown
  `flushAudit` dep becomes
  `(ms, o) => Promise.all([flushAuditDestinations(ms, o), o.final ? flushNotifications(ms) : undefined])`.
- Tests: `vi.mock("../../src/notifications", ...)` spy; assert exact events for
  create, signup pending, self-heal, approve, reject, and none for cancel,
  auto-reject, moot, lost, duplicate open request, admin self-release.

## Task 3: docs (parallel with 1 and 2)

Files: `docs/site/_content/reference/environment.md` (three rows),
`docs/site/_content/deploy/admin.md` (new section "Slack notifications":
creating the Slack app, scopes `chat:write users:read users:read.email`,
inviting the bot to the admin channel, what is sent and what is not, best
effort delivery), `docs/findings/2026-12-10-slack-notifications.md`,
`CLAUDE.md` findings index line.

## Task 4: review

Fable reviews the full diff against the spec. Coordinator applies fixes,
reruns build and tests, commits.
