---
title: Spaces
description: Built-in live apps. Deploy a web page at /s/<name> that calls integrations as whoever opens it, shared privately, org-wide or with a list of people.
---

A Space is a web page an agent builds that stays live. Where a [jot](jots.md) is a snapshot of data baked in at deploy time, a Space fetches and acts when someone opens it, through that person's own connections. Share a "my open PRs" timeline with a teammate and they see *their* PRs.

Like `jots`, it is an internal plugin: server source rather than `PLUGINS_DIR`, `auth: { type: "none" }`, always connected. The name `spaces` is reserved at load time.

## At a glance

| | |
|---|---|
| Plugin id | `spaces` |
| Auth | None (internal, always connected) |
| Tools | 5 |
| Opened at | `${PORTAL_URL}/s/<name>` (the portal shell) |
| Files served at | `${SERVER_PUBLIC_URL}/s/<name>/app/<sig>/` |
| SDK | `${SERVER_PUBLIC_URL}/s/_sdk/workbench.js` |

## Tools

| Tool | Effect | Purpose |
|---|---|---|
| `deploy_space` | write | Create or replace a Space. Saves its metadata (and its [actions](#space-actions)), returns an upload URL and a single-use token |
| `update_space` | write | Change title, description, tools, visibility or the share list at once (`add_users` / `remove_users` edit it, `users` replaces it); with `files: true` or `delete`, also mint a patch upload. `delegate_access: false` turns [delegated access](#delegated-access) off |
| `list_spaces` | read | List your Spaces, with `has_actions`, `delegate_access`, `delegation_active` and `delegation_suspended`. Admins can pass `all: true` to list every Space with its owner |
| `list_space_files` | read | List the files of a Space you own |
| `delete_space` | destructive | Delete a Space, its shares, approvals, stored values and files. Owner or admin |

`deploy_space` takes `{ name, title, description?, tools, visibility, users?, actions? }`:

- `name` follows the [jot rules](jots.md#names-ownership-and-access) (lowercase letters, digits and hyphens, at most 64) and may not be `_sdk` or `upload`. Names are global and creator-locked: another user's name returns `SPACE_NAME_TAKEN`.
- `tools` is the list of fully-qualified registry tool names the page may call, such as `github_list_prs`. A tool from an internal plugin (`browser`, `jots`, `files`, `vault`, `spaces`), a custom-app tool or an unknown name returns `TOOL_NOT_ALLOWED`. The check is on the tool's integration, not on its name.
- `actions` (optional) declares [Space actions](#space-actions). With it, `tools` is derived from the actions and can be omitted; a `tools` list that differs is refused with `TOOLS_DERIVED`. Redeploying without `actions` removes a Space's actions. `update_space` takes `actions` too, and `actions: null` removes them (then it needs `tools`). A list of problems comes back as `INVALID_ACTIONS` with `errors: [{ path, message }]`, the paths being JSON paths into your definition.
- `visibility` is `private` (only you), `org` (any signed-in user of this deployment) or `users` (the emails in `users`, required in that case, compared case-insensitively).
- The share list: `users` on `deploy_space` or `update_space` **replaces** it, so anyone left out loses access, and redeploying without `users` clears it. To grant or revoke one person, use `update_space` with `add_users` / `remove_users`, which leave everyone else on the list; they cannot be combined with `users` (`CONFLICTING_USERS`). Removing the last person from a `users` Space is refused (`USERS_REQUIRED`). `list_spaces` returns the current list as `users`.

The metadata is saved at once. A new Space is not visible to anyone until its first upload lands.

## Upload

Uploads work exactly like [jot uploads](jots.md#deploy-upload-serve), with the same token lifetime (`JOTS_UPLOAD_TTL_SECONDS`) and error codes, but their own size limits: `SPACES_MAX_BYTES` (50 MiB by default) and `SPACES_MAX_FILES` (1000). Like the jot limits, the byte cap applies to the whole decompressed bundle and so to any one file in it, and a patch's merged tree is measured again. Over either cap the upload is 413 `TOO_LARGE` or `TOO_MANY_FILES` and the live Space is untouched. `deploy_space` and `update_space` return the cap in force as `maxBytes`.

```bash
tar czf - -C <dir> . | curl --data-binary @- \
  -H 'Content-Type: application/gzip' <uploadUrl>
```

The archive root must contain `index.html` (`NO_INDEX` otherwise). `update_space` with `files: true` mints a **patch** token: the archive is overlaid onto the live files after the `delete` paths are removed, and the merged tree is measured again. Tokens are rows in `pending_auth` under the `__space_upload__` sentinel, single use, and survive a restart.

Files live under `SPACES_DIR` (default: `spaces/` under `DATA_DIR`).

> [!WARNING] Several replicas need a shared `SPACES_DIR`
> Space metadata is in the database, but the files are on disk, and a Space is only served once its `index.html` exists there. With PostgreSQL and more than one replica, mount `SPACES_DIR` on a volume every replica shares (the same as `JOTS_DIR`). Otherwise a Space uploaded through one replica answers 404 on the others.

The call rate limit (60 calls a minute per viewer per Space, shared with the KV routes) is counted in each process, so under `CLUSTER_ENABLED` or several replicas the effective limit is that number per process.

## Who can open a Space

The owner always can. With `org`, any signed-in user can. With `users`, a viewer whose email is on the list can. Admins can list and delete every Space but cannot open one that was not shared with them: opening a Space runs its code as the viewer, which is not an admin power. Every portal endpoint answers 404 when the viewer cannot open the Space, so names cannot be probed.

## Asking for access

A Space shared with specific people answers 404 to everyone else, so a
person who follows its link sees only the Space name, with no mention of whether
it exists. They can press **Ask the owner for access**. The portal answers the same way whether or not the Space
exists, is private or open to everyone, so the button cannot be used to find
Spaces. If the Space is shared with specific people and has files, the owner
gets a request (a short message from the requester, plain text) under **Requests**
in the gallery and in the Sharing dialog. **Approve** adds the requester's email
to the share list, exactly like adding them by hand; **Reject** keeps it as it
was. If the Space runs with the owner's access ([delegated access](#delegated-access)),
the Approve row says so, because approving lends those connections. Only the
owner decides; admins have no path. A requester can send at most three requests
per Space a day, twenty a day in total, and have five open at a time.

## Running a Space

A viewer opens `/s/<name>` in the portal. The portal shell:

1. Shows a consent screen listing every declared tool, grouped by integration and tagged Reads, Writes or Deletes or changes, with an **Always allow | Ask first** control on every tool that is not a read (a read-only badge for a delegated viewer). Approve stays disabled until the viewer has connected every integration the Space uses; an unconnected one shows a Connect button that opens that integration's page in a new tab, and the screen re-checks when the viewer returns. Approval is recorded for the current tool list; when the author changes the list, every viewer is asked again. A **static** Space, one that declares no tools and no actions, has nothing to approve: the viewer is never shown the consent screen, the per-viewer store and `workbench.me()` work at once, and `GET /api/spaces/:name` returns `static: true` with `consented: true`. `POST /api/spaces/:name/consent` on it succeeds without writing anything. Adding a tool or an action brings the approval step back: the viewer's next detail shows `consented: false` and calls answer `CONSENT_REQUIRED` until they approve; their stored values are kept.
2. Loads the author's files in an iframe with `sandbox="allow-scripts allow-forms"`.
3. Answers the page's SDK requests over a `MessageChannel`, and asks the viewer to confirm every call whose tool is set to **Ask first** (see [Tool approvals](#tool-approvals)). The author cannot turn that confirmation off.

The page never holds a credential. Calls run on the server as the viewer, with the viewer's connections (or the owner's, with [delegated access](#delegated-access)), and are audited with `client_name = "space:<name>"`, so the Activity page shows which Space made each call.

### Tool effects

Each tool declares `effect: "read" | "write" | "destructive"`. An unlabelled tool counts as `destructive`. `search_tools` and `get_tool_schema` show the label, so an author can see which calls will prompt the viewer by default; viewers can change that per tool (see [Tool approvals](#tool-approvals)).

## Tool approvals

Each non-read tool in a Space has an approval mode: `auto` (shown as **Always allow**) or `ask` (**Ask first**). Read tools have none and never ask. With no saved choice a `write` tool is `auto` and a `destructive` or unlabelled tool is `ask`. A tool the server cannot find, or an internal one, is always `ask` and cannot be changed.

- **Who sets it.** In an ordinary Space each viewer sets their own modes, including the owner. In a Space with stored access mode `owner` (see [Delegated access](#delegated-access)), the owner's modes are the policy for every viewer and viewers cannot set their own. This follows the stored mode, so it also holds while delegation is paused or blocked: calls are refused with `DELEGATION_OFF`, but a viewer still cannot change a mode. Only turning delegation off (stored mode back to `viewer`) gives viewers their own modes again.
- **Portal only.** The route needs a portal session. MCP tokens and API keys get 401, `deploy_space` and `update_space` take no approval parameter and never write, reset or delete modes, and the bridge has no approval message: a Space page can only send `call`.
- **Storage.** A row exists only when the choice differs from the tool's default, per Space, person and tool name. Setting a tool back to its default deletes the row. Rows survive a tool leaving the list and coming back, and are deleted with the Space.
- **Enforcement.** On every call the server computes the effective mode. A tool in `ask` mode needs `confirmed: true` in the call body, which only the shell sets after the person confirms. Without it the answer is 428 `CONFIRMATION_REQUIRED`, for writes as well as destructive tools, and a delegated refusal is audited as before. A destructive tool set to Always allow runs without `confirmed`. Calls that run without asking are still rate limited (60 per minute per viewer and Space) and audited.
- **Page swaps.** A redeploy that changes only the page files does not change the tool list, so most people are not asked again. Someone is **elevated** when a tool whose default is Ask first (a destructive or unclassified tool) is set to Always allow for them, by choice or through Allow all (in a delegated Space, by the owner's settings). An elevated person approves again whenever the Space itself changes: their consent records the Space's `updated_at`, which moves on a page upload and on a tool list change but not on a metadata edit, and a different value is a re-consent with `reconsent_reason: "page"`. A person who only allows write tools is not asked again, and neither is anyone who changes their own modes in View tools while approved.

### Re-approval when the owner loosens (delegated Spaces)

A delegated viewer's consent records which tools ran without asking on the screen they approved (the auto set, delegable non-read tools in `auto` mode). The detail's `consent_hash` for that viewer also covers the auto set, so a setting that changes between loading the screen and clicking Approve is 409 `CONSENT_CHANGED`. After approval:

- The owner **tightens** a tool: the current auto set is a subset of the approved one, so the change takes effect with no new approval.
- The owner **loosens** a tool, or a plugin update reclassifies a tool so that it now runs without asking: the current set has a tool the viewer never saw as silent, so the next call is 403 `CONSENT_REQUIRED` and the portal shows the consent screen again with `reconsent_reason: "approvals"`. A change to the tool list, mode or owner gives `reconsent_reason: "tools"`.
- Consents given before this existed are treated as having approved the Space's `write` tools that can be delegated, and are filled in with those names at startup after plugins load.
- The viewer cannot widen their approved set while delegation is paused, because the check is against the saved set, not the current screen.

For an ordinary Space and for the owner this check is skipped: their modes are their own, and `consent_hash` is the plain one.

## Delegated access

By default a Space runs every call with the viewer's own connections. An owner can instead switch a shared Space to **Delegate my access**: every viewer's calls then run with the owner's connections. Use it for a Space that shows data the viewers cannot reach themselves, such as a team dashboard over the owner's project tracker.

### What it lends

With [actions](#space-actions): exactly the actions, with only their declared parameters. A Space that has actions refuses the raw call route for everyone (`ACTIONS_ONLY`), and a delegated Space must have them: see [Migrating an existing delegated Space](#migrating-an-existing-delegated-space).

Without actions (only possible while `SPACES_DELEGATED_RAW_CALLS` is on): everything the Space declares, with any input. A viewer holds a portal session and can call `POST /api/spaces/:name/call` directly, so the page's own code and its confirmation dialog do not limit what they send: arguments are free, and `confirmed` is a body field. The owner is shown every declared tool, reads included, before turning it on.

What it does not lend:

- **Vault secrets.** Vault references are refused for every Space call, delegated or not. If a result happens to contain a value the owner recently used from their vault, the viewer sees `[redacted]` in its place, never the value or the secret's name.
- **Tools marked `delegable: false`.** A tool that changes its own connection state (for example one that rewrites its stored credential) never runs with someone else's access: 403 `TOOL_NOT_DELEGABLE`. The owner's tool list marks them **Owner only**.
- **Cookie auto-reconnect.** It would type the owner's stored login into the owner's browser on a viewer's behalf, so it is skipped. A delegated call on a dead cookie session answers "the owner needs to reconnect" instead.

### Who can turn it on

1. An admin allows the user: **Admin > Users > Permissions > Delegate access in Spaces > Allow** (see [Per-user permissions](../deploy/admin.md#per-user-permissions)). Without it the switch is hidden.
2. The owner turns it on in the portal only: open the Space, **Menu > Sharing**, **Delegate my access**. The dialog lists every declared tool and asks a second time (**Delegate your access?**). Widening the audience while it is on (specific people to everyone signed in) asks again the same way.
3. The Space must be shared (`org` or `users`). Setting it to **Only me**, by any path, turns delegation off.

An agent cannot turn it on: `deploy_space` and `update_space` refuse `delegate_access: true` with `DELEGATION_PORTAL_ONLY`, so a prompt-injected owner agent cannot lend the owner's access. Nor can it lend it to more people: while delegation is on, widening who can open the Space (specific people to everyone signed in, or adding anyone to the share list through `add_users`, a `users` replace or a redeploy) is refused with the same code. Narrowing (removing people, everyone signed in to specific people, only me) is allowed, and so is `delegate_access: false`, also in the same call as a widening.

### Pinned to the reviewed tool list

Turning it on records the hash of the tool list the owner saw (the portal sends it back as `tools_hash`; a stale one is 409 `TOOLS_CHANGED`). For a Space with actions that hash covers the tools and the actions together (the [contract hash](#derived-tools-and-the-contract-hash)), so changing any action pauses delegation. When the tool list changes afterwards, delegation **pauses**: viewers get `DELEGATION_OFF` with reason `tools_changed`, and the owner sees **The tool list changed. Review and confirm to resume.** in the Sharing dialog. A redeploy that restores the confirmed list resumes it. `deploy_space` and `update_space` answer `delegation_suspended: true` when their change paused it.

### Consent

A viewer's approval covers the tool list, the access mode and the owner. Turning delegation on or off asks every viewer to approve again, and the consent screen says **These tools run with <owner>'s access, not yours.** It lists the tools and what they do, but no connection state: the viewer's own connections are never checked or used. The owner is never re-asked for a mode change (their own calls always run as themselves), only for a tool list change.

While delegation is in effect, the owner must have connected every integration the Space uses. Until they have, a viewer cannot enter the Space at all, approved or not: they see a full-page **Waiting for the owner** card with "<owner> needs to reconnect <apps> before this Space can be used." and a **Try again** button. This tells viewers which integrations the owner lacks (they need it to know why they are held), never the owner's permission or account state. The owner opening their own delegated Space is not held by this: they get the ordinary connect-before-approve screen for their own connections.

### While it runs

- The viewer's top bar reads **Using <owner>'s delegated access**, and a call to a tool set to Ask first asks **Run <tool> as <owner>?**.
- Every call is one audit row owned by both people, and so is every refusal (delegation off, owner not connected, not delegable, confirmation needed, bad arguments), except rate limiting: `user_id` is whose access ran (the owner) and the actor is who triggered it (the viewer). Both see it in their own Activity page, tagged **Delegated**: "qa@example.com used your access via Sprint Board" for the owner, "You used dev@example.com's access via Sprint Board" for the viewer. Admin counts are not doubled.
- Failures never fall back to the viewer's own access. When the owner's permission is removed, the owner is disabled or gone, or the Space is private, calls answer 403 `DELEGATION_OFF` (reason `turned_off`) and the viewer sees **Shared access is off**. When the owner is missing a connection for any integration the Space uses, every call answers 409 `OWNER_NOT_CONNECTED` (reason `owner_not_connected`) before anything runs, and the viewer sees **Waiting for the owner**. When the owner's connection turns out to be dead only during the call (an expired grant), it answers 409 `NOT_CONNECTED` with `delegated: true` and "<owner> needs to reconnect <app>.", with no connect action for the viewer.
- Besides each viewer's 60 calls per minute, all viewers together share 300 calls per minute per Space against the owner's connections, so many viewers cannot exhaust the owner's upstream quota. Like the viewer limit, it is counted in each process.
- The owner opening their own Space always runs as themselves.

## Space actions

An action is a named, server-side wrapper around one tool call. The page calls `workbench.action(name, params)` and sets only the parameters the action declares. Every other argument, and what comes back, is fixed by the definition. Actions are the way to [delegate access](#delegated-access) safely, and they also suit any Space that writes data or shows only the viewer's own rows. For a walkthrough, see [Building a Space](../guides/spaces.md#actions-what-a-shared-space-may-do).

An action is JSON only. There is no code evaluation: literals, typed references to the viewer and to parameters, string templates with strictly typed slots, a small condition grammar, and result shaping. Actions work over any registry tool; the tool's input schema is the only contract, and a plugin needs no annotation.

Each viewer has an [identity](../deploy/admin.md#identity-groups-and-attributes) the server builds per call and never sends to the page: `id`, `email`, `domain`, `groups` and the declared `attrs`.

### The format

`actions` is an object of action name to definition, stored with the Space:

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
  }
}
```

An action has these keys, and no others:

| Key | Meaning |
|---|---|
| `description` | Plain text, at most 200 characters, no control characters |
| `params` | The inputs the page controls (below) |
| `when` | A [condition](#conditions) over the viewer. False means `ACTION_DENIED` |
| `steps` | Exactly one `{ tool, args }` in this version |
| `scope` | How a read action that returns data is tied to the viewer (below). Required on such actions |
| `result` | How the output is shaped. Omitted: the action returns `{ "ok": true }` and nothing else |

### Limits

| Limit | Value |
|---|---|
| Actions per Space | 32 |
| Params per action | 16 |
| The whole `actions` JSON | 64 KiB |
| Action and param names | `[a-z][a-z0-9_]{0,39}` |
| Steps per action | 1 |
| Condition depth, leaves | 4 levels, 32 leaves |
| Literal string in a condition | 256 characters |
| Template text, slots | 2000 characters, 16 slots |
| `fail_if` conditions | 16 |
| Rows returned (`max_rows`) | default 500, at most 1000 |
| Raw tool output, rows scanned | 5,000,000 bytes, 10,000 rows |

### Params

The only inputs the page controls. An unknown, missing or ill-typed param fails the call with `INVALID_PARAMS`, and the message names the param without echoing its value.

| `type` | Constraints | Value after normalising |
|---|---|---|
| `string` | `maxLength` required, 1 to 2000 | A string. Whole-value arguments only: never in a template |
| `integer` | optional `min`, `max` | A safe integer |
| `number` | optional `min`, `max` | A finite number |
| `boolean` | none | A boolean |
| `enum` | `values`: 1 to 50 distinct non-empty strings | One of the values |
| `uuid` | none | Lowercase canonical UUID |
| `date` | none | `YYYY-MM-DD`, a real calendar date |
| `datetime` | none | RFC 3339 with an offset or `Z` |
| `id` | none | `[A-Za-z0-9_-]{1,64}` |
| `email` | none | Trimmed, lowercased, NFC form of `[a-z0-9._+-]+@[a-z0-9.-]+` |

`"optional": true` lets the param be absent. An absent optional param may be used only in an `optional` condition leaf, never in arguments.

### Arguments and references

`steps[0].args` holds the tool's top-level arguments. Every key must exist in the tool's input schema. Inside it, every value, at any depth, is one of:

- a **literal**, pinned by the owner;
- `{ "$viewer": "<path>" }`, where the path is `id`, `email`, `domain`, `groups` or `attrs.<declared key>`;
- `{ "$param": "<name>" }`;
- `{ "$gen": "uuid" }` or `{ "$gen": "now" }` (`now` is UTC, ISO 8601);
- `{ "$template": "...", "slots": { ... } }`, only where a string is wanted.

A reference always fills a whole value, so a viewer or param value can never be spliced into another value. A viewer attribute that is missing at call time is `ACTION_DENIED`. A `groups` or `string[]` attribute fills a list.

Refused at deploy: a literal object with a key that starts with `$`, a string containing `{{vault:`, a top-level `account` argument (actions run as the pinned account), a key that is not in the tool's schema, and an optional param used outside an optional condition leaf.

Number and boolean params are passed as their own types when the tool's schema takes them, and as plain decimals (no exponent) when the schema takes strings.

### Templates

For a string argument that holds a query language, such as a JQL or SQL string. The template text is a literal the owner pinned; `{{name}}` marks a slot. Every marker needs a slot and every slot needs a marker.

```json
{
  "$template": "assignee = {{who}} AND created >= {{since}}",
  "slots": {
    "who":   { "from": { "$viewer": "attrs.jira_account_id" }, "quote": "double" },
    "since": { "from": { "$param": "since" }, "quote": "double" }
  }
}
```

- `from` is a `$viewer` or a `$param` reference. A `string` param is refused at deploy, and so is a list (`groups`, a `string[]` attribute).
- At call time the value is rendered to text and must match `^[A-Za-z0-9_.@+:-]{1,128}$`. Enum values, which the owner pins, may also contain spaces. A value that does not match fails: `ACTION_DENIED` for a viewer value, `INVALID_PARAMS` for a param. A rendered value therefore never contains a quote, backslash, brace, percent sign, parenthesis or whitespace that the owner did not write.
- `quote` is `single`, `double` or `none`. Wrapping in quotes is the whole encoding: there is no escaping, because quote doubling depends on the dialect. `none` is allowed only for `integer`, `number` and `boolean` params and for enums with no value containing a space; it is refused for a viewer value. A `none` slot may not directly follow a `-` or another `{{marker}}`, and may not be directly followed by another `{{marker}}`: `1 -{{n}}` with `-1` would render as `1 --1`. Put text or a space between them, or quote the slot.
- Numbers render as plain decimals. A template is resolved in one pass: a rendered value is never scanned for markers again.

### Text sinks

Free text written into another system can carry that system's own syntax. Two encoders exist:

| Encoder | Effect |
|---|---|
| `formula` | A string starting with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading `'`, so a spreadsheet stores it as text |
| `slack` | `&`, `<` and `>` become `&amp;`, `&lt;` and `&gt;` |

They apply to every viewer-derived or param-derived **string** in a step's arguments, either because the tool declares the optional hint `textSink: "formula" | "slack"` (set on `google_sheets_append`, `google_sheets_write` and the Slack message tools) or because the reference says `"escape": "formula"` or `"escape": "slack"`. Numbers and booleans are never escaped.

### Conditions

One grammar serves `when`, `where` and `fail_if`:

```
cond    = { "all": [cond, ...] } | { "any": [cond, ...] } | { "not": cond } | leaf
leaf    = { "left": operand, "op": op, "right": operand, "optional"?: true }
        | { "left": operand, "op": "exists" }
operand = { "$viewer": path } | { "$param": name } | { "$field": name } | { "$result": path }
        | string | number | boolean | [string, ...]
op      = "eq" | "ne" | "in" | "contains" | "intersects" | "exists"
```

Where each operand is allowed:

| Context | Allowed operands |
|---|---|
| `when` | `$viewer`, `$param`, literals |
| `where` | `$viewer`, `$param`, `$field` (a column of the row), literals |
| `fail_if` | `$viewer`, `$param`, `$result` (a dot path into the tool's raw result), literals |

Operators:

| `op` | Left | Right | True when |
|---|---|---|---|
| `eq`, `ne` | scalar | scalar | equal, or not equal |
| `in` | scalar | list | the scalar is in the list |
| `contains` | list | scalar | the list holds the scalar |
| `intersects` | list | list | the lists share a value |
| `exists` | any | none | the operand is present and not null or empty |

Comparison rules:

- An operand is typed `email` when it is `viewer.email`, an `email` param or an `email` field; both sides are then compared as normalised emails. A `number` field parses strictly (digits, optional sign and decimals, no separators), and a `boolean` field accepts `TRUE` and `FALSE` in any case. A value that does not parse makes the leaf false. Everything else compares as exact strings.
- **A missing or null operand makes the leaf false, also under `ne` and under `not`.** Absence never turns into a match. `exists` is the one operator that asks about presence.
- `optional: true` removes the leaf when its `$param` is absent. It is allowed only directly inside a top-level `all`, never under `any` or `not`, never on a leaf that references `$viewer`, and only for a param declared optional. A param declared optional must be used only in such a leaf.
- A literal compared with `viewer.groups` must start with `idp:` or `wb:`.

### Result shaping

Only selected fields of filtered rows, or picked paths, ever reach the page. A result that cannot be shaped is an error.

For rows:

| Key | Meaning |
|---|---|
| `rows` | Dot path to the array in the tool's result (`""` for the root). Lookup uses own properties only. Not an array: `RESULT_SHAPE` |
| `header` | Matrix mode: each row is an array. The first row must equal the listed names exactly, in order, with no extras and no duplicates, or `RESULT_SHAPE`. Short rows are padded with empty cells. An entry is a name or `{ "name", "type" }` |
| `fields` | Object mode: output name to a dot path inside each row, or `{ "path", "type" }`. A missing path is a missing value |
| `where` | A condition; rows that fail are dropped silently |
| `select` | Required. The only columns returned. A selected value must be a string, number, boolean or null |
| `limit_arg` | Names a top-level argument holding a literal positive integer. If the raw number of array elements reaches it, the call fails with `RESULT_TRUNCATED`. In matrix (`header`) mode the header row is counted, because the tool counted it |
| `fail_if` | A list of conditions over `$result`; if any is true the call fails with `UPSTREAM_ERROR`. It fails closed: a missing, null or unparseable operand counts as a match, so the call fails. `exists` stays a definite true or false |
| `max_rows` | At most 1000, default 500. More rows after filtering is `RESULT_TOO_LARGE`, never a cut |

Give exactly one of `header` and `fields`. Column types are `string` (the default), `number`, `boolean` and `email`. Row paths and field paths have at most 10 segments and may not contain an empty segment, `__proto__`, `constructor` or `prototype`. The response is `{ "rows": [ { ... } ] }`.

For one object instead of rows, use this as the `result`:

```json
{ "pick": { "ts": "ts" }, "fail_if": [ { "left": { "$result": "ok" }, "op": "eq", "right": false } ] }
```

It returns `{ "result": { "ts": ... } }`. `pick` maps an output name to a dot path whose value must be a scalar or null. A `result` with only `fail_if` returns `{ "ok": true }` unless a condition matches.

Add `fail_if` when a tool reports an error inside a 200 body, and `limit_arg` when a tool truncates silently. Because `fail_if` fails closed, write it against a field the tool always returns: `{ "left": { "$result": "ok" }, "op": "eq", "right": false }` fails the call when `ok` is missing, not only when it is `false`. Use `exists` to test for an error field that is normally absent. Error messages never contain row contents.

### Scope

Every action whose result has `rows` states how it is tied to the viewer, whatever the tool's effect (an unlabelled tool counts as destructive). A `pick` result needs a scope when the tool is a `read` tool. There is no default.

| `scope` | Meaning | Checked by |
|---|---|---|
| `result` | The top-level `where` is a leaf, or an `all` that directly contains a leaf, comparing a `$field` with a `$viewer` reference using `eq`, `in`, `contains` or `intersects`, and not optional | The validator |
| `query` | At least one argument is, or has a template slot from, a `$viewer` reference | The validator checks the reference exists; the [canary](#the-canary) checks it restricts. A `$param` in the arguments adds the `param_in_query` flag |
| `all_viewers` | Everyone who passes `when` gets the same answer | Highlighted in the owner's review dialog |

`scope` applies only to an action whose result returns rows or a picked object.

### Deploy-time validation

`deploy_space` and `update_space` validate `actions` and answer `INVALID_ACTIONS` with a list of `{ path, message }`, written for the authoring agent. Beyond the format, it checks against the tool:

- the tool exists, is not from an internal integration, and is not `delegable: false`;
- the arguments, with each reference replaced by a sample value of its type, parse against the tool's input schema. A reference of the wrong type fails here;
- **defaults are pinned.** Every key the parse adds (a schema default, such as a page size) is written into the stored arguments as a literal, so a plugin upgrade cannot move a default silently;
- a write or destructive tool with no `fail_if`, an action with no `when`, an `all_viewers` scope, a `query` scope with a `$param` in its arguments and free-text params are accepted and flagged for the owner's review dialog. The flags are `no_when`, `all_viewers`, `param_in_query`, `write_without_fail_if` and `free_text`, in that order;
- the 64 KiB limit is checked on what you send and again on the stored form, after defaults are pinned.

The viewer attributes an action references must already be declared by an admin.

### Derived tools and the contract hash

The Space's `tools` list is derived: the sorted, unique tools of its actions. A deploy that sends both `actions` and a different `tools` list is refused (`TOOLS_DERIVED`).

The stored form has a fixed key order. One hash, `sha256` of the canonical `{ tools, actions }`, the **contract hash**, replaces the tools hash wherever the delegation pin and the viewers' consent hash use it, for Spaces with actions. Spaces without actions keep the tools hash, so nothing stored changes for them. Changing an action therefore asks every viewer to approve again and pauses [delegated access](#delegated-access) until the owner confirms.

### The action route

`POST /api/spaces/:name/action` with `{ action, params?, confirmed? }`, portal session only. In this order:

1. Access to the Space (404).
2. Consent to the current contract hash, access mode and owner (403 `CONSENT_REQUIRED`).
3. The viewer's rate limit, 60 calls per minute per viewer and Space, shared with `/call` and the store (429 `RATE_LIMITED`). The token is taken before the action is looked up, so an unknown name costs one like any call.
4. The action exists, else 403 `ACTION_DENIED`. Its tool exists, else 404 `TOOL_UNAVAILABLE`.
5. Delegation, for a viewer who is not the owner: the same checks as `/call` (`DELEGATION_OFF`, `OWNER_NOT_CONNECTED`, `TOOL_NOT_DELEGABLE`). A delegated Space with no actions is off with reason `actions_required`.
6. The viewer's identity. If the action reads `groups` or `attrs` and the provider-sourced identity is older than `IDENTITY_MAX_AGE_HOURS`: 401 `REAUTH_REQUIRED`.
7. `when`, then params, then argument resolution. A false `when`, a missing viewer attribute or a viewer value a slot rejects: 403 `ACTION_DENIED`, the same body as an unknown action: `{ "code": "ACTION_DENIED", "message": "This action is not available.", "action": "<name>" }`, with no integration or tool, so the answer does not reveal group membership. Bad params: 400 `INVALID_PARAMS`.
8. Confirmation: the tool's approval mode decides, as on `/call`. A `destructive` tool always asks, whatever the stored mode (428 `CONFIRMATION_REQUIRED`).
9. The owner's limit when delegated, 300 calls per minute per Space.
10. Execute with strict HTTP, then shape the result. Runs as the pinned owner account when delegated, otherwise as the viewer.

Strict HTTP makes the plugin context throw on any non-2xx upstream response, so an upstream error can never read as an empty result.

| Code | Status | When |
|---|---|---|
| `ACTIONS_ONLY` | 403 | A raw call on a Space that has actions |
| `ACTION_DENIED` | 403 | Unknown action, `when` false, or a missing or unusable viewer value |
| `INVALID_PARAMS` | 400 | Params do not match the declaration (`param` names the field) |
| `INVALID_ARGS` | 400 | `action` is not a string, or `confirmed` is not a boolean |
| `REAUTH_REQUIRED` | 401 | Provider identity older than the maximum age |
| `CONFIRMATION_REQUIRED` | 428 | The tool asks first |
| `NOT_CONNECTED` | 409 | A connection is missing (`delegated: true` when it is the owner's) |
| `UPSTREAM_ERROR` | 502 | Non-2xx from the integration, or a `fail_if` matched |
| `RESULT_SHAPE` | 502 | The rows path, header or picked path did not match |
| `RESULT_TRUNCATED` | 502 | The row count reached `limit_arg` |
| `RESULT_TOO_LARGE` | 502 | Over a byte or row ceiling |

The existing delegation, consent and rate-limit errors are unchanged. A refusal from step 5 on is audited for a delegated call, as on `/call`.

### Actions only

`POST /api/spaces/:name/call` answers `403 ACTIONS_ONLY` for any Space that has actions, for every caller including the owner. A raw call would lend any input to the tool.

### Audit

One `EXECUTE` row per call, as for any Space call (`user_id` the owner when delegated, the viewer as actor, `client_name = "space:<name>"`), plus the nullable `audit_log.space_action` column holding the action's name. With `AUDIT_PAYLOAD` on, the recorded arguments are the action's `params`, not the resolved arguments. Canary and preview calls carry `<name> (canary)` and `<name> (preview)`.

### The canary

When you turn delegation on, or confirm it again, the server runs every `scope: "query"` action on a `read` tool as a viewer who does not exist: an email `canary-<random>@canary.invalid`, a random id, no groups, and a random value for every attribute the action references. `when` is skipped. Params take a sample of their type (`min` or 0, today's date, `canary` for a string), and the action runs once for **every combination of its enum and boolean values**, in the canonical (sorted by name) param order, at most 16 runs per action. If the action has optional params it also runs once with all of them omitted, and that run comes first (an optional filter that narrows rows must not hide a leak).

- Any run that returns a row fails the enable: 409 `CANARY_FAILED` with `actions: [{ action, rows }]`. The query does not restrict rows to the viewer. This is never overridable.
- If an action has more than 16 combinations, the first 16 run and the action is reported as unchecked with reason `TOO_MANY_VARIANTS`, unless one of them already failed.
- An action that could not be checked is **unchecked**: it errored (the reason is the error code, for example `UPSTREAM_ERROR`), timed out (`TIMEOUT`, 20 seconds per call), needs an account choice (`ACCOUNT_REQUIRED`), or returns one object instead of rows. The whole canary has a 60 second deadline; actions not reached before it are unchecked with `TIMEOUT`.
- An unchecked action blocks enabling: 409 `CANARY_UNCHECKED` with `message: "These actions could not be checked: <names>. Review them and confirm to enable anyway."` and `actions: [{ action, reason }]`. Nothing is written. Send the same request again with `canary_ack: ["<name>", ...]` naming every unchecked action to enable anyway. Extra names are ignored; a value that is not a list of strings is 400 `INVALID_ARGS`. The acknowledgement is recorded in the `SPACE_DELEGATION_ON` audit row (` canary_ack=<names>` after the Space name).
- On success the answer of `PATCH /api/spaces/:name/sharing` carries `canary: { checked, unchecked: [{ action, reason }] }`; an acknowledged action still appears under `unchecked`.

The canary catches a template that ignores its slot. It cannot prove that a query restricts rows, so the review dialog also highlights the template. An action whose query also takes a `$param` is flagged `param_in_query`: the viewer controls part of the request besides the viewer-bound part, so check that no value widens it.

### Preview as viewer

`POST /api/spaces/:name/actions/preview` with `{ action, params?, as }`. Owner only, portal session only, `read` tools only. It runs the action with the owner's access and the identity of the existing user whose email is `as`, and answers:

```json
{
  "outcome": { "ok": true, "body": { "rows": [ { "order_id": "o1", "status": "open", "total": "120" } ] } },
  "stats": { "scanned": 240, "returned": 3 },
  "compared": [ { "field": "owner_email", "row_value": "qa@example.com", "viewer_value": "dev@example.com", "matches": false } ],
  "viewer": { "email": "dev@example.com", "groups": ["idp:sales"], "attrs": { "region": "emea" } }
}
```

`as` must be someone who can open the Space: the owner, or a person who passes the same access check a viewer would. Anyone else, and an email nobody has, get the same answer, 404 `USER_NOT_FOUND` with `No one with that email can open this Space.`

`viewer` holds only what the action references: `email` always, `groups` only if the action reads `groups`, and `attrs` limited to the referenced keys. (The example above is an action that reads all three.)

`stats` counts rows before and after filtering. For `scope: "result"`, `compared` holds the compared values of the first rows (the row's field next to the viewer's value), so a display name compared with an email is visible. Each entry has `matches`, computed by the same typed comparison the filter uses: `Dev@Example.com ` against `dev@example.com` on an `email` field is `matches: true`. An action that fails comes back as `outcome: { ok: false, code, message, param? }`. Errors of the route itself: 403 `FORBIDDEN` (not the owner), 404 `ACTION_NOT_FOUND`, 404 `USER_NOT_FOUND`, 400 `PREVIEW_READ_ONLY`. Each preview is audited as `SPACE_ACTION_PREVIEW`.

### Enabling delegation needs actions

`PATCH /api/spaces/:name/sharing` with `delegate_access: true` is refused with 409 `ACTIONS_REQUIRED` for a Space with no actions (unless `SPACES_DELEGATED_RAW_CALLS` is on), and runs the canary before it writes. `tools_hash` in that request is the contract hash the detail returned.

### In the detail

`GET /api/spaces/:name` adds `has_actions` and `actions`, a list of `{ name, description, params, tool, integration, integrationName, effect, scope, approval, flags }`. `flags` holds any of `no_when`, `all_viewers`, `param_in_query`, `write_without_fail_if` and `free_text`, in that order. The owner also gets each action's full `definition`. For a Space with actions, the owner's `tools_hash` is the contract hash. The `list_spaces` tool carries `has_actions`.

### Settings

| Variable | Default | Purpose |
|---|---|---|
| `KEYCLOAK_GROUPS_CLAIM` | `groups` | The ID token claim that holds the user's groups |
| `IDENTITY_MAX_AGE_HOURS` | `24` | How old provider-sourced groups and attributes may be before an action that reads them fails with `REAUTH_REQUIRED`. `0` turns the check off |
| `SPACES_DELEGATED_RAW_CALLS` | `false` | Keep raw calls with the owner's access for delegated Spaces that have no actions |

See [Environment variables](../reference/environment.md#spaces) and [Identity: groups and attributes](../deploy/admin.md#identity-groups-and-attributes).

### Migrating an existing delegated Space

A delegated Space lends exactly its actions, so a delegated Space without actions can no longer run. On upgrade:

- Such a Space pauses at once. Viewers get 403 `DELEGATION_OFF` with reason `actions_required`, and the Sharing dialog asks the owner to add actions. Nothing is lent in the meantime. The stored setting is not changed.
- Ask your agent to redeploy the Space with `actions`, then confirm delegation again in **Menu > Sharing > Access**. The canary runs at that point.
- To buy time, set `SPACES_DELEGATED_RAW_CALLS=true`. Delegated Spaces without actions then keep raw calls with the owner's access, as before. It is a stopgap: it lends every declared tool with any input.

Ordinary Spaces without actions are unchanged.

## Live presence (rooms)

A Space deployed with `room: true` (on `deploy_space` or `update_space`) can use [`workbench.room`](../guides/spaces.md#live-presence-and-messages): presence and small messages between the people who have it open at the same time, optionally split by an author-chosen namespace. `room` is part of the contract hash, so turning it on or off asks viewers to approve again and pauses a delegated Space like a tool change. A Space with `room` is never a static Space.

The shell, not the page, holds the connection: one server-sent event stream per tab (`GET /api/spaces/<name>/room/events`) and batched writes (`POST /api/spaces/<name>/room`, at most one every 100 ms per tab), with the portal session only. The server stamps who sent each update, keeps nothing but the latest presence (for people who join later), and relays through Redis when `REDIS_URL` is set (see [the environment reference](../reference/environment.md#space-rooms)). Viewers are hidden until they turn on **Visible** in the bar above the Space and choose a name; hidden viewers are only counted. Limits: presence 1 KB, a message 4 KB, 10 messages a second per tab, 4 rooms per tab, 50 people per room. Rooms write no audit rows.

## Serving and isolation

Author files are served from `/s/<name>/app/<sig>/`. The sandboxed iframe sends no cookie or token, so the `sig` path segment carries access: an HMAC over the Space name, the viewer and an expiry about 12 hours out, minted when the viewer opens the Space. A bad or expired `sig` is a 404. Every response carries:

```
Content-Security-Policy: sandbox allow-scripts allow-forms; default-src 'none';
  script-src 'self' <origins> 'unsafe-inline' 'unsafe-eval';
  style-src 'self' <origins> 'unsafe-inline';
  img-src 'self' <origins> data: blob:; font-src 'self' <origins> data:;
  media-src 'self' <origins> data: blob:; connect-src 'none';
  form-action 'none'; frame-src 'none'; base-uri 'none';
  frame-ancestors <origins>
X-Content-Type-Options: nosniff
Cross-Origin-Resource-Policy: cross-origin
Referrer-Policy: no-referrer
Cache-Control: private, no-store            (HTML)
Cache-Control: private, no-cache            (scripts, styles, JSON and other code or data)
Cache-Control: private, max-age=3600        (media, images, fonts, captions; capped at the sig's remaining life)
```

Every HTML document a Space serves starts with a small guard script, placed after a leading doctype and before any author script. It replaces `RTCPeerConnection` and `webkitRTCPeerConnection` with constructors that throw, because `connect-src` does not cover WebRTC and Chromium ignores the CSP `webrtc` directive: without it a page could open a data channel to any host. HTML is sent whole (no ranges or validators). See [the finding](../field-notes/2026-12-22-space-webrtc-exfiltration.md).

Other files are streamed from disk, never read whole into memory, with `Accept-Ranges: bytes`, a weak `ETag` and `Last-Modified`. A single `Range` is answered with 206 (and 416 when it starts past the end), `If-None-Match` and `If-Modified-Since` with 304, and `If-Range` (date form; the weak `ETag` never satisfies its strong comparison) serves the range only while the file is unchanged. HTML is never stored because it is the document the shell frames. Scripts, styles, JSON and every other code or data file are revalidated on each use (a cheap 304 when unchanged), because the portal keeps one `sig` URL for as long as the Space stays open and a reload inside it must not mix new HTML with old code. Media, images, fonts and caption tracks may be kept privately for an hour, or for what is left of the `sig` when that is less, so a cached copy never outlives the URL that fetched it. Each open mints a new `sig`, so the cache only helps within one open: seeking, replaying, reloading.

`<origins>` is the origin of `SERVER_PUBLIC_URL` plus the origin of `PORTAL_URL` when it differs (the portal frames the page, and in dev or a split deployment the files and SDK are fetched through it). Out of the box no remote host is allowed anywhere, and `connect-src` is `'none'` always, so a Space cannot `fetch` anything: its data comes through the SDK only. An admin can open specific hosts for every Space, as described next.

### Trusted origins

An admin can allow hosts instance-wide on the Admin Config page (or with `PUT /api/admin/space-origins`). The list applies to every Space and there is no per-Space choice: a Space author does not have to judge whether a host is safe, and a viewer is not exposed to a risk the author chose. Each entry is an https origin, or an origin plus a path prefix such as `https://cdn.example.com/chart.js@4.4.1/`, and the uses it is trusted for:

| Use | Opens | Typical host |
|-----|-------|--------------|
| Video and embeds | nothing in the Space's policy: the portal's player only | `https://www.youtube-nocookie.com` |
| Images, media and fonts | `img-src`, `media-src`, `font-src` | `https://cdn.example.com` |
| Styles and scripts | `style-src`, `script-src` | a vetted CDN path such as `https://cdn.example.com/lib@1.2.3/` |
| Links | nothing in the Space's policy: the portal opens the link | `https://docs.example.com` |

The images, media and fonts and the styles and scripts hosts are appended to the directives above; with no such host the header is byte for byte what is shown. `frame-src` is `'none'` always: a Space never frames another site, whatever the list holds, because a frame nested in a sandboxed Space inherits its sandbox and a video player cannot run there. Video and embed hosts are instead played by the portal (see [Playing a video](#playing-a-video)), and link hosts are opened by the portal in a new tab (see [Opening links](#opening-links)). Nothing else changes: `connect-src`, `form-action`, `base-uri`, `default-src`, `frame-ancestors` and the `sandbox` directive can never be configured, and the existing `'unsafe-inline'` and `'unsafe-eval'` rules are unchanged.

- **Styles and scripts is a code grant.** A host allowed for it can run script and restyle every Space that can reach the bridge, so list only a vetted CDN, pinned to a path prefix when the host serves other people's files too. A path that ends in `/` is a prefix; a path without it matches that one file. A bare `/` path is not kept, because CSP would then match only the host's root document.
- **Entries are strict.** https only, no credentials, query, fragment or wildcard, no IP address, `localhost` or single-label host, at most 200 characters per entry and 100 entries, at least one use, no duplicates. Internationalised hosts are entered as punycode. Anything that could end a CSP source (a space, `;`, `,`, a quote, a control character) is refused.
- **Removal takes effect on the next load.** A Space's HTML is `private, no-store` (the policy rides on it), and other workers pick the change up within `INSTANCE_SETTINGS_POLL_SECONDS`. A Space that is already open keeps what it loaded until it is reopened.
- **Audited.** Each add, removal and change of uses is one audit row (`SPACE_ORIGIN_ADD`, `SPACE_ORIGIN_REMOVE`, `SPACE_ORIGIN_UPDATE`) with the origin and its uses.
- **Viewers.** A Space can load content from the hosts the admin allowed for media and code, the portal can play video from the hosts allowed for video and embeds, and it can open the hosts allowed for links in a new tab. Those hosts can see the viewer's IP address. Adding or removing a host does not ask anyone to approve again, because it is not a property of the Space.

> [!WARNING] Exfiltration-resistant, not exfiltration-proof
> A sandboxed frame can still navigate itself to an outside URL and put data in it. The shell stops a Space that navigates (and a navigated document never gets the bridge port), but whatever was in the URL has left. DNS prefetch is not governed by CSP either. Mitigations: authors are signed-in members, consent lists every tool, every call is audited, and admins can delete any Space.

### Playing a video

A page in a Space cannot frame a video player itself, so it asks the portal to play one:

```js
thumbnail.addEventListener("click", () => {
  workbench.video.open("https://www.youtube.com/watch?v=ID")
    .catch((err) => console.warn(err.code, err.message));
});
```

`workbench.video.open(url)` returns a promise that resolves `{ opened: true }` once the viewer has the portal's player open over the Space (it does not wait for the player to close). The player is the portal's, outside the Space's sandbox; the viewer's browser contacts the video host only after the player opens, not when the page loads. The intended pattern is an image with a click handler as the thumbnail, so the viewer presses Play on purpose.

Supported links: YouTube (`watch`, `youtu.be`, `embed` and `shorts`), Vimeo, Google Drive file links, Loom share links, and any https URL whose origin is on the admin list with the video and embeds use. An admin must have allowed the host: otherwise the promise rejects with `EMBED_NOT_ALLOWED`. The URL must be a string of 1 to 2048 characters starting with `https://`, or it rejects with `INVALID_ARGS` without a round trip. `GET /api/spaces/embed-origins` returns the allowed origins to the portal (see Portal API below).

### Videos and large files in a Space

A Space can ship its own video, for example an explainer next to the tool it explains:

```html
<video src="explainer.mp4" controls playsinline>
  <track kind="captions" src="explainer.vtt" srclang="en" label="English" default>
</video>
```

- **Size.** The limit (`SPACES_MAX_BYTES`, 50 MiB by default) is the unzipped total of the whole bundle, and so also the largest single file. Video is already compressed, so the gzip upload does not make it smaller: count the video at its full size.
- **Encoding.** H.264 video in an MP4 file plays in every browser. As a guide, a 720p screen recording is about 1 to 3 MB per minute and 1080p about 3 to 6 MB per minute, so a few minutes of explainer fits easily. A screen recording rarely needs more than 30 frames per second.
- **Captions.** Add a WebVTT file (`.vtt`, served as `text/vtt`) with a `<track>` element, as above.
- **Seeking.** Files are streamed with Range support, so the player can start before the whole file arrives and can jump anywhere; Safari needs this to play MP4 at all.
- **Reverse proxy.** A proxy in front of the server must accept request bodies of at least `SPACES_MAX_BYTES`, or large uploads fail there with a 413 before the server sees them: `client_max_body_size 50m;` in nginx, the `nginx.ingress.kubernetes.io/proxy-body-size: "50m"` annotation with ingress-nginx.
- **Disk.** A patch upload copies the live Space next to the incoming archive before swapping it in, so it briefly uses about twice the bundle size on the data volume.
- **Hosted videos.** A video that already lives on YouTube, Vimeo, Google Drive or Loom does not belong in the bundle: play it with [`workbench.video.open`](#playing-a-video), which opens the portal's player.

Served types include `mp4` and `m4v` (`video/mp4`), `webm`, `mov` (`video/quicktime`), `ogv`, `mp3`, `m4a` (`audio/mp4`), `wav`, `ogg` and `oga`, `vtt`, `webp`, `avif` and `woff2`. Anything unknown is `application/octet-stream` with `nosniff`.

## Routing and shareable links

A Space is usually one page with several screens. The portal keeps the screen the viewer is on in its own address, after `#`:

```
https://portal.example.com/s/sprint-board#/report/42?tab=chart
```

Everything after `#` is the Space's **route**. The browser never sends it to the server, so it is not in any request log, and it does not clash with the `/s/<name>` page. The portal stores it and hands it back to the Space as text: it never parses or interprets it. Copy the address and send it, and the person who opens it lands on the same screen (through exactly the same sharing, consent and approval checks as `/s/<name>`).

```js
workbench.route.current                 // "/report/42?tab=chart" when opened from that link
workbench.route.push("/report/43")      // new history entry, the address updates without a reload
workbench.route.replace("/report/43")   // update the address, no new entry
workbench.route.title("Report 43")      // the browser tab title for this entry
const off = workbench.route.onChange((route) => render(route))  // Back, Forward or an edited address
off()                                   // stop listening
```

- **`current`** is the route the Space was opened with: it arrives with the bridge handshake, before any of the page's requests can resolve, so read it after the first `await` (for example after `workbench.me()`), or render `/` first and again from `onChange`. It is `/` until the bridge connects and when the address has no route. `onChange` does not fire for this initial route.
- **`push` and `replace`** update `current` at once and resolve when the portal has the request. They do not call `onChange`: that is only for changes the page did not make.
- **`title(text)`** sets the browser tab title for the current entry, up to 200 characters.
- **Back and Forward** move between the entries the Space pushed and call `onChange` with the route. Back past the first screen leaves the Space like any other page.

**Existing hash routers.** `workbench.route.syncHash()` mirrors the Space's own `location.hash` with the route, both ways: a hash change inside the Space (a plain `<a href="#/report/42">`, React Router's `HashRouter`, Vue Router in hash mode) is pushed, and a route from Back, Forward or a shared link is written to `location.hash`, which the router already listens to. It is the zero-code path: add one line and the router gets shareable addresses and Back/Forward.

```html
<script src="/s/_sdk/workbench.js"></script>
<script>workbench.route.syncHash();</script>
```

It applies the shared route to `location.hash` once when the bridge connects, ignores hash changes made before that (so a router starting at `#/` does not overwrite a shared link), and never pushes back a hash it wrote itself. It returns a stop function. Use either `syncHash` or your own `push` and `onChange` calls, not both.

**Limits.** A route is text of at most 1000 characters, counted after a leading `/` is added when it is missing, with no control characters (U+0000 to U+001F, U+007F); anything else rejects with `INVALID_ARGS` without a round trip. The portal applies the same rules. Pushes are rate limited and coalesced, so a page cannot flood the browser history: route on user actions, not on every keystroke or scroll position.

**One page, several screens.** Moving between separate HTML files of a Space (`report.html` to `settings.html`) still counts as leaving: the portal stops a Space whose frame navigates, and a navigated document never gets the bridge. The route is how a Space has screens.

## Opening links

A Space cannot navigate the viewer anywhere itself (its frame has no `allow-popups` and the portal stops a Space that navigates), so it asks the portal:

```js
link.addEventListener("click", (e) => {
  e.preventDefault();
  workbench.openLink("/s/sprint-board#/report/42")
    .then(({ opened }) => { if (!opened) console.log("viewer cancelled the Open link button"); })
    .catch((err) => console.warn(err.code, err.message));
});
```

`workbench.openLink(url, { newTab? })` takes a workbench path starting with `/` (not `//`) or an `https://` URL, of 1 to 2048 characters with no control characters; anything else rejects with `INVALID_ARGS` without a round trip.

- **Workbench links** (a path, or a URL on the portal's own origin) are always allowed and open at once in the same tab, so Back returns to the Space. Pass `{ newTab: true }` to open a new tab instead. Opening another Space this way goes through its own sharing, consent and approval checks.
- **Outside links to a listed host** (https, on the admin's trusted origins list with the **Links** use, see [Trusted origins](#trusted-origins)) open at once in a new tab, with `noopener` and `noreferrer`, so the site gets neither a handle on the portal nor the portal address.
- **Outside links to any other host** cannot be opened by the Space at all: the promise rejects with `LINK_NOT_ALLOWED`. A plain `<a href>` in the page is still something the viewer can right-click and open themselves; the Space cannot open it.

There is no confirmation prompt for allowed links. **Call `openLink` from a click handler**, though: a browser lets the portal open a new tab only right after a click, and a click inside the Space counts (the user activation passes to the portal). If `openLink` is called without a recent click, the portal shows a small **Open link** button instead, and the promise waits for the viewer.

The promise resolves `{ opened: true }` when the link was opened, and `{ opened: false }` only when the viewer cancels that fallback button.

## The gallery

The portal's **Spaces** page orders itself around the person looking at it, because Spaces matter unequally to different people.

- **Favorites** come first, as large tiles. The heart on a tile marks or unmarks it. More than six favorites still show, but the extra ones as compact tiles, so a long list does not push everything else off screen.
- **Recently opened** is the last four Spaces you opened that are not favorites.
- **All Spaces** is the rest, most recently updated first. A Space someone else shared that was updated in the last 14 days and that you have never opened carries **New**.
- Search matches the title, description, owner and name. **Mine** and **Shared with me** narrow the list.

Order never depends on how popular a Space is. A popularity order would put Spaces open to everyone at the top for everybody, and would keep whatever is already on top there. Each tile gets a generated cover from the Space's name (not its title, so a rename does not change it) rather than a screenshot, because a screenshot would show one viewer's private data to everyone else.

**What is counted.** The number next to the heart is how many people have favorited the Space, among people who can still open it: someone removed from the share list stops counting, and counts again if they are added back. It is not shown for a private Space or when it is zero, and never says who. An open is recorded when the portal shell mounts the Space for someone who has approved its tools, once per person however often they reload, and what is kept per person is only when they last opened it. The owner, and only the owner, sees **N people this month** on the tile: people other than the owner who opened it in the last 30 days. It is shown for a Space open to everyone signed in, and for a shared one only from five people up, because a smaller number on a short share list would say who.

**Editing from the gallery.** The owner's tile has a menu: **Edit details** changes the title and description, and **Sharing** opens the same dialog as inside the Space, both without opening it. The audience badge on your own tile (**Private**, **Shared**, **Everyone signed in**) is a shortcut to the same Sharing dialog. The tool list stays with the agent: changing it asks every viewer to approve again.

## Portal API

Used by the portal shell. Portal session JWT only (`Authorization: Bearer`); API keys and OAuth tokens get 401, and disabled users are refused.

| Method and path | Purpose |
|---|---|
| `GET /api/spaces` | Spaces the viewer can open, with `delegate_access` and `delegation_suspended`, and the viewer's own `favorited` and `last_opened_at`, the people-count `favorite_count`, and for the owner `viewers_30d` (see [The gallery](#the-gallery)) |
| `GET /api/spaces/embed-origins` | The origins an admin allowed: `{ origins: string[], link_origins: string[] }`, path prefixes included. `origins` has the video and embeds use, `link_origins` the links use. `Cache-Control: private, max-age=30`. |
| `GET /api/spaces/:name` | Metadata, tools with `effect`, `connected`, `delegable`, `approval` (`"auto"` or `"ask"`, absent for read tools) and `approvalEditable`, `has_actions`, `actions` (see [Space actions](#space-actions)), `consented`, `reconsent_reason` (`"tools"`, `"approvals"` or `"page"`, only when the viewer had approved before and no longer satisfies consent), `consent_hash`, `appUrl`, `delegate_access`, `delegation_suspended`, `delegation_off`; the owner also gets `tools_hash` and `can_delegate`. For a viewer of a delegated Space whose owner is missing a connection, `delegation_off` is `{ reason: "owner_not_connected", message }` |
| `DELETE /api/spaces/:name` | Owner only: delete the Space with its shares, consents, approvals, per-person state, stored values, files and open access requests. 404 for a Space the caller cannot open, 403 `FORBIDDEN` for one they can open but do not own; answers `{ deleted: true }`. One audit row with action `SPACE_DELETE` (`integration` `spaces`, `tool` `space:<name>`) is written; a failed audit write is logged and the delete stands |
| `PATCH /api/spaces/:name` | Owner only: change `title` and `description` (`{ title?, description? }`; an empty description clears it; 120 and 1000 characters at most). It does not change the tool list, so nobody is asked to approve again, and it does not count as the Space being updated. An agent's next `deploy_space` sets both again |
| `PUT`, `DELETE /api/spaces/:name/favorite` | Mark or unmark the Space as the viewer's favorite; answers `{ favorited, favorite_count }`. Anyone who can open the Space may |
| `POST /api/spaces/:name/open` | The shell reports that it mounted the Space. Recorded only for a viewer who has approved the tool list; answers `{ recorded }` |
| `PATCH /api/spaces/:name/sharing` | Owner only: change `visibility`, add or remove people, and turn delegated access on or off (`{ visibility?, add_users?, remove_users?, delegate_access?, tools_hash?, canary_ack? }`), same rules as `update_space`; answers `{ visibility, users, delegate_access, delegation_suspended }`, plus `canary` when delegation was turned on. 409 `ACTIONS_REQUIRED`, 409 `CANARY_FAILED` and 409 `CANARY_UNCHECKED` (resend with `canary_ack`) are described under [Space actions](#space-actions) |
| `POST`, `DELETE /api/spaces/:name/consent` | Approve (`{ consent_hash }` from the detail) or revoke. A missing hash, or a Space that changed since it was shown, is 409 `CONSENT_CHANGED`. Approving is refused with 409 `INTEGRATION_NOT_CONNECTED` while the viewer has not connected an integration the Space uses. For a viewer of a delegated Space the viewer's connections are not checked; instead it is refused with 409 `OWNER_NOT_CONNECTED` (`{ code, message }`) while the owner has not connected one |
| `PUT /api/spaces/:name/tool-approvals` | Set approval modes: `{ tools: { <tool>: "auto" \| "ask" } }`, one tool or all at once, in one transaction; answers `{ tools }` in the detail's shape. 400 `INVALID_APPROVAL` for a body that is not an object of `auto` or `ask`, a tool the Space did not declare, an unavailable tool, or a read tool; nothing is applied. 403 `APPROVAL_SET_BY_OWNER` for a viewer of a Space whose stored mode is `owner`, delegation in effect or not. No consent is needed, so the consent screen can save its choices just before approving |
| `POST /api/spaces/:name/call` | Run a declared tool as the viewer (or as the owner, when delegated); a viewer of a delegated Space whose owner is missing a connection gets 409 `OWNER_NOT_CONNECTED` for every tool. 403 `ACTIONS_ONLY` for a Space that has actions |
| `POST /api/spaces/:name/action` | Run a named [action](#space-actions): `{ action, params?, confirmed? }` |
| `POST /api/spaces/:name/actions/preview` | Owner only: run a read action with the owner's access and another user's identity (`{ action, params?, as }`); see [Preview as viewer](#preview-as-viewer) |
| `GET /api/spaces/:name/kv`, `GET`, `PUT`, `DELETE /api/spaces/:name/kv/:key` | Per-viewer key-value store |

For the owner, `delegate_access` is the stored setting; for anyone else it is whether delegation is in effect. A viewer sees whether it is paused (the tool list changed) or off, never the owner's permission or account state: a revoked permission, a disabled owner and a private Space all read the same "turned off". `connected` reports the owner's connections when delegation is in effect. `delegation_off` is `{ reason: "turned_off" | "tools_changed" | "owner_not_connected", message }` or `null`; `owner_not_connected` is only ever shown to viewers other than the owner, while delegation is otherwise in effect (so `delegate_access` stays `true`). Turning delegation on needs `tools_hash` (400 `INVALID_ARGS` without it), the admin permission and a shared audience (403 `DELEGATION_NOT_ALLOWED`), and the current tool list (409 `TOOLS_CHANGED`); a concurrent change is 409 `CONFLICT`.

`approvalEditable` is false for read and unavailable tools and for viewers of a Space whose stored mode is `owner`; for those viewers `approval` shows the owner's mode. Tools the server cannot find carry `approval: "ask"`. When the owner changes approvals in a Space whose stored mode is `owner`, one audit row with action `SPACE_APPROVAL_CHANGE` is written per request, with `tool` set to `space:<name> approvals: <tool>=<mode>,...` listing only the changes that took effect (none if nothing changed). A failed audit write is logged and the change still succeeds.

`POST /call` checks, in this order: access (404), consent for the current tool list (403 `CONSENT_REQUIRED`), the tool is declared (403 `TOOL_NOT_DECLARED`), it still exists (404 `TOOL_UNAVAILABLE`), the rate limit of 60 calls per minute per viewer and Space (429 `RATE_LIMITED` with `retryAfterMs`), delegated access is in effect when the Space is delegated (403 `DELEGATION_OFF` with `reason`), the owner has connected every integration the Space uses when a viewer calls a delegated Space (409 `OWNER_NOT_CONNECTED`, reason `owner_not_connected`), the tool may run with someone else's access (403 `TOOL_NOT_DELEGABLE`), a tool whose approval mode is `ask` carries `confirmed: true` (428 `CONFIRMATION_REQUIRED`; a `destructive` or unlabelled tool unless the viewer set it to Always allow, a `write` tool only if set to Ask first), no `{{vault:` anywhere in the arguments (400 `INVALID_ARGS`), and, when delegated, the owner's limit of 300 calls per minute per Space (429 `RATE_LIMITED`). Then it runs the tool. The viewer's limit comes before the refusals that are audited, so a page looping on a refusal cannot flood the owner's audit log; a 429 is never audited. A missing connection is 409 `NOT_CONNECTED` (with `delegated: true` when it is the owner's), rejected arguments 400 `INVALID_ARGS`, anything else 502 `UPSTREAM_ERROR`.

Vault references are never resolved for a Space. Otherwise a page could put `{{vault:prod_token}}` in a comment body and ship the viewer's secret upstream.

The key-value store holds JSON values of at most 64 KiB each and 256 KiB per viewer per Space (413 `TOO_LARGE`). Keys are 1 to 128 characters. A key that is not set is 404 `KEY_NOT_FOUND`, distinct from the Space-level 404 `NOT_FOUND`. Store requests count against the same 60-per-minute bucket as `/call`.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `SPACES_DIR` | `spaces/` under `DATA_DIR` | Where Space files live |
| `SPACES_MAX_BYTES` | `52428800` (50 MiB) | Per-file and total decompressed size cap on an upload and on a patch's merged tree |
| `SPACES_MAX_FILES` | `1000` | Maximum files in a Space |
| `JOTS_UPLOAD_TTL_SECONDS` | see [Jots](jots.md#limits) | Upload token lifetime, shared with jots |
| `SPACES_DELEGATED_RAW_CALLS` | `false` | Let a delegated Space without actions keep raw calls with the owner's access, while you migrate. See [Migrating an existing delegated Space](#migrating-an-existing-delegated-space) |
| `IDENTITY_MAX_AGE_HOURS` | `24` | Maximum age of provider-sourced groups and attributes for an action that reads them (`0` is off) |
| `KEYCLOAK_GROUPS_CLAIM` | `groups` | The ID token claim that holds the user's groups |

See [Building a Space](../guides/spaces.md) for a worked example.
