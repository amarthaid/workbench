# Space actions and viewer identity

Status: approved design, not yet implemented.

## Problem

A delegated Space runs every tool call with its **owner's** connections
(see `2026-11-26-space-delegated-access-design.md`). The call route checks only
the tool name, so a viewer can call any declared tool with any input: the
owner lends everything behind each tool. An owner who shares "my orders" from
a sheet lends the whole sheet, and every other sheet that account can read.

The owner needs to say, on the server and as data, what each viewer may do:
"read this sheet, and only the rows whose `owner_email` is the viewer's". That
is authorization logic, so it cannot live in the Space page (agent-written
code in a sandboxed iframe, bypassed by a direct POST).

## Summary

- A Space may declare **actions**: named, server-side wrappers around one tool
  call. The page calls `workbench.action(name, params)`. It can set only the
  parameters the action declares. Every other argument, and what comes back,
  is fixed by the definition.
- An action is JSON only. There is no code evaluation: literals, typed
  references to the viewer and to parameters, string templates with strictly
  typed slots, a small condition grammar, and result shaping.
- Actions work over **any registry tool**. The tool's `inputSchema` is the
  only contract. A plugin needs no annotation. Two optional hints exist
  (`textSink`, and the existing `delegable`).
- **A delegated Space must use actions.** A Space with actions refuses the raw
  call route for everyone. Ordinary Spaces without actions are unchanged.
- Each viewer has an **identity**: `id`, `email`, `domain`, `groups` and
  declared `attrs`. Groups and attributes come from the identity provider
  (Keycloak claims, at sign-in) and from admins (in the portal), each row
  labelled with its source.
- Enabling delegation shows the owner every action in full, runs a **canary**
  against query-scoped reads, and offers **preview as viewer**. Any change to
  the actions suspends delegation until the owner confirms again.

## Non-goals (v1)

- More than one step per action (the format carries `steps`, capped at one).
- "Act only if it is yours" (get, check, then update or delete). Identity
  fields in tool results are often display names, and check-then-act races.
- Free-text values inside query-language templates, and escaping encoders
  (`sql_string`, `jql_string`, ...). Quote-doubling is dialect-dependent.
- Text templates (a prefix stamped in front of a free-text message).
- Ordering, date comparison operators (`lt`, `gt`), aggregation.
- Google Workspace groups (needs the Directory API).
- Custom-app tools (`custom:*`) inside actions. Registry tools only.
- Per-dataset account choice. One pinned owner account per integration.

## Threat model

What an action Space lends is exactly its actions, with only their declared
parameters. The page, and a viewer with a portal session posting directly, are
both untrusted. The owner's agent is untrusted to widen what is lent: it
writes actions, but only the owner in the portal confirms them.

Held by construction:

- **No argument injection.** A viewer or parameter value fills a whole
  argument, or a template slot whose value has passed a strict character-set
  check. Templates are resolved in a single pass.
- **No raw output.** Only selected fields of filtered rows, or picked paths,
  reach the page. A result that cannot be shaped is an error.
- **Fail closed.** A missing viewer attribute, a stale identity, an upstream
  error, a truncated or oversized result, a header mismatch: all are errors,
  never an unfiltered or silently partial answer.
- **Deny by default.** A condition leaf with a missing or null operand is
  false, including under `ne`.

Stated, not held:

- **Row ownership is only as strong as edit rights on the data.** Anyone who
  can edit the sheet can re-assign a row. The enable dialog says so.
- **A query-scoped action is not provable.** The server cannot prove a SQL or
  JQL template restricts rows. The canary and the highlighted template in the
  dialog are the checks.
- **`fail_if` and `limit_arg` are author-declared.** A tool that reports an
  error inside a 200 body, or truncates without a limit argument, needs them.
  A forgotten one gives a partial answer, never an unfiltered one. `fail_if`
  fails closed: an operand it cannot read counts as a match.
- **Identity can be stale** up to `IDENTITY_MAX_AGE_HOURS` for
  provider-sourced groups and attributes.

## 1. Viewer identity

