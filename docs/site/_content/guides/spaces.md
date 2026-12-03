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
- Declare every tool the page calls in `deploy_space`'s `tools`. Anything else is refused with `TOOL_NOT_DECLARED`.
- Expect the viewer to approve the tool list once, and to confirm every call whose tool is set to **Ask first**: `destructive` tools by default, any `write` tool if the viewer chooses. A denied call rejects with `DENIED`. See [Always allow and Ask first](#always-allow-and-ask-first).
- Calls use the viewer's connections, unless you turn on [delegated access](../integrations/spaces.md#delegated-access) in the portal: then they use yours. Render `DELEGATION_OFF` and `TOOL_NOT_DELEGABLE` errors in the page like any other.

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

## The SDK

```ts
workbench.call(integration: string, tool: string, args?: object): Promise<unknown>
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
```

`tool` is the fully-qualified name (`github_list_prs`) or its bare suffix (`list_prs`). The store is per viewer and per Space: at most 64 KiB per value and 256 KiB in total.

`video.open` asks the portal to play a video over the page (YouTube, Vimeo, Google Drive, Loom, or any https host an admin allowed for video and embeds); it rejects with `EMBED_NOT_ALLOWED` for a host that is not allowed. Use an image with a click handler as the thumbnail.

`route` keeps the screen the viewer is on in the portal address (`/s/<name>#/report/42`), so the address can be shared and Back and Forward move between screens. A page that already uses a hash router only needs `workbench.route.syncHash()`. See [Routing and shareable links](../integrations/spaces.md#routing-and-shareable-links).

`openLink` asks the portal to open another workbench page (same tab by default) or an outside https link (new tab, only for hosts an admin allowed for links, `LINK_NOT_ALLOWED` for any other). Allowed links open at once. Call it from a click handler: without a recent click the portal shows an **Open link** button instead, and the call resolves `{ opened: false }` if the viewer cancels it. See [Opening links](../integrations/spaces.md#opening-links).

Failures reject with a `WorkbenchError` that has `code`, `message`, `integration` and `tool`. The codes are `TOOL_NOT_DECLARED`, `TOOL_UNAVAILABLE`, `NOT_CONNECTED`, `DENIED`, `INVALID_ARGS`, `EMBED_NOT_ALLOWED`, `LINK_NOT_ALLOWED`, `UPSTREAM_ERROR`, `RATE_LIMITED`, `UNAUTHENTICATED`, `CONSENT_REQUIRED`, `TOO_LARGE` and `TIMEOUT` (no answer within 120 seconds). Show them in the page: `NOT_CONNECTED` in particular is normal for a viewer who has not connected one of the integrations, and the shell already offers them a Connect link.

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
