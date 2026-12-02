# Multiple accounts per integration

A person can connect more than one account of an integration (two Slack accounts,
two Gmail addresses). It ships dark: `MULTI_ACCOUNT_ENABLED` defaults to false, and
with it off, or with one account, nothing looks or behaves differently.

## Why it is a flag and not just a migration

`connections` had `UNIQUE(user_id, integration)` and both upserts relied on
`ON CONFLICT(user_id, integration)`. Dropping that key breaks every worker still
running the previous release: its upsert fails on PostgreSQL (the conflict target no
longer matches a constraint) and its `getToken` returns an arbitrary row once two
exist. So the columns (`account`, `label`, `label_custom`, `remote_id`, `is_default`,
`audit_log.account`, the connect intent columns, `spaces.delegate_accounts`) are
always added, which is safe, and the key swap runs only when the flag is on. Turn it
on once every worker runs a release that has the new code. SQLite cannot drop a
constraint, so the swap is a guarded, transactional table rebuild; PostgreSQL takes an
advisory lock, adds the new key, then drops the old one by looking it up.

## Rules that came out of the design review

- Everything internal is keyed by `connections.id`, never the alias: the refresh lock
  and in-process map, the Space pin, the curl session. The alias is immutable, the label
  is editable. The OAuth connect-binding cookie is keyed by a hash of the state, so two
  tabs adding the same integration do not overwrite each other's binding.
- Refresh writes with an UPDATE by id. An upsert let a disconnect during a refresh
  recreate the removed account.
- Identity: a plugin `identify` hook (Slack, the seven Google integrations, GitHub)
  returns `{ remoteId, label }` after the token exchange, and only runs with the flag on
  (off: no extra provider call, nothing recorded). The identity is something that
  cannot be reassigned: Slack is team plus user (two people in one workspace are two
  accounts), GitHub is the numeric account id, Google is the OIDC `sub`; the login or
  email is only the label. No subject, no identity. A reconnect that returns a different
  `remoteId` is refused; one that cannot be verified succeeds and pauses the delegated
  Spaces pinned to it. Google gets `select_account` when the person already has one.
- `account` is a literal sibling of `tool` and `args` (a query parameter or header on
  REST, never a flat body key, which would become a tool argument) and is never
  template-resolved. It only matters with two or more accounts: a read with no `account`
  uses the default, a write or delete answers `ACCOUNT_REQUIRED` with the aliases.
  Cookie integrations, the curl proxy (which pins the row at mint), custom apps (which
  refuse `account`) and `clevertap` (`multiAccount: false`) stay on the default.
- Setting the default, renaming and disconnecting are portal-session only. Removing the
  default with two or more accounts left leaves none, so calls ask instead of guessing.
- Spaces: a page cannot pass `account`. A viewer's calls use their default account. A
  delegated Space pins the owner's connection id plus `remote_id` in the same
  compare-and-set as the tools hash; a pin that is gone or whose `remote_id` changed
  pauses the Space, and changing the owner's default never changes a pin. Viewers are
  shown a label only when the owner typed it (`label_custom`), never an identity-derived
  one such as an email.

## Hardening from the independent review

- **A pause is durable.** Pausing a delegated Space (a reconnect that came back as
  another account or could not be verified, or an API key replaced in place) sets
  `spaces.delegate_accounts_state = 'paused'`. The startup backfill only touches Spaces
  whose state is null (never pinned), so a restart cannot quietly re-pin a paused
  Space; only the owner's confirm in the portal re-pins it and sets the state to
  `pinned`. A pin created without an identity pauses once the row later gains one.
- **Several accounts are portal-only to change.** With the flag on and two or more
  accounts for an integration, deleting the connection, the API-key connect route and
  the cookie capture and import routes answer 403 `PORTAL_SESSION_REQUIRED` to an API
  key or OAuth bearer. With one account, or the flag off, every credential that worked
  before still does, so an agent can never move the default or remove an account.
- **A label the person typed is never overwritten** by the provider's (adding an
  account whose identity already exists refreshes the credential only), so an email
  cannot reach viewers of a delegated Space through a re-add.
- **Rolling deploy.** For this release a flow sets both the state-keyed and the old
  per-integration binding cookie, and a token refresh takes both the old
  `(user, integration)` lock key and the new connection key, so old and new workers
  still contend for one grant. Drop both once no old worker can run.
- **The swap runs once.** The SQLite rebuild only treats a real, non-partial UNIQUE
  constraint on exactly `(user_id, integration)` as the old key; the partial indexes it
  adds are not mistaken for it, so later boots rebuild nothing and a column added
  afterwards does not abort startup.

## Turning it on is one-way

After the key swap, rolling the code back breaks old workers (their upsert names a
constraint that no longer exists). Turning the flag off again with the new code is
tolerated but not a supported way back: reads use the default row, or the oldest when
none is the default; a connect or reconnect updates that row and adds none; a
disconnect removes only that row; `account`, pins and `runsAs` are ignored. Extra
accounts stay in the table, and delegated Space pins are not consulted while it is off.

## Not in this release

Alias rename, grouping accounts across the seven Google integrations, per-agent account
limits, cookie integrations, Atlassian site choice, audit rows for the account routes.