### Shape

Built on the server per call, never sent to the page:

```json
{
  "id": "u_123",
  "email": "dev@example.com",
  "domain": "example.com",
  "groups": ["idp:sales", "wb:pilot"],
  "attrs": { "department": "sales", "jira_account_id": "5b10ac8d82e05b22cc7d4ef5" }
}
```

- `email` is the user's verified sign-in email, trimmed, lowercased, NFC.
  `domain` is the part after `@`.
- `groups` are prefixed by source: `idp:` (from the provider) or `wb:` (set by
  an admin). The two never merge silently.
- `attrs` holds declared keys only. When both sources set a key, the admin
  value wins.
- The display name is not part of the identity and cannot be used in a rule.

### Declared attributes

Admins declare each attribute before it can be set or referenced:

| field | meaning |
|---|---|
| `key` | `[a-z][a-z0-9_]{0,39}`. Suggested names follow OIDC and SCIM: `department`, `division`, `organization`, `cost_center`, `employee_number`, and per-integration ids such as `jira_account_id`, `slack_user_id`, `github_login`. |
| `label` | shown in the admin UI |
| `type` | `string` or `string[]` |
| `allowed_values` | optional list; a value outside it is rejected on write and dropped on sync |
| `idp_claim` | optional dot path into the ID token (for example `department` or `resource_access.app.roles`); when set, the attribute is synced at sign-in |

Deleting a declared attribute is refused while any Space action references it.

### Storage

```sql
CREATE TABLE IF NOT EXISTS identity_attributes (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  type TEXT NOT NULL,              -- 'string' | 'string[]'
  allowed_values TEXT,             -- JSON array or NULL
  idp_claim TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL      -- BIGINT on PostgreSQL
);
CREATE TABLE IF NOT EXISTS user_groups (
  user_id TEXT NOT NULL,
  group_name TEXT NOT NULL,        -- without the source prefix
  source TEXT NOT NULL,            -- 'idp' | 'admin'
  PRIMARY KEY (user_id, group_name, source)
);
CREATE TABLE IF NOT EXISTS user_attributes (
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,             -- JSON: string or array of strings
  source TEXT NOT NULL,            -- 'idp' | 'admin'
  PRIMARY KEY (user_id, key, source)
);
ALTER TABLE users ADD COLUMN identity_synced_at INTEGER;  -- epoch ms, NULL: never
```

All three tables join the SQLite-to-PostgreSQL migration list (`migrate/plan.ts`).

### Provider sync

At each Keycloak sign-in, in one transaction: delete the user's `idp` rows,
insert groups from the claim named by `KEYCLOAK_GROUPS_CLAIM` (default
`groups`; a leading `/` is stripped; non-string entries are ignored), insert
each declared attribute that has an `idp_claim` and a present, well-typed
value, then set `identity_synced_at`. An absent claim means removed. Admin
rows are untouched. Google sign-in syncs nothing in v1.

### Freshness

When an action references `groups` or `attrs` and the viewer has
`identity_synced_at` set, a value older than `IDENTITY_MAX_AGE_HOURS`
(default 24, the session lifetime; 0 turns the check off) fails the call with
`REAUTH_REQUIRED`. Admin-set values are read on every call, so an admin
change or removal takes effect on the next call.

### Admin API and UI

Portal session and admin only (the existing admin gate), never an agent
credential. Every write is audited.

- `GET/PUT/DELETE /api/admin/identity/attributes[/:key]`
  (`ADMIN_IDENTITY_ATTR_SET`, `ADMIN_IDENTITY_ATTR_DELETE`).
- `GET /api/admin/users/:id/identity` returns groups and attributes with
  their source and `identity_synced_at`.
- `PUT /api/admin/users/:id/identity` replaces the user's admin-sourced
  groups and attributes (`ADMIN_IDENTITY_SET`).
- Admin > Users gets an Identity panel per user (provider values read-only,
  admin values editable) and Admin gets an attribute list.

## 2. Action format

Stored in `spaces.actions` (JSON object, name to definition), written by
`deploy_space` and `update_space`, validated at deploy.

