# Multiple accounts per integration

Status: design agreed in discussion, reviewed once (independent review applied). Not implemented.

## Goal and the one rule

A person can connect more than one account of the same integration: two Slack
accounts (same workspace or different workspaces), two Gmail addresses, two GitHub
logins. Tools take one optional `account`. With no `account`, the call uses the
person's default account.

**One account must look and feel exactly like today.** No new control on tiles, no
new argument to learn, no new error. Everything below only becomes visible once a
person has added a second account to an integration, and then it asks them to decide
explicitly instead of guessing.

## Scope decisions (from the product owner)

- Accounts are per integration. "Two Gmail addresses" means two accounts of the
  `google-gmail` integration. Grouping one login across the seven Google integrations
  is a later step, not part of this design.
- Same remote workspace, different person, is allowed: the provider identity used to
  recognise an account is the pair (workspace, user), not the workspace alone.
- Spaces stay simple: a Space page never chooses an account.
- Delegated Spaces show viewers a label, and swapping the owner's account only pauses
  the Space (the existing pause-and-reconfirm path), it does not re-ask viewers.

## Facts that shape the design (code survey)

- `connections` has `UNIQUE(user_id, integration)` and both upserts use
  `ON CONFLICT(user_id, integration)`. 17 raw SQL sites assume 0 or 1 rows.
- No plugin records who the remote account is (Slack returns team and user id and we
  drop them), so a second Connect today overwrites the first.
- One funnel runs every tool call (`runSingle`, used by `execute_tools`, `/rest` and
  Space `/call`); `createContext(userId, integration)` is where a plugin gets its
  credential. Plugins only see `ctx`.
- Tool input schemas strip unknown keys; `newrelic` and `atlassian-jira` already have
  an unrelated `accountId` argument. The REST flat form treats every non-envelope
  top-level key as a tool argument.
- Spaces are user level (consent hash, approvals, delegation `runAs`, the
  owner-connected gate). Page JavaScript controls `args`.
- Cookie auth shares one Chromium profile per user; custom apps are already one app
  per account and live in `connections` as `custom:<id>`; `clevertap` writes its own
  credentials row from a tool handler.

## Design

### Data
`connections` gains `account` (immutable alias, unique per user and integration,
`"default"` for existing rows), `label` (editable display text), `remote_id` (provider
identity, nullable), `is_default`. Unique keys: `(user_id, integration, account)`, a
partial unique `(user_id, integration, remote_id) WHERE remote_id IS NOT NULL`, and a
partial unique "one default per user and integration" (mind the PostgreSQL BOOLEAN
rule in the predicate). Existing rows become `account = "default"`, `is_default = 1`.
Everything internal is keyed by the immutable `connections.id`, never the alias: the
refresh lock and in-process map, the Space pin, audit, curl sessions. The OAuth
connect-binding cookie is keyed by the OAuth state, not the integration, so two tabs
adding the same integration do not clobber each other.

### Identity
Optional plugin hook `identify(ctx)` right after the token exchange returns
`{ remoteId, label }`. First release: Slack (team + user), Google (email), GitHub
(login). Connecting an account whose `remote_id` already exists updates that row.
A reconnect that comes back with a different `remote_id` is refused. Without
`identify` the person names the account, and any reconnect of such an account pauses
the delegated Spaces pinned to it, because the tenant cannot be verified. Google's
authorize request gets `select_account` when a person already has an account, so "Add
account" does not silently re-grant the same one.

### Default and removal
The first account connected is the default. Only the portal changes it (set default,
rename label, disconnect are portal-only, like enabling delegation), so an agent or a
prompt-injected tool output cannot flip it. Removing the default when exactly one
account remains promotes it; with two or more left, the person must choose a new
default (calls that omit `account` answer `ACCOUNT_REQUIRED` until they do).

