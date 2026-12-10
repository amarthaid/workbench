# Notifications: design

Status: agreed in brainstorming on 2026-12-10. Slack is the first channel; the
module is built so other events and channels plug in without touching callers.

## Goal

Tell people when something needs them or something they asked for is settled.
Starting events, both from the maker-checker engine
(`docs/findings/2026-11-27-maker-checker.md`):

| Event | Recipient | Message |
|---|---|---|
| sign-up pending (`account.activate` requested) | every admin (DM) + admin channel | "New sign-up waiting: `<email>`" + button to Admin, Approvals |
| Space access asked (`space.access` requested) | Space owner (DM) | "`<email>` asks for access to Space `<name>`" + button to Spaces |
| account approved (Approvals queue, or enabling a pending user on the Users tab) | the new user (DM) | "Your Workbench account is active" + sign-in link |
| account rejected | nobody | silent: the bot never confirms to a stranger that they were reviewed |
| Space access approved / rejected | requester (DM) | "Access to `<name>` granted / declined" + link |
| cancelled, auto-rejected, already satisfied, lost race | nobody | |

## Decisions

1. **Sender is one instance Slack bot.** An admin installs a Slack app in the
   workspace; the server DMs recipients found by email (`users.lookupByEmail`)
   and optionally posts to one admin channel. Rejected: an incoming webhook
   (cannot DM), the person's own Slack connection (posts as themselves, and a
   brand-new pending user has none).
2. **Config is env only.** `SLACK_NOTIFY_BOT_TOKEN` (optional, must start with
   `xoxb-`), `SLACK_NOTIFY_ADMIN_CHANNEL` (optional, a channel id), plus the
   existing `PORTAL_URL` for links. No token: the feature is off, logged once at
   boot. No admin UI, no test button, no per-event toggles in v1.
3. **Delivery is best effort, in memory.** Bounded queue, one background sender
   per process, same shape as the Kafka audit copy (`audit/kafka.ts`). A restart
   loses what is queued. The approval itself is durable and visible in the
   portal, so the loss is the ping. A DB outbox is the documented upgrade path;
   the channel and event interfaces do not change when it lands.
4. **The requester's free-text message never goes to Slack.** It is
   user-controlled (mrkdwn, `<!channel>`, disguised links). The ping links to
   the portal, where the decision is made. Decision notes are not sent either.

## Architecture

```
packages/server/src/notifications/
  events.ts      NotificationEvent union (approval.requested, approval.decided)
  index.ts       notify(event): sync, void, never throws; enqueue only
  queue.ts       bounded queue + background loop; flush(deadline) for shutdown
  recipients.ts  event -> Delivery[] (resolved in the background, DB reads here)
  messages.ts    event + context -> channel-neutral Message { text, parts, link }
  channels/
    types.ts     Channel { name; enabled(); send(target, message) }
    slack.ts     Slack bot channel (lookup cache, postMessage, error mapping)
```

`notify()` is the only thing callers import. It does no I/O and cannot fail the
caller. Recipient resolution (admins, Space owner, emails) happens in the
background loop, so the request path never waits on it.

`Delivery` is `{ target, message }` where a target is
`{ type: "user", userId, email }` (userId null for an admin with no row yet) or
`{ type: "admin_channel" }`. A delivery has no channel: the queue offers every
delivery to every enabled channel.

`Message` is `{ text, parts, link? }`: `text` is a plain fallback; `parts` is
the body as fixed copy (`kind: "text"`) and dynamic values (`kind: "value"`),
kept apart so each channel escapes values for its own markup; `link` is a label
and a URL built from `PORTAL_URL`. Renderers take only the values they show, so
there is no slot for the requester's message or a note.

### Emit points (all after commit)

Emitting inside a transaction would ping for a rolled-back request.

1. `approvals/engine.ts` `createRequest`: after `insertRequest` returns an id.
2. `approvals/signup.ts` `createUserForSignup`: after the transaction commits,
   when the user is pending and a request id was inserted.
3. `approvals/signup.ts` `ensurePendingRequest`: when `insertRequest` returns an id
   (self-healed request).
4. `approvals/engine.ts` `decide` → `settle`: only for outcomes `approved` and
   `rejected`. The recipients resolver drops `account.activate` + `rejected`.
5. `admin/users.ts` `enableUser`: enabling a pending user closes its open
   `account.activate` request as approved; after the commit, when a request was
   closed, emit `approval.decided` approved (actor = the admin).
6. Not emitted: admin self-release (`settleSignInStatus`), cancel, disable,
   Space delete, auto-reject, moot, lost.

In `createRequest` and `settle` the notify call comes before the post-commit
re-read of the request, so a failing read cannot skip it.

### Recipients

- Both `approval.requested` resolvers load the request and send nothing unless
  it is still `pending` (decided or cancelled while queued) and the row exists.
