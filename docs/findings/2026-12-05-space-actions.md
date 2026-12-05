# Space actions and viewer identity: lending exactly what the owner meant

**Date:** 2026-12-05

## Problem

A delegated Space ran every tool call with the owner's connections, and the
call route checked only the tool's name. A viewer holds a portal session and can
post any input to any declared tool, so "share my orders from a sheet" lent the
whole sheet and every other sheet the owner's account could read. The owner
needed to say, on the server and as data, what each viewer may do ("read this
sheet, and only the rows whose owner is the viewer"). That is authorization, so
it cannot live in the Space page: agent-written code in a sandboxed frame is
bypassed by a direct POST.

A Space may now declare **actions**: named, server-side wrappers around one
tool call, in JSON only. A delegated Space must use them, and a Space with
actions refuses the raw call route for everyone. User-facing behaviour is in
[Spaces: Space actions](../integrations/spaces.md#space-actions).
These are the decisions that were not obvious, and why each went the way it did.

## The tool's input schema is the only contract

The first idea was an annotation on each plugin tool saying which argument
carries the user. That means touching every plugin, and a plugin that forgets
the annotation silently lends everything. Instead an action pins literal
arguments and references to the viewer and to declared params, and the
validator parses the result against the tool's own zod input schema (each
reference swapped for a sample of its type). Any registry tool works with no
change. Only two optional hints exist: `textSink` (below) and the existing
`delegable`. The same parse pins schema defaults into the stored arguments as
literals, so a plugin upgrade that changes a page-size default cannot move what
an action sends.

## Tools returned upstream errors as empty results

Reading the built-in handlers for this showed that `ctx.http` returns the raw
`Response` and handlers never check `ok`: a 403 from Sheets became
`values: []`, and a 500 from a search became `issues: []`. For a person that is
a confusing empty page. For an action it would be a silent "you have no
orders", or worse, an unfiltered answer after a filter step that never ran.
Action calls run with **strict HTTP**: the plugin context throws on any non-2xx
response, so an error is `UPSTREAM_ERROR` and nothing else. Tools that report
failure inside a 200 body need an author-declared `fail_if`; a forgotten one
gives a partial answer, never an unfiltered one.

## Ownership compares email or a declared id, never a display name

"Act only if the row is yours" (get, check, then update or delete) was in the
first draft and was cut. Identity fields in tool results are often display
names: Jira's slim issue row carries `assignee` as the person's display name,
not an account id. A rule comparing it with anything about the viewer would be
wrong in both directions (two people with one name, one person renamed). So
ownership compares only against the verified sign-in email (typed `email`,
normalised on both sides) or an id attribute an admin declared
(`jira_account_id`, `slack_user_id`, `github_login`), and the display name is
not part of the identity at all. Check-then-act also races: the row can change
between the check and the write. A write action needs the tool to take the
viewer's value itself (a row appended with the viewer's email in it).

## Template slots take a strict character set, not an encoder

Putting a viewer or param value into a JQL or SQL string needs an encoder, and
quote doubling is dialect-dependent: SQL doubles `'`, JQL escapes with a
backslash, and a third system does neither. A wrong encoder is an injection that
no test notices until it matters. So a slot value must match
`^[A-Za-z0-9_.@+:-]{1,128}$` (enum values, which the owner pins, may also hold
spaces) and the only encoding is wrapping it in quotes. A value with a quote,
backslash, brace, percent sign, parenthesis or whitespace cannot get through,
whichever dialect reads it. Free text (a `string` param) cannot fill a slot at
all. Templates resolve in one pass, so a rendered value is never scanned for
markers again. The cost is that a value with a legitimate space or apostrophe is
refused: a viewer value becomes `ACTION_DENIED` and a param `INVALID_PARAMS`.

## A query-scoped action cannot be proven, so enabling runs a canary

Result-scoped actions are checkable: the validator sees a `where` leaf comparing
a row field with a viewer value. A query-scoped action (the viewer's id goes into
the JQL) is different: the server cannot prove that the template restricts rows.
It can prove it did not, empirically. Enabling delegation runs each
`scope: "query"` read action once as a viewer who does not exist (a random
`@canary.invalid` email, random attribute values) with `when` skipped. Any row
that comes back means the query ignores the viewer, and the enable fails with
`CANARY_FAILED` and the action's name. An action that errors is "could not be
checked" and does not block, because a broken upstream must not make delegation
impossible to turn on. The canary and the highlighted template in the review
dialog are the checks; the docs say plainly that this is not a proof.

## Text sinks: formulas and Slack markup

A spreadsheet append uses `USER_ENTERED`, so a viewer's free text starting with
`=`, `+`, `-` or `@` becomes a formula (data exfiltration through `IMPORTXML`,
or just a broken cell). Slack mrkdwn turns `<url|text>` into a link and
`<!channel>` into a ping. Escaping belongs where the text lands, so the tools
that write text declare `textSink: "formula" | "slack"` and the resolver applies
the encoder to every viewer or param string in the arguments; a reference can
also ask for it with `escape`. Numbers and booleans are never escaped, and are
sent as their own type when the schema takes it and as plain decimals when it
takes strings.

## One hash for tools and actions

A Space's contract used to be its tool list, hashed (`toolsHash`), and that hash
is what the owner confirmed when turning delegation on and what each viewer
approved. With actions, the tool list says nothing about what is lent: the same
tools with a wider `where` is a different Space. So there is one contract hash,
the sha256 of the canonical `{ tools, actions }` (keys sorted, so key order is
irrelevant), used wherever the tools hash was: the delegation pin, the consent
hash, the review dialog's reviewed hash. Changing any action pauses delegation
and re-asks every viewer. Spaces without actions keep `toolsHash` unchanged, so
no stored value changes for them. The `tools` list of a Space with actions is
derived from its actions (a different supplied list is `TOOLS_DERIVED`), so the
two cannot drift.

## Deny by default, and say the same thing twice

A condition leaf with a missing or null operand is false, also under `ne` and
`not`: with three-valued logic where "unknown" never becomes true, an absent
attribute can never turn into a match (`ne` on a missing value would otherwise
admit everyone). `when` false and an unknown action answer the same
`ACTION_DENIED`, and `when` is evaluated before the params, so a call to a
group-restricted action reveals neither that the action exists nor which group
guards it. Optional condition leaves exist only for optional params and only
directly under a top-level `all`, because an optional leaf under `any` or `not`
would turn "param absent" into a wider filter.

## Identity: two sources that never merge silently

Groups and attributes come from the provider (Keycloak ID token claims, written
at each sign-in) and from admins. Storage keeps a `source` on every row, groups
are prefixed `idp:` and `wb:` in the identity so a rule says which it means, and
for an attribute set by both the admin value wins (an admin correcting a wrong
claim is the common case). Provider rows are replaced wholesale at sign-in, so
an absent claim means removed. Freshness is the cost of sourcing from a token:
values can be as old as the last sign-in, so an action that reads `groups` or an
attribute fails with `REAUTH_REQUIRED` past `IDENTITY_MAX_AGE_HOURS` (24, the
session lifetime). Admin values are read on every call and are never stale.
A viewer who was never provider-synced is not stale, since only admin values
exist for them. Google sign-in syncs nothing in this version; Google Workspace
groups need the Directory API.

## Left out on purpose

More than one step per action (the format carries `steps`, capped at one);
"act only if yours"; free text inside query templates; text templates (a prefix
stamped in front of a free-text message); ordering, date comparison operators
and aggregation; custom-app tools inside actions; a per-dataset account choice
(one pinned owner account per integration). Each is a feature that would let an
author write something the validator cannot reason about.
