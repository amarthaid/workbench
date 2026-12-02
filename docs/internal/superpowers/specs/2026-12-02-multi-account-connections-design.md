# Multiple accounts per integration: design draft

Status: draft for review, not approved, nothing implemented.

## Goal

A person can connect several accounts of one integration (two Slack workspaces, a
work and a personal Google account). Tools take one optional `account`. With no
`account`, the call uses the person's default account, so everything that works today
keeps working with no change for people who only have one.

## Facts that shape the design (from a code survey)

- `connections` has `UNIQUE(user_id, integration)` and both upserts use
  `ON CONFLICT(user_id, integration)`. 17 raw SQL sites assume 0 or 1 rows.
- No plugin records who the remote account is. Slack returns `team` and
  `authed_user.id` and we drop them, so a second Connect overwrites the first.
- One funnel runs every tool call (`runSingle`, used by `execute_tools`, `/rest` and
  Space `/call`), and `createContext(userId, integration)` is where a plugin gets its
  credential. Plugins only see `ctx`.
- Tool input schemas strip unknown keys, and `newrelic` and `atlassian-jira` already
  have an unrelated `accountId` argument.
- Spaces are user level: consent hash, approvals, delegation (`runAs` is an owner id)
  and the owner-connected gate know nothing about accounts. Page JavaScript controls
  `args`.
- Cookie auth shares one Chromium profile per user, not per integration. Custom apps
  are already one app per account.

## Decisions proposed

1. **Data model.** `connections` gains `account` (a short alias, unique per user and
   integration, default `"default"`), `label` (display text), `remote_id` (the
   provider's stable id when known) and `is_default`. Unique key becomes
   `(user_id, integration, account)`. Exactly one default per user and integration:
   the first account connected, changeable in the portal; removing the default
   promotes the oldest remaining one. Existing rows become `account = "default"`,
   `is_default = 1`.
2. **Identity capture.** An optional plugin hook `identify(ctx)` returns
   `{ remoteId, label }` right after a token exchange (Slack team and user, Google
   email, GitHub login, Atlassian site). With `remoteId`, connecting the same remote
   account again updates that row instead of adding one. Without the hook the person
   names it ("Account 2"). Alias is derived from the label and can be renamed.
3. **Add versus reconnect.** Connect on the Apps page becomes "Add account"; each
   account row has "Reconnect". The intent (`add` or `reconnect:<account>`) rides in
   `pending_auth` through the OAuth round trip.
4. **Selecting an account on a call.** `account` is a sibling of `tool` and `args`
   (`{ tool, args, account }` in `execute_tools`, a top-level `account` key in the
   REST envelope), never inside `args`. That avoids collisions with tool arguments
   and keeps it from leaking to custom MCP servers. `runSingle` resolves it
   (default when absent) and calls `createContext(userId, integration, { account })`.
   Unknown alias answers `ACCOUNT_NOT_FOUND` with the aliases that exist.
   `list_integrations` returns `accounts: [{ account, label, default, connected }]`,
   and the `execute_tools` description documents `account`.
5. **Spaces.** A Space page cannot pick an account: `account` from a page is refused.
   A viewer's own calls use their default account. A delegated Space pins one owner
   account per integration when delegation is enabled; the pin is stored on the Space,
   shown on the consent screen and included in the consent hash, so changing it asks
   viewers again. Changing the owner's default account never changes a delegated Space.
6. **Scope of the first release.** OAuth and API key integrations only. Cookie
   integrations and the curl proxy (`/c/<integration>/...`) stay on the default
   account; custom apps are unchanged.
7. **Everything keyed by (user, integration) gains the account:** refresh lock key
   and in-process map, `markConnected` (resolve by connection id, not newest
   pending), the connect-binding cookie name, the Atlassian cloud-id cache, reconnect
   state, audit rows (new nullable `account` column), admin counts (`COUNT(DISTINCT
   user_id)`), disconnect (per account).
8. **Portal.** Apps tiles show "Connected (2)". App detail gets an Accounts list
   (label, remote id, Default chip, Set default, Rename, Reconnect, Disconnect) and an
   Add account button. Disconnect confirms the account by name.

## Open questions for review

- Rolling deploy: the old code's `ON CONFLICT(user_id, integration)` fails once that
  unique key is gone (PostgreSQL requires a matching constraint). Expand and contract
  across two release candidates, or keep the old key and store extra accounts
  elsewhere?
- Is a sibling `account` the right shape, or should it be part of each tool's schema so
  agents discover it through `get_tool_schema`?
- Is pinning the owner's account per delegated Space enough, or should delegation be
  per account in the owner's settings?
- Should a person be able to restrict which account an API key or agent may use?
- What breaks for integrations whose tools hold state tied to the one connection (for
  example clevertap's own project list inside the token)?