- `approval.requested` / `account.activate`: each email in `ADMIN_EMAILS` as a
  user target, plus `admin_channel` when configured. An admin with no user row
  is still told, and so is one whose own row is pending (released at their next
  sign-in); a disabled admin is skipped. Rows are matched case-insensitively and
  deterministically: exact-case match first, then an active row, then lowest id.
- `approval.requested` / `space.access`: the Space owner, only for the very
  Space the request was made for (`liveSpace` from `approvals/kinds.ts`: the
  pinned `space_created_at` must match; a missing pin fails closed). Owner email
  from `users`.
- `approval.decided` / `account.activate` / `approved`: the requester.
- `approval.decided` / `space.access` / any: the requester.
- Never a disabled or pending user as a DM recipient, except the requester of an
  approved activation (who is active by then) and pending admins as above. A
  disabled requester of an approved activation is skipped. Never the actor
  themselves.

### Slack channel

- Lookup: `users.lookupByEmail`. Per-process cache, 1 h for hits and for
  `users_not_found` (negative cache), bounded size. `users_not_found` is a skip,
  logged at debug, never retried.
- Lookup is sent form-encoded (a read method); `chat.postMessage` is JSON.
- Send: `chat.postMessage` with `channel` = Slack user id (opens the DM) or the
  admin channel id. `text` fallback (escaped, since Slack parses it as mrkdwn
  too) plus Block Kit: one section (mrkdwn, `verbatim: true`, values rendered
  plainly with no formatting around them) and one button whose URL is built from
  `PORTAL_URL` only. `unfurl_links` and `unfurl_media` false. A cached user id
  is dropped when `chat.postMessage` answers `channel_not_found`.
- Escaping: every dynamic value (emails, Space names) goes through mrkdwn
  escaping (`&`, `<`, `>`), and control, bidi, zero-width (U+200B-200D, U+2060,
  U+FEFF) and line/paragraph separator (U+2028, U+2029) characters are
  stripped.
- Required scopes: `chat:write`, `users:read`, `users:read.email`. The bot must
  be invited to the admin channel.
- Errors: HTTP 429 waits `Retry-After` (capped at 30 s; 1 s when the header is
  missing or empty) and retries, at most once per delivery (lookup and post
  share the allowance), so one event cannot hold the loop for long; a second 429
  fails the delivery. 5xx, network errors and the retryable `ok:false` codes
  (`internal_error`, `fatal_error`, `service_unavailable`, `request_timeout`,
  `ratelimited`) retry with backoff, at most 3 attempts per call. Every other
  `ok:false` code fails without a retry; the permanent ones include
  `invalid_auth`, `not_authed`, `account_inactive`, `token_revoked`,
  `token_expired`, `missing_scope`, `channel_not_found`, `not_in_channel`,
  `is_archived`, `users_not_found` and `user_not_found`. Auth errors log a warning at most once a minute. Slack returns
  errors as HTTP 200 `{ ok: false }` (see the 2026-06-11 Slack finding).
- Token never logged; error logs carry the Slack error code only.

### Queue

- `NOTIFY_QUEUE_MAX` (default 1000). Past it, new events are dropped and
  counted. One loop, sequential sends (Slack rate limit is per method and
  workspace; we stay far below it at approval volume).
- Shutdown: no step of its own in `shutdown.ts`. The final audit flush step
  (`flushAudit` with `final: true`) also runs `flushNotifications` with the same
  cap. Flush sets a stopped flag: the loop finishes at most the send in flight
  and starts nothing more (the DB is closing), later pushes are ignored, and the
  number left (queued plus in flight) is logged.
- Dropped events are reported once per channel. A resolver that throws counts
  as `failed` once per channel.

### Metrics

`workbench_notifications_total{channel,event,result}` with result in
`sent|skipped|failed|dropped`, and `workbench_notifications_queue_depth`, fed by
an `onDepth` callback on the queue (an event with no recipients produces no
result, so `onResult` alone could not keep it current). The queue also takes an
optional `warn`.

## Testing

- Unit: messages (escaping, links, no requester message), recipients (each row
  of the table, disabled users skipped, missing Space), Slack channel against a
  fake `fetch` (lookup cache, negative cache, 429 + Retry-After, `ok:false`
  permanent vs retryable), queue (bound, drop count, flush deadline, a throwing
  channel does not stop the loop).
- Integration: approvals engine and signup emit exactly the events in the table
  (spy on `notify`), and nothing when the transaction rolls back.
- Off by default: with no token, `notify()` enqueues nothing.
- `notifications/index.ts` exports `_setNotificationStateForTest` (test seam);
  state is built lazily from `config` so tests can change config.

## Out of scope (later)

DB outbox, reminders for stale requests, per-user opt-out, admin UI for config,
other channels (email, portal inbox), other events.