```json
{
  "my_orders": {
    "description": "Orders that belong to you",
    "params": { "status": { "type": "enum", "values": ["open", "closed"], "optional": true } },
    "when": { "left": { "$viewer": "groups" }, "op": "contains", "right": "idp:sales" },
    "steps": [
      { "tool": "google_sheets_read", "args": { "spreadsheetId": "1AbC", "range": "Orders!A:F" } }
    ],
    "scope": "result",
    "result": {
      "rows": "values",
      "header": ["order_id", { "name": "owner_email", "type": "email" }, "status", "total", "region", "created"],
      "where": { "all": [
        { "left": { "$field": "owner_email" }, "op": "eq", "right": { "$viewer": "email" } },
        { "left": { "$field": "status" }, "op": "eq", "right": { "$param": "status" }, "optional": true }
      ] },
      "select": ["order_id", "status", "total"]
    }
  },
  "add_order": {
    "description": "Add an order in your name",
    "params": { "total": { "type": "number", "min": 0, "max": 1000000 } },
    "steps": [
      { "tool": "google_sheets_append", "args": {
        "spreadsheetId": "1AbC", "range": "Orders!A:F",
        "values": [[ { "$gen": "uuid" }, { "$viewer": "email" }, "open", { "$param": "total" }, { "$viewer": "attrs.region" }, { "$gen": "now" } ]]
      } }
    ]
  },
  "my_issues": {
    "description": "Your open issues",
    "steps": [
      { "tool": "jira_search_issues", "args": {
        "jql": { "$template": "project = OPS AND assignee = {{who}} AND statusCategory != Done",
                 "slots": { "who": { "from": { "$viewer": "attrs.jira_account_id" }, "quote": "double" } } },
        "maxResults": 50
      } }
    ],
    "scope": "query",
    "result": { "rows": "issues", "fields": { "key": "key", "summary": "summary", "status": "status" },
                "select": ["key", "summary", "status"], "limit_arg": "maxResults" }
  }
}
```

### Limits

At most 32 actions per Space, 16 params per action, 64 KiB for the whole
`actions` JSON. Action and param names match `[a-z][a-z0-9_]{0,39}`.
`description` is plain text, at most 200 characters.

### Params

The only inputs the page controls. Unknown, missing or ill-typed params fail
the call with `INVALID_PARAMS`.

| type | constraints | value after normalisation |
|---|---|---|
| `string` | `maxLength` required (at most 2000) | string; whole-value arguments only |
| `integer` | optional `min`, `max` | safe integer |
| `number` | optional `min`, `max` | finite number |
| `boolean` | | boolean |
| `enum` | `values` (1 to 50 strings) | one of the values |
| `uuid` | | lowercase canonical UUID |
| `date` | | `YYYY-MM-DD`, a real calendar date |
| `datetime` | | RFC 3339 with offset or `Z` |
| `id` | | `[A-Za-z0-9_-]{1,64}` |
| `email` | | trimmed, lowercased, NFC, `[a-z0-9._+-]+@[a-z0-9.-]+` |

`optional: true` allows the param to be absent. An absent optional param may
be used only in an `optional` condition leaf.

### Arguments

`steps` is an array of exactly one `{ tool, args }` in v1. Inside `args`,
every value is one of:

- a **literal** (pinned by the owner), nested to any depth;
- `{ "$viewer": "<path>" }`: `id`, `email`, `domain`, `groups`, or
  `attrs.<declared key>`;
- `{ "$param": "<name>" }`;
- `{ "$gen": "uuid" | "now" }` (`now` is UTC ISO 8601);
- `{ "$template": "...", "slots": { ... } }`, only where the result is a
  string.

A reference always fills a whole value. A literal object with a key that
starts with `$`, a literal string containing `{{vault:`, and a top-level
`account` argument are refused.

Viewer and param references may carry `"escape": "formula" | "slack"` (see
Text sinks).

### Templates

For string arguments that hold a query language. The template text is an
owner-pinned literal. `{{name}}` marks a slot; every marker needs a slot and
every slot a marker.

