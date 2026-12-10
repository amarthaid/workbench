# Slack notifications for approvals

A generic notifications module (`packages/server/src/notifications/`) now pings
people over Slack when an approval needs them or settles. The design is in
`docs/internal/superpowers/specs/2026-12-10-notifications-design.md`. These are
the parts that were not obvious.

## One instance bot, configured from env

DMs need a bot token: an incoming webhook can only post to one channel, and the
person's own Slack connection would post as themselves (and a brand-new pending
user has none). Recipients are found by their Workbench email through
`users.lookupByEmail`, so the bot needs `users:read.email` as well as
`chat:write`. No `SLACK_NOTIFY_BOT_TOKEN` means the module is off and
`notify()` queues nothing.

## Emit after commit, and before anything else can throw

An event sent inside a transaction would ping for a request that rolled back.
Every emit runs after the commit. In the engine, `notify` also runs *before*
the re-read of the request after the commit, because that re-read can throw on
a DB blip and would otherwise lose a ping for a decision that already happened.

## There was a second approve path

The Users tab's enable action closes an open `account.activate` request
without going through `engine.decide`, so the first version sent nothing for
it, though the docs promised it. Any new path that closes a request must emit
too. Admin self-release, cancel, disable and Space delete stay silent on
purpose.

## Resolve recipients late, and recheck

Recipients are resolved in the background sender, not on the request path. By
then a request can already be cancelled or decided, or its Space deleted and
recreated under the same name. The `requested` resolvers reload the request,
send nothing unless it is still pending, and reuse `liveSpace` (the pinned
`space_created_at` check), failing closed when the pin is missing.

## Slack text is hostile

Values are user-influenced (emails, Space names), and the requester's free-text
message is never sent at all: events carry ids only, so a renderer cannot reach
it. Values are escaped (`& < >`), and control, bidi, zero-width and line
separator characters are stripped. The section uses `verbatim: true`, because
escaping alone still lets Slack auto-link URLs and channel names. Values are not
wrapped in `*bold*`, because a `*`, `_` or backtick in a value breaks the
formatting. The bidi ranges are written as `\u` escapes in the source: the
first version had literal invisible characters that no reviewer could see.

## 429 without Retry-After

`Number(null)` is `0`, so a 429 without the header retried at once. The header
is now read first, with a 1 s fallback. A delivery gets one 429 wait, because
one long wait holds the single sequential loop and every admin DM queued
behind it.

## Best effort

The queue is in memory per process, like the Kafka audit copy. A restart loses
what is queued, but the approval itself stays in the portal. A DB outbox is the
upgrade path; the channel and event interfaces do not change when it lands.
