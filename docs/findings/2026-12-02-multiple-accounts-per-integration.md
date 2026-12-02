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
  returns `{ remoteId, label }` after the token exchange. Slack is team plus user, so
  two people in one workspace are two accounts. A reconnect that returns a different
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

## Not in this release

Alias rename, grouping accounts across the seven Google integrations, per-agent account
limits, cookie integrations, Atlassian site choice, audit rows for the account routes.