```json
{ "$template": "assignee = {{who}} AND created >= {{since}}",
  "slots": { "who":   { "from": { "$viewer": "attrs.jira_account_id" }, "quote": "double" },
             "since": { "from": { "$param": "since" }, "quote": "double" } } }
```

- `from` is a `$viewer` or `$param` reference. A `string` param and a
  `string[]` viewer value are refused at deploy.
- At call time the slot value is rendered to text (numbers as plain decimals,
  no exponent) and must match `^[A-Za-z0-9_.@+:-]{1,128}$`. Enum values, which
  the owner pins, may also contain spaces. Anything else fails: `ACTION_DENIED`
  for a viewer value, `INVALID_PARAMS` for a param. So a value never contains
  a quote, backslash, brace, percent sign, parenthesis or whitespace it did not
  get from the owner.
- `quote` is `single`, `double` or `none`. `none` is allowed only for
  `integer`, `number`, `boolean`, and enum values without a space. A `none`
  slot may not directly follow a `-` or another `{{marker}}`, nor be directly
  followed by another `{{marker}}` (`1 -{{n}}` with -1 would read `1 --1`).
  Wrapping in quotes is all the encoding there is, which is why it is
  dialect-independent.
- One pass: a rendered value is never scanned for markers again.

### Text sinks

A free-text value written into another system can carry that system's own
syntax. Two encoders exist in core:

- `formula`: a string starting with `=`, `+`, `-`, `@`, tab or carriage return
  gets a leading `'` (spreadsheets then store it as text).
- `slack`: `&`, `<`, `>` become `&amp;`, `&lt;`, `&gt;`.

They apply to every viewer- or param-derived **string** in a step's
arguments, either because the tool declares the optional hint
`textSink: "formula" | "slack"` (set on `google_sheets_append`,
`google_sheets_write`, and the Slack message tools) or because the reference
says `"escape"`. Numbers and booleans are passed as their own types when the
schema takes them and as plain decimals when it takes strings; they are never
escaped.

### Conditions

One grammar for `when`, `where` and `fail_if`:

```
cond    = { "all": [cond, ...] } | { "any": [cond, ...] } | { "not": cond } | leaf
leaf    = { "left": operand, "op": op, "right": operand, "optional"?: true }
        | { "left": operand, "op": "exists" }
operand = { "$viewer": path } | { "$param": name } | { "$field": name } | { "$result": path }
        | string | number | boolean | [string, ...]
op      = "eq" | "ne" | "in" | "contains" | "intersects" | "exists"
```

- `$field` is valid in `where` only; `$result` (a path into the step's raw
  result) in `fail_if` only; `when` uses `$viewer`, `$param` and literals.
- `eq`, `ne`: two scalars. `in`: scalar in list. `contains`: list has scalar.
  `intersects`: two lists share a value. `exists`: the operand is present and
  not null or empty.
- Types: an operand is `email` when it is `viewer.email`, an `email` param or
  an `email` field; both sides are then normalised as emails. A `number`
  field parses strictly (no separators); a `boolean` field accepts `TRUE` and
  `FALSE` in any case. A value that does not parse makes the leaf false.
  Everything else compares as exact strings.
- A missing or null operand makes the leaf **false**, also under `ne`.
- `optional: true`: when the leaf's `$param` is absent the leaf is removed.
  It is allowed only directly inside a top-level `all`, never under `any` or
  `not`, never on a leaf that references `$viewer`, and only for a param
  declared optional.
- A literal compared with `viewer.groups` must start with `idp:` or `wb:`.
- Depth at most 4, at most 32 leaves.

### Result shaping

Without `result`, the action returns `{ "ok": true }` and nothing else.

Rows:

