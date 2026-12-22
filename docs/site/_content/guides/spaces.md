---
title: Building a Space
description: Write a live web page that calls integrations as whoever opens it, and deploy it from an agent.
---

A Space is a static site with one extra: a small SDK that lets the page call workbench tools as the person viewing it. This guide builds a PR timeline that merges open pull requests from GitHub and Bitbucket, then deploys it. The reference is [Spaces](../integrations/spaces.md).

## The rules

- Load the SDK with `<script src="/s/_sdk/workbench.js"></script>`, exactly that absolute path.
- Get data with `await workbench.call(integration, tool, args)`. The page has no network access: `fetch`, XHR and WebSockets are blocked by `connect-src 'none'`.
- Keep every screen in one page and use [`workbench.route`](../integrations/spaces.md#routing-and-shareable-links) for them: moving to another HTML file of the Space stops it. Open other pages with `workbench.openLink`, never by navigating the frame (`location.href`, or a link to another file or site; `#` links inside the page are fine).
- Bundle or inline every asset. Scripts, styles, images and fonts load only from the Space itself (relative URLs like `./app.js` work) or inline; CDNs and web fonts are blocked. A short MP4 can ship in the bundle too (50 MiB in total by default): see [Videos and large files in a Space](../integrations/spaces.md#videos-and-large-files-in-a-space).
- Declare every tool the page calls in `deploy_space`'s `tools`. Anything else is refused with `TOOL_NOT_DECLARED`. A Space that declares [`actions`](#actions-what-a-shared-space-may-do) instead calls `workbench.action`, and its `tools` list is derived from them.
- Expect the viewer to approve the tool list once (a Space with no tools and no actions has nothing to approve: it opens without that step, and the store and `workbench.me()` work there; adding a tool or action brings the approval step back), and to confirm every call whose tool is set to **Ask first**: `destructive` tools by default, any `write` tool if the viewer chooses. A denied call rejects with `DENIED`. See [Always allow and Ask first](#always-allow-and-ask-first).
- Calls use the viewer's connections, unless you turn on [delegated access](../integrations/spaces.md#delegated-access) in the portal: then they use yours, and the Space must use [actions](#actions-what-a-shared-space-may-do). Render `DELEGATION_OFF` and `TOOL_NOT_DELEGABLE` errors in the page like any other.

## The Space card and its detail

In the portal gallery, clicking a Space card opens a detail modal instead of the Space. The cover is the header, with the Space's name and its owner on it. Right under it is one line with the like count (the heart toggles your favorite, as on the card) and when the Space was last updated, followed by the full description. **Open** goes to the Space.

The modal's Tools section starts with totals by effect (for example "4 read, 3 write, 1 delete") and one collapsible box per app. Click an app to see its tools, and click a tool to read its full description, which is shown as markdown, with a short note on what its effect means. The first app starts open, or all of them when the Space uses two apps or fewer.

If you own the Space, the facts line also shows how many people opened it in the last 30 days (only for an org-wide Space or from 5 people) and three actions: **Edit details**, **Edit sharing** and **Delete Space**.

**Delete Space** asks you to type the Space's name before the red button works. The dialog names the audience and the opener count, and says that files and data stored in the Space go with it and that people who have it open will lose it. Deleting cannot be undone. It also closes any open access requests for the Space. An agent can still delete one with `delete_space`.

## Always allow and Ask first

Every tool that changes something has one of two settings: **Always allow** (it runs without asking) or **Ask first** (the portal asks the viewer to confirm each call). Read tools never ask and have no setting. The defaults are the tool's effect: `write` tools are Always allow, `destructive` and unlabelled tools are Ask first. Your page cannot change this: there is no SDK call for it, and neither `deploy_space` nor `update_space` touches it. Only a person, in the portal, sets it.

What a viewer sees and can do:

- **On the consent screen**, each Writes or Deletes row has an **Always allow | Ask first** control. Each integration box and the top of the list have an **Allow all** switch. Switching a box on sets every tool in it to Always allow; switching it off puts each tool back to its default, not to Ask first everywhere. The choices apply when the viewer approves.
- **Later, in View tools**, the same controls save at once and apply to the next call.
- **Allow all means no more prompts.** The screen says "Actions run without asking you. If this Space changes later, you approve it again." If you set a Deletes or changes tool to Always allow (or use Allow all on a Space that has one), you approve the Space again whenever it changes, a page-only redeploy included, because new page code could otherwise call that tool in a loop with your access. If you only set Writes tools to Always allow, a page-only redeploy does not ask again. Declare only what the page needs, and keep destructive tools out unless it truly needs them.
- Settings are kept per tool name. If you remove a tool and add it back later, it returns with whatever each viewer had chosen.

A write set to Ask first behaves exactly like a destructive call: the shell shows a confirmation, and a call without one is refused with 428 `CONFIRMATION_REQUIRED`. Writes that Ask first count toward the pause after five confirmations in ten seconds, so a page that writes in bursts will pause for a viewer who chose Ask first.

### Delegated Spaces follow the owner

When the owner turns on [delegated access](../integrations/spaces.md#delegated-access), the viewers do not choose. The owner's own settings are the policy for every viewer: the viewer's consent screen shows a read-only badge on each row, **Runs without asking** or **Asks first**, with the line "The owner decides which actions ask first." The owner sees a note in View tools that viewers follow these settings.

Changing a setting has two different effects:

- **Tightening** (Always allow to Ask first) applies at once. Nobody approves again.
- **Loosening** (Ask first to Always allow) asks each viewer to approve again, because they agreed to a shorter list of silent actions. The consent screen says "The owner changed which actions run without asking." Until they approve, their calls answer `CONSENT_REQUIRED`.

The Sharing dialog shows how many actions run without asking for viewers.

In a Space that uses [actions](#actions-what-a-shared-space-may-do), the setting belongs to the tool under the action. An action whose tool is set to Ask first asks the viewer before it runs, and the confirmation names the action and its description, with the tool beneath.

## Actions: what a shared Space may do

A [delegated Space](../integrations/spaces.md#delegated-access) runs every call with your connections. With plain `workbench.call`, that lends everything: a viewer can post any input to any tool the Space declares, whatever the page's code does. If you share "my orders" from a spreadsheet that way, you lend the whole spreadsheet, and every other sheet your account can read.

An **action** says exactly what is lent. It is a named, server-side wrapper around one tool call. The page calls `workbench.action(name, params)` and can set only the parameters the action declares. The server fixes every other argument, filters the rows to the viewer, and returns only the columns you chose. An action is JSON, never code, and your agent writes it. You read it in full and confirm it in the portal before it is lent to anyone.

Rules to know first:

- A delegated Space must use actions. A Space that has actions refuses `workbench.call` for everyone, you included (`ACTIONS_ONLY`).
- Actions work over any registry tool. You do not change a plugin.
- Changing the actions of a delegated Space pauses it until you confirm again, and asks every viewer to approve again.

### Example: orders and issues

A team sheet holds orders, one row per order, with the owner's email in a column. You want each person to see and add only their own rows, and to see their own open issues from Jira. The agent needs three actions.

First, an admin declares the identity attributes the actions use (Admin, Identity, see [Identity: groups and attributes](../deploy/admin.md#identity-groups-and-attributes)): `region` and `jira_account_id`, both of type `string`. The group `idp:sales` comes from the identity provider. A viewer's email needs no declaration.

Then the agent deploys the Space with `actions`:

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

What each one does:

- **`my_orders`** is open only to people in the provider group `sales` (`when`). It reads the sheet with a fixed range, treats the first row as the header (it must match exactly, in that order), keeps the rows whose `owner_email` equals the viewer's email, optionally narrows by `status`, and returns three columns. Everything else in the sheet never leaves the server. `scope: "result"` tells the validator the filter ties rows to the viewer, and it checks that.
- **`add_order`** appends one row. The page supplies only `total`, a number from 0 to 1,000,000. The id and the timestamp are generated, the email and the region come from the viewer, and the status is fixed to `open`. A viewer cannot write a row in someone else's name.
- **`my_issues`** searches Jira with a query the owner wrote. The only variable part is the viewer's own `jira_account_id`, placed in the query as a quoted slot. `scope: "query"` says the restriction is in the query itself, which the server cannot prove, so enabling delegation runs a [canary](#turn-delegation-on).

Rules the validator enforces that are easy to trip over:

- An action whose result has `rows` must state a `scope`, whatever the tool does (a tool with no effect label counts as a write). A `pick` result needs one when the tool only reads.
- `fail_if` fails closed. A condition on a field the tool did not return counts as a match and the call fails with `UPSTREAM_ERROR`, so test a field the tool always returns, or use `exists` for an error field that is normally absent.
- A template slot with `quote: "none"` may not sit directly after a `-` or another `{{marker}}`, or directly before another `{{marker}}`. `1 -{{n}}` with `-1` would read `1 --1`.
- With `limit_arg` on a header (matrix) result, the header row counts towards the limit, because the tool counted it.

The page:

```html
<script src="/s/_sdk/workbench.js"></script>
<ul id="orders"></ul>
<p id="msg"></p>
<script>
  const msg = (t) => { document.getElementById("msg").textContent = t; };

  async function showOrders() {
    try {
      const { rows } = await workbench.action("my_orders", { status: "open" });
      document.getElementById("orders").replaceChildren(...rows.map((r) => {
        const li = document.createElement("li");
        li.textContent = `${r.order_id}: ${r.total} (${r.status})`;
        return li;
      }));
    } catch (e) {
      msg(e.code === "ACTION_DENIED" ? "This is not available to you." : `${e.code}: ${e.message}`);
    }
  }

  async function addOrder(total) {
    try {
      await workbench.action("add_order", { total });
      await showOrders();
    } catch (e) {
      msg(e.code === "INVALID_PARAMS" ? e.message : `${e.code}: ${e.message}`);
    }
  }

  workbench.actions().then((list) => console.log(list.map((a) => a.name)));
  showOrders();
</script>
```

`workbench.action` resolves to `{ rows: [...] }` for an action that returns rows, `{ result: {...} }` for one that picks an object, or `{ ok: true }` for one with no `result`. `workbench.actions()` resolves to `[{ name, description, params, effect }]`, so a page can build its form from the declared params instead of hard-coding them. Neither call can set an argument, an account or a confirmation: the shell adds `confirmed` after the person confirms.

### Turn delegation on

Only you can do this, and only in the portal (an agent cannot).

1. Open the Space, **Menu > Sharing > Access**, and turn on **Delegate my access**.
2. Read the review dialog. It lists every action: its name and description, the tool and its effect, the params, who may call it (`when`, in words), its scope, the full arguments with viewer values and template slots highlighted, and the columns it returns. It flags an action with no `when` (any viewer can call it), an `all_viewers` scope (everyone gets the same data), and a write with no `fail_if` check. It names the account each integration runs as. It also says that anyone who can edit the underlying data, here the spreadsheet, can re-assign a row to themselves.
3. Confirm. For each `scope: "query"` read action, the server first runs it as a viewer who does not exist, with random attribute values: once for every combination of its enum and boolean values (at most 16 runs), and once with every optional param left out. If any row comes back, the query does not restrict rows to the viewer, and delegation stays off with `CANARY_FAILED` and the action's name. That cannot be overridden: fix the query.

   An action the check could not complete (the integration returned an error, it timed out, it returns a single result, it has more than 16 combinations, or you need to choose a default account) is not a pass. Delegation stays off with `CANARY_UNCHECKED`, each such card says "Could not be checked" and why, and the confirm button becomes **Enable anyway**. Pressing it sends your acknowledgement of exactly those actions, and the audit log records it. The check as a whole stops after 60 seconds; actions it did not reach count as timed out.

   A `query` action that also lets the page set a param inside the query carries the note "Viewers also control part of this query. Check that no value widens it."

Before you confirm, use **Preview as** on a read action: pick a person who can open the Space (you, or someone it is shared with) and run it with your own access and their identity. An email nobody has, and the email of someone who cannot open the Space, get the same answer. It shows what they would get, how many rows were scanned and kept, and, for a `result` scope, the first rows' compared values (the row's field next to the viewer's value, with a "Differs" badge where the filter's own comparison did not match). That makes a display name compared with an email obvious. It shows only the identity values the action actually reads. Previews are audited.

If you change the actions later, delegation pauses (viewers see **Shared access is off**) until you review and confirm again. A redeploy that restores the confirmed actions resumes it.

### What viewers see

A viewer approves the Space once, as for any Space, and the consent screen says the tools run with your access. After that:

- Their calls to `workbench.action` run as you, but with their identity: only their rows, only the columns you chose.
- An action they are not allowed to run, and an action that does not exist, give the same answer, `ACTION_DENIED`, with a byte-identical body (no integration or tool name). A page cannot tell whether a group exists.
- A viewer whose provider groups or attributes are older than `IDENTITY_MAX_AGE_HOURS` gets `REAUTH_REQUIRED` and must sign in again.
- An action whose tool is set to Ask first asks them before it runs, naming the action.
- A result that cannot be trusted is an error, never a partial answer: `RESULT_SHAPE`, `RESULT_TRUNCATED`, `RESULT_TOO_LARGE`, `UPSTREAM_ERROR`. Show them in the page.

Existing delegated Spaces that have no actions pause when you upgrade: viewers get `DELEGATION_OFF` with reason `actions_required` until the agent redeploys the Space with actions and you confirm again. See [the migration note](../integrations/spaces.md#migrating-an-existing-delegated-space).

The full format, limits and errors are in [Space actions](../integrations/spaces.md#space-actions).

## The SDK

```ts
workbench.call(integration: string, tool: string, args?: object): Promise<unknown>
workbench.action(name: string, params?: object): Promise<{ rows: object[] } | { result: object } | { ok: true }>
workbench.actions(): Promise<{ name: string, description: string, params: object, effect: string }[]>
workbench.me(): Promise<{ email: string }>
workbench.store.get(key): Promise<unknown | undefined>
workbench.store.set(key, value): Promise<void>
workbench.store.delete(key): Promise<void>
workbench.store.keys(): Promise<string[]>
workbench.video.open(url): Promise<{ opened: true }>
workbench.openLink(url, { newTab? }): Promise<{ opened: boolean }>
workbench.route.current: string
workbench.route.push(route): Promise<void>
workbench.route.replace(route): Promise<void>
workbench.route.title(text): Promise<void>
workbench.route.onChange(cb: (route: string) => void): () => void
workbench.route.syncHash(): () => void
workbench.room(namespace?): Room   // see Live presence and messages
```

`tool` is the fully-qualified name (`github_list_prs`) or its bare suffix (`list_prs`). The store is per viewer and per Space: at most 64 KiB per value and 256 KiB in total.

`action(name, params)` runs a declared [action](#actions-what-a-shared-space-may-do). `params` must be a plain object; the server rejects any param the action did not declare. A Space that has actions refuses `call` with `ACTIONS_ONLY`. `actions()` lists what the Space declares so the page can build its UI.

`video.open` asks the portal to play a video over the page (YouTube, Vimeo, Google Drive, Loom, or any https host an admin allowed for video and embeds); it rejects with `EMBED_NOT_ALLOWED` for a host that is not allowed. Use an image with a click handler as the thumbnail.

`route` keeps the screen the viewer is on in the portal address (`/s/<name>#/report/42`), so the address can be shared and Back and Forward move between screens. A page that already uses a hash router only needs `workbench.route.syncHash()`. See [Routing and shareable links](../integrations/spaces.md#routing-and-shareable-links).

`openLink` asks the portal to open another workbench page (same tab by default) or an outside https link (new tab, only for hosts an admin allowed for links, `LINK_NOT_ALLOWED` for any other). Allowed links open at once. Call it from a click handler: without a recent click the portal shows an **Open link** button instead, and the call resolves `{ opened: false }` if the viewer cancels it. See [Opening links](../integrations/spaces.md#opening-links).

Failures reject with a `WorkbenchError` that has `code`, `message`, `integration` and `tool`, plus `param` and `action` when the error names one. The codes are `TOOL_NOT_DECLARED`, `TOOL_UNAVAILABLE`, `NOT_CONNECTED`, `DENIED`, `INVALID_ARGS`, `EMBED_NOT_ALLOWED`, `LINK_NOT_ALLOWED`, `UPSTREAM_ERROR`, `RATE_LIMITED`, `UNAUTHENTICATED`, `CONSENT_REQUIRED`, `TOO_LARGE` and `TIMEOUT` (no answer within 120 seconds). Actions add `ACTIONS_ONLY`, `ACTION_DENIED`, `INVALID_PARAMS` (the message names the param), `REAUTH_REQUIRED`, `RESULT_SHAPE`, `RESULT_TRUNCATED` and `RESULT_TOO_LARGE`. Show them in the page: `NOT_CONNECTED` in particular is normal for a viewer who has not connected one of the integrations, and the shell already offers them a Connect link.

## Live presence and messages

A Space can show who else has it open right now and let their pages talk: cursors, "Ana is editing this card", a typing indicator, short chat lines. Deploy it with `room: true`. It is part of what viewers approve, so turning it on asks them again.

```ts
const room = workbench.room(namespace?: string)   // no argument: the whole Space
room.self          // { conn, peer, name, visible }
room.count         // viewers here who are hidden
room.peers         // the latest list, as onPresence gives it
room.ready         // Promise: resolves to the room once joined, rejects with the join error
room.onPresence(cb: (peers: { conn, peer, name, owner, self, state }[]) => void): () => void
room.onMessage(cb: (msg: { from: { conn, peer, name, owner }, data, seq, ts }) => void): () => void
room.onStatus(cb: (s: { state: "connecting" | "open" | "closed", reason?, gap? }) => void): () => void
room.setPresence(patch: object | null): Promise<void>
room.send(data: unknown): Promise<void>
room.leave(): Promise<void>
```

- **Presence** is your state as everyone else sees it: any plain JSON object of up to 1 KB. Keys merge at the top level (a nested object is replaced whole), a `null` value removes a key, and `setPresence(null)` clears it. Someone who opens the Space later gets the current presence of everyone at once, so it is the place for a cursor, the field being edited, or a draft.
- **Messages** are any JSON value of up to 4 KB, sent to everyone else in the room, not back to you. Nothing is stored: a message reaches whoever is connected at that moment. Keep data that must last in an action, and use a message to tell the others to reload.
- **Namespaces** keep rooms apart inside one Space. A page that shows one Google Drive document at a time joins `workbench.room("gdoc:" + fileId)`, so people on document X never see people on document Z. Up to 4 rooms per tab; `leave()` frees one.
- **Viewers are hidden until they choose otherwise.** A hidden viewer receives everything, is counted in `room.count`, and cannot `send` or `setPresence` (`NOT_VISIBLE`). The viewer turns on **Visible** in the portal bar above the Space and picks the name others see. The page cannot change it.
- `from` and the peer list carry the name the viewer chose, an id that is stable for that person in this Space (`peer`), and `owner` for the Space owner. They are set by the server; nothing in `state` or `data` can change them.

```js
const room = workbench.room("gdoc:" + fileId);
room.onPresence((peers) => drawCursors(peers.filter((p) => !p.self)));
room.onMessage(({ from, data }) => {
  if (data.type === "chat") addLine(from.name, data.text);   // textContent, never innerHTML
});
document.addEventListener("pointermove", (e) =>
  room.setPresence({ cursor: { x: e.clientX / innerWidth, y: e.clientY / innerHeight } }));
title.addEventListener("focus", () => room.setPresence({ field: "title" }));
title.addEventListener("input", () => room.setPresence({ draft: title.value.slice(0, 900) }));
title.addEventListener("blur", async () => {
  await workbench.action("save_title", { fileId, title: title.value });
  await room.setPresence({ field: null, draft: null });
  await room.send({ type: "saved", field: "title" });
});
```

Treat everything from other viewers as untrusted input. Any viewer can send any JSON, so render names, messages and presence with `textContent` (never `innerHTML`), and open links only with `workbench.openLink`.

A namespace keeps rooms apart; it does not protect what is in them. Anyone who can open the Space can join a namespace whose name they know. Put content in presence or messages only if everyone who can open the Space may see it.

It is a sense of working together, not a data path: updates are best effort. Under load the server drops old messages rather than queueing them, a reconnect does not replay what was missed (`onStatus` reports `gap: true`), and when rooms are unavailable the rest of the Space keeps working. Room errors: `ROOM_NOT_DECLARED`, `ROOM_UNAVAILABLE`, `ROOM_LIMIT` (a fifth room), `ROOM_FULL` (50 people, or 5 tabs of one person), `NOT_VISIBLE`, `INVALID_DATA`, `TOO_LARGE`, `RATE_LIMITED` (more than 10 messages a second) and `ACCESS_REVOKED`.

## Example: a PR timeline

The page lists open PRs from one GitHub repository (`github_list_prs`) and one Bitbucket repository (`bitbucket_list_prs`), newest first. Each source fails independently, so a viewer without Bitbucket still sees GitHub. The repositories are remembered per viewer in the store.

`index.html`:

```html
<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>PR timeline</title>
  <style>
    body { font: 14px system-ui, sans-serif; margin: 2rem; max-width: 52rem; }
    li { margin: .4rem 0; }
    .src { font-size: 12px; padding: 0 .4rem; border-radius: 4px; background: #eee; }
    .err { color: #a00; }
  </style>
  <script src="/s/_sdk/workbench.js"></script>
</head>
<body>
  <h1>Open pull requests</h1>
  <form id="repos">
    <input name="gh" placeholder="GitHub owner/repo, e.g. acme/demo-repo">
    <input name="bb" placeholder="Bitbucket workspace/repo, e.g. acme/demo-repo">
    <button>Show</button>
  </form>
  <p id="status"></p>
  <ul id="list"></ul>
  <script>
    const $ = (id) => document.getElementById(id);

    async function github(spec) {
      const [owner, repo] = spec.split("/");
      const rows = await workbench.call("github", "github_list_prs", { owner, repo, state: "open", perPage: 50 });
      return rows.map((p) => ({ src: "GitHub", title: `#${p.number} ${p.title}`, author: p.author, at: p.updated_at }));
    }

    async function bitbucket(spec) {
      const [workspace, repoSlug] = spec.split("/");
      const { prs } = await workbench.call("atlassian-bitbucket", "bitbucket_list_prs", { workspace, repoSlug, state: "OPEN", pagelen: 50 });
      return prs.map((p) => ({ src: "Bitbucket", title: `#${p.id} ${p.title}`, author: p.author, at: p.updated_on }));
    }

    async function load(repos) {
      $("status").textContent = "Loading...";
      const jobs = [];
      if (repos.gh) jobs.push(github(repos.gh));
      if (repos.bb) jobs.push(bitbucket(repos.bb));
      const results = await Promise.allSettled(jobs);
      const rows = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
      const errors = results.filter((r) => r.status === "rejected").map((r) => `${r.reason.integration}: ${r.reason.code}`);
      rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));
      $("list").replaceChildren(...rows.map((r) => {
        const li = document.createElement("li");
        li.innerHTML = `<span class="src"></span> <b></b> by <i></i>`;
        li.children[0].textContent = r.src;
        li.children[1].textContent = r.title;
        li.children[2].textContent = r.author ?? "unknown";
        return li;
      }));
      $("status").className = errors.length ? "err" : "";
      $("status").textContent = errors.length ? `Could not load: ${errors.join(", ")}` : `${rows.length} open`;
    }

    $("repos").addEventListener("submit", async (e) => {
      e.preventDefault();
      const repos = { gh: e.target.gh.value.trim(), bb: e.target.bb.value.trim() };
      await workbench.store.set("repos", repos);
      load(repos);
    });

    workbench.store.get("repos").then((repos) => {
      if (!repos) return;
      $("repos").gh.value = repos.gh ?? "";
      $("repos").bb.value = repos.bb ?? "";
      load(repos);
    });
  </script>
</body>
</html>
```

Text from the integrations goes in with `textContent`, never `innerHTML`: a PR title is untrusted input.

The form never submits anywhere (`form-action 'none'`); the handler calls `preventDefault()` and does the work in script.

## Deploy it

Ask your agent, or call the tool yourself:

```json
{ "executions": [ { "tool": "deploy_space", "arguments": {
  "name": "pr-timeline",
  "title": "PR timeline",
  "description": "Open PRs across GitHub and Bitbucket, as you.",
  "tools": ["github_list_prs", "bitbucket_list_prs"],
  "visibility": "org"
} } ] }
```

The result carries `uploadUrl`. Upload the directory holding `index.html`:

```bash
tar czf - -C ./pr-timeline . | curl --data-binary @- \
  -H 'Content-Type: application/gzip' <uploadUrl>
```

Open `url` from the result (`/s/pr-timeline` on the portal). Each viewer approves the two read tools once; neither is `destructive`, so no call asks again.

## Changing it

- Edit a file: `update_space` with `files: true`, then upload only the changed files. Unmentioned files stay.
- Add a tool: `update_space` with the new `tools` list. Every viewer is asked to approve again.
- Share with specific people: `update_space` with `visibility: "users"` and `users: ["dev@example.com"]`.
- Add or remove one person: `update_space` with `add_users: ["qa@example.com"]` or `remove_users: [...]`. Everyone else stays on the list; `users` would replace it.
- Without an agent: open the Space in the portal, then **Menu > Sharing** (owner only). Choose **Only me**, **Everyone signed in** or **Specific people**, add or remove email addresses, and save.

## Tips

- Use `Promise.allSettled` across integrations so one missing connection does not blank the page.
- Keep calls modest: each viewer gets 60 calls per minute per Space, tool calls and store calls together (`RATE_LIMITED` beyond that).
- Look up exact tool names and argument shapes with `search_tools` and `get_tool_schema` before writing the page; `get_tool_schema` also shows each tool's `effect`.
- `{{vault:...}}` references are refused in a Space's arguments.