### Calling a tool
`account` is a sibling of `tool` and `args` in `execute_tools` (`{ tool, args,
account }`), and a query parameter or header on `/rest` (never a flat body key, which
would become a tool argument). It is a literal: never resolved from `{{step:}}` or
`{{vault:}}`. `runSingle` resolves it and calls
`createContext(userId, integration, { connectionId })`.
Rules, only when the person has two or more accounts for that integration:
- `account` given: use it; unknown alias answers `ACCOUNT_NOT_FOUND` with the aliases.
- `account` omitted, tool is a read: use the default.
- `account` omitted, tool is a write or delete: answer `ACCOUNT_REQUIRED` with the
  aliases and labels, so the agent asks which one.
A person with one account never sees any of this and `account` is ignored.
Discovery: `list_integrations` returns `accounts: [{ account, label, default,
connected }]`, and `get_tool_schema`, `search_tools` hits and the errors mention
`account` and the aliases, only when there are two or more. Every result and audit row
records the account used (new nullable `audit_log.account`) once a person has more than
one. Custom-app tools refuse `account`. `clevertap` is excluded (it already has its own
`project` argument).

### Spaces (kept simple)
- A Space page cannot pass `account`; the bridge refuses it.
- A viewer's own calls use the viewer's default account, reads and writes alike. When
  the viewer has two or more accounts for an integration the Space uses, the consent
  and the Ask first prompt show "Runs as <label>", and the viewer can change their
  default in the portal.
- A delegated Space pins one owner account per integration (connection id plus
  `remote_id`) when delegation is enabled, in the same compare-and-set as
  `tools_hash`. Viewers see the integration and the owner's chosen label, never the
  owner's real account name. If the pinned account is disconnected, replaced or comes
  back as a different `remote_id`, the Space pauses; the owner reconfirms in the
  portal. Changing the owner's default never changes a delegated Space.
- Existing delegated Spaces are backfilled with a pin to the owner's current account.
- `isConnected` and `ownerNotConnectedMessage` check the pinned or default row.

### Portal
- One account: nothing changes. Tiles, quick view and the Connect and Reconnect
  buttons are as today. App detail gets a quiet "Add account" action.
- Adding a second account ends with a small dialog: name it, and choose which one is
  the default (this is the explicit decision point). From then on the tile shows
  "Connected (2)" and app detail shows an Accounts list (label, provider account,
  Default chip, Set default, Edit label, Reconnect, Disconnect). Disconnect confirms
  the account by name.
- Admin counts use `COUNT(DISTINCT user_id)`; the users list shows accounts.

### Out of the first release
Alias rename, identify beyond Slack, Google and GitHub, grouping accounts across the
Google integrations, per-agent or per-API-key account limits (resolution is routed
through one function so this can be added), a Space account picker, cookie
integrations, the curl proxy (stays on the default account; a curl session pins the
connection row when minted), Atlassian site selection, `clevertap`.

## Staged plan (each step shippable alone and safe on a rolling deploy)

1. **RC, no behavior change.** Add the columns only. Replace both `ON CONFLICT`
   upserts with update-by-id then insert, and make refresh update by id (so a
   disconnect during a refresh cannot recreate the row). Reads choose the default row
   deterministically. Re-key locks and the binding cookie. `markConnected` resolves by
   connection id. The old unique key stays, so there is still at most one row and old
   workers are unaffected.
2. **Identity.** `identify` for Slack, Google and GitHub; store `remote_id` and label;
   show them in the portal; warn on a mismatched reconnect.
3. **RC, schema.** Swap the unique key (PostgreSQL drops the constraint; SQLite does a
   guarded, transactional table rebuild) and add the partial indexes. "Add account"
   stays off behind an instance setting until every worker runs step 1 code.
4. **Feature.** Add account in the portal with the default decision dialog, the
   `account` selector, discovery fields, audit, `ACCOUNT_REQUIRED`, and Spaces (viewer
   default, delegated pin, backfill, pause rules).
5. **Later.** The items listed under "Out of the first release".

## Risks to watch
- Old workers after step 3 if step 1 has not rolled out everywhere (hence the setting).
- Each Google integration holds its own accounts, so "work" in gmail and "work" in
  drive can point at different emails until grouping exists.
- Any plugin that writes its own credentials (`clevertap`) must never run against a
  multi-account row.