| key | meaning |
|---|---|
| `rows` | dot path to the array (`""` for the root). Lookup uses own properties only. Not an array: `RESULT_SHAPE`. |
| `header` | matrix mode: each row is an array. The first row must equal the listed names exactly, in order, with no duplicates, or `RESULT_SHAPE`. Short rows are padded with empty cells. An entry is a name or `{ name, type }`. |
| `fields` | object mode: output name to dot path inside each row, or `{ path, type }`. A missing path is a missing value. |
| `where` | condition; rows that fail are dropped silently. |
| `select` | required. The only columns returned. |
| `limit_arg` | names a top-level argument that holds a literal positive integer. If the raw array length reaches it, the call fails with `RESULT_TRUNCATED`. In matrix (header) mode the header row counts, because the tool counted it. |
| `fail_if` | list of conditions over `$result`; any true one fails the call with `UPSTREAM_ERROR`. It fails closed: a missing, null or unparseable operand counts as a match (the call fails), except `exists`, which stays a definite true or false. |
| `max_rows` | at most 1000, default 500. More rows after filtering: `RESULT_TOO_LARGE`, never a cut. |

Exactly one of `header` and `fields`. Types are `string` (default), `number`,
`boolean`, `email`. Server ceilings: 5 MB of raw tool output and 10 000 rows
scanned; exceeding either is `RESULT_TOO_LARGE`. The response is
`{ "rows": [ { ... } ] }`.

A single object instead of rows: `"result": { "pick": { "ts": "ts" }, "fail_if": [...] }`
returns `{ "result": { "ts": ... } }`. `pick` maps an output name to a dot
path.

### Scope

Every action that returns data from a `read` tool states how it is tied to
the viewer:

- `"scope": "result"`: the top-level `where` is a leaf, or an `all` that
  directly contains a leaf, comparing a `$field` with a `$viewer` reference
  using `eq`, `in`, `contains` or `intersects`, not optional. The validator
  checks this.
- `"scope": "query"`: at least one argument is, or has a template slot from,
  a `$viewer` reference. The validator checks that the reference exists; the
  canary checks that it restricts. An action that also puts a `$param` in its
  arguments (whole value or slot) is flagged `param_in_query`: viewers control
  part of the request besides the viewer-bound part.
- `"scope": "all_viewers"`: every viewer who passes `when` gets the same
  answer. Highlighted in the owner's dialog.

`scope` is required whenever the result has `rows`, whatever the tool's
effect (an unlabelled tool counts as destructive); for `pick` it is required
for read tools. There is no default.

### Deploy-time validation

`validateActions(actions, registry, declaredAttributes)` returns either the
canonical stored form or a list of `{ path, message }` errors written for the
authoring agent. It checks everything above, and against the tool:

- the tool exists, is not internal, is not `delegable: false`;
- every top-level argument is a key of the tool's input schema;
- the arguments, with each reference replaced by a sample value of its type,
  parse against `inputSchema`. A reference of the wrong type fails here;
- **defaults are pinned**: every key the parse adds (a schema default) is
  written into the stored arguments as a literal, so a plugin upgrade cannot
  move a default silently;
- a write or destructive tool with free-text params and no `fail_if` is
  accepted, and flagged for the owner's dialog. Flags, in this order:
  `no_when`, `all_viewers`, `param_in_query`, `write_without_fail_if`,
  `free_text`;
- the 64 KiB limit is measured on the input and again on the canonical output
  after defaults are pinned.

The Space's `tools` list is derived: the sorted, unique tools of its actions.
A deploy that sends both `actions` and a `tools` list that differs is
refused.

The canonical form has a fixed key order. One hash,
`contractHash = sha256(canonical({ tools, actions }))`, replaces `toolsHash`
wherever the delegation pin and the consent hash use it, for Spaces with
actions. Spaces without actions keep `toolsHash`, so nothing stored changes
for them.

## 3. Call path

`POST /api/spaces/:name/action` with `{ action, params?, confirmed? }`.

1. Access (audience), as today.
2. Consent to the current contract hash, access mode and owner.
3. Viewer rate limit, taken before the action is looked up, so an unknown name
   costs a token like any call (429 `RATE_LIMITED`, with `action` but no
   integration or tool).
4. The action exists, else `ACTION_DENIED`. Its tool exists and is enabled.
5. Delegation (when the viewer is not the owner): `delegationFor`, the
   owner's connections, `delegable`. A delegated Space without actions is off
   with reason `actions_required`.
6. Viewer identity. Stale: `REAUTH_REQUIRED`.
7. `when`. False: `ACTION_DENIED`. The body is identical to that of an unknown
   action, `{ code, message, action }`, with no integration or tool, so the
   answer does not reveal group membership.
8. Params: `INVALID_PARAMS` with the param name.
9. Confirmation: the tool's approval mode decides, as on the call route.
   A `destructive` tool always asks, whatever the stored mode.
10. Resolve arguments. A missing viewer attribute, or a viewer value a slot
    rejects: `ACTION_DENIED`. A `string[]` attribute in a scalar position was
    already refused at deploy.
11. Owner rate limit when delegated.
12. Execute with `strictHttp`: the plugin context throws on any non-2xx
    upstream response, so an error can never read as an empty result. Runs
    as the pinned owner account when delegated, else as the viewer.
13. Shape the result. Errors here never include row contents.
14. Audit.

The raw route, `POST /api/spaces/:name/call`, answers `403 ACTIONS_ONLY` for
any Space that has actions, for every caller including the owner.

Errors:

| code | status | when |
|---|---|---|
| `ACTIONS_ONLY` | 403 | raw call on a Space with actions |
| `ACTION_DENIED` | 403 | unknown action, `when` false, missing or unusable viewer value |
| `INVALID_PARAMS` | 400 | params do not match the declaration |
| `REAUTH_REQUIRED` | 401 | provider identity older than the maximum age |
| `CONFIRMATION_REQUIRED` | 428 | as today |
| `UPSTREAM_ERROR` | 502 | non-2xx from the integration, or `fail_if` matched |
| `RESULT_SHAPE` | 502 | rows path, header or pick did not match |
| `RESULT_TRUNCATED` | 502 | row count reached `limit_arg` |
| `RESULT_TOO_LARGE` | 502 | over a byte or row ceiling |

The existing delegation and connection errors are unchanged.

### Audit

One `EXECUTE` row per call, as today (owner as `user_id`, viewer as actor,
`client_name = "space:<name>"`), plus a new nullable `space_action` column
holding the action name. With payload capture on, the recorded arguments are
the action's `params`, not the resolved arguments. Refusals from step 5 on
are audited for delegated calls, as on the call route.

### SDK and shell

- `workbench.action(name, params)` resolves to the route's body.
- `workbench.actions()` resolves to
  `[{ name, description, params, effect }]`, so a page can build its UI.
- The shell's confirm dialog names the action and its description, and the
  underlying tool beneath.
- `GET /api/spaces/:name` adds `actions` (the same list plus `tool`,
  `integration`, `scope` and approval mode) and `has_actions`.

## 4. Owner experience

### Enabling delegation

`PATCH /api/spaces/:name/sharing` with `delegate_access: true` (portal session
only, as today; the reviewed hash it sends is now the contract hash)
additionally requires:

- the Space has actions, else `ACTIONS_REQUIRED`;
- the **canary** passes.

Canary: for each action with `scope: "query"` on a `read` tool, the server
runs it as a synthetic viewer (`canary-<random>@canary.invalid`, a random
id, no groups, a random `id`-safe string for every referenced attribute) and
skips `when`. Params take a sample value of their type (`min` or 0, today's
date), except that it runs once for every combination of enum and boolean
values (declaration order, at most 16 runs per action), plus one run with every
optional param omitted. Any run that returns a row fails the enable with
`CANARY_FAILED` and the action names; that is never overridable.

An action the canary could not check (an error, `TIMEOUT`, an account to
choose, a single result instead of rows, or more than 16 combinations:
`TOO_MANY_VARIANTS`) is not a pass. Enabling is refused with 409
`CANARY_UNCHECKED` and `actions: [{ action, reason }]`, nothing written, unless
the PATCH carries `canary_ack`, a list naming every unchecked action (extra
names are ignored, a non-list is a 400). With a complete acknowledgement the
enable goes ahead, the answer's `canary.unchecked` still lists them, and the
`SPACE_DELEGATION_ON` audit row's `tool` text gets ` canary_ack=<names>`. The
whole canary has a 60 second deadline; actions not reached are unchecked with
`TIMEOUT`.

`SPACES_DELEGATED_RAW_CALLS=true` restores the old behaviour for delegated
Spaces without actions (raw calls with the owner's access), for deployments
that need time to migrate. Default off.

### Review dialog

The sharing dialog's delegation confirmation lists every action: name,
description, tool, effect, params, `when` in words, scope (with
`all_viewers` highlighted), the full arguments with references and template
slots highlighted, the result columns, and flags (no `fail_if` on a write, no
`when` meaning "any viewer can call this"). It names the pinned owner account
per integration. It states that people who can edit the underlying data can
re-assign rows.

### Preview as viewer

`POST /api/spaces/:name/actions/preview` with `{ action, params, as }` (owner,
portal session, `read` tools only): runs the action with the owner's access
and the identity of user `as` (an email of an existing user), and returns the
shaped output, the row counts before and after filtering, and for
`scope: "result"` the compared values of the first rows (field value next to
viewer value) so a display name compared with an email is visible. Each entry
carries `matches`, the result of the filter's own typed comparison, so the
portal does not compare strings itself. `as` must be the owner or someone who
passes the same access check a viewer would; anyone else, and an unknown
email, get the same 404 `USER_NOT_FOUND`. The `viewer` in the answer holds
only what the action references: always `email`, `groups` only if the action
reads them, `attrs` only the referenced keys. Audited as
`SPACE_ACTION_PREVIEW`.

### Agent tools

`deploy_space` and `update_space` accept `actions`. Validation errors come
back as a list with JSON paths. `list_spaces` returns `has_actions`. The
build guide (`HOW_TO_BUILD`) documents the format, the scope rule and the
error codes.

## 5. Testing

- **Identity:** declare, set, clear; allowed values; admin wins over
  provider; source prefixes; sync replaces provider rows and keeps admin rows;
  absent claim removes; freshness check; delete refused while referenced;
  admin-only, session-only, audited.
- **Validator:** every rule above has an accepting and a rejecting case;
  error paths are exact; defaults pinned; derived tools; canonical form and
  hash stable under key order.
- **Resolver:** whole-value references keep their type; slot character set
  (quote, backslash, brace, percent, space, newline each rejected); enum with
  a space needs a quote; single pass; text-sink escaping by hint and by
  `escape`; numbers never escaped.
- **Conditions:** each operator; missing operand false, also under `ne` and
  `not`; email normalisation; optional leaf removal; group prefix rule.
- **Shaper:** matrix and object modes; header mismatch, duplicate, ragged
  rows; missing rows path; `limit_arg`; `fail_if`; ceilings; `pick`; nothing
  outside `select` is returned; errors carry no row contents.
- **Route:** every step's refusal and its audit row; owner token used when
  delegated and viewer token when not; `ACTIONS_ONLY` on the raw route;
  `when` false and unknown action are indistinguishable; destructive always
  asks; strict HTTP turns a 403 upstream into `UPSTREAM_ERROR`; a stale
  identity; consent re-asked when actions change; delegation suspended when
  actions change and resumed on re-confirm.
- **Enable:** needs actions; canary blocks a template that ignores its slot
  and passes one that uses it, for every enum and boolean value and with
  optional params omitted; unchecked actions need an acknowledgement; legacy
  flag.
- **Both databases** for schema and store tests, as the suite already does.
- **Portal:** consent and confirm dialogs with actions; review dialog states;
  identity panel.

## Order of work

1. Identity: schema, store, sync, admin API.
2. Action engine: types, validator, resolver, conditions, shaper (pure
   modules, test-first).
3. Store, deploy tools, contract hash, strict HTTP, the action route, audit
   column, canary and preview.
4. SDK and shell, consent and confirm dialogs.
5. Owner review dialog, admin identity UI.
6. Docs, findings, release notes, PR.
