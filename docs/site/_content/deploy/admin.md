---
title: Admin page
description: Naming admins with ADMIN_EMAILS, what the gate accepts, and what an admin can see.
---

The portal has an **Admin** item in the sidebar, shown only to admins. It is the
same portal, not a separate app.

## Naming admins

Set `ADMIN_EMAILS` to a comma-separated list and restart:

```bash
ADMIN_EMAILS=admin@example.com,ops@example.com
```

Matching is case-insensitive and ignores surrounding spaces. Empty, the default,
means nobody is admin. There is no in-app promote or demote: the env var is the
only source, so access is revoked by removing the email and restarting.

## What the gate accepts

`/api/admin/*` accepts the **portal session only**. An API key, including an
admin's own MCP key, gets `401`, so an agent never acts as admin. A signed-in
user who is not on the list gets `403`.

The email is read from the stored user record, not from the session token, and
both SSO providers reject an unverified email, so an unverified address cannot
reach the allowlist.

## What the Overview shows

Every section is its own tab with its own URL (`/admin`, `/admin/activity`, `/admin/connections`, `/admin/custom-apps`, `/admin/profiles`, `/admin/vault`, `/admin/files`, `/admin/spaces`, `/admin/users`, `/admin/config`), so the browser's back button moves between them. Each tab loads only when you open it, so nothing walks the profiles or the workspace on disk until you ask. They are read-only and fail independently.

The **Overview** tab holds:

- **Headline numbers:** tool calls and error rate over the last 24 hours (with the change against the 24 hours before), users active in the last 7 days, connections that need a reconnect, and disabled users. Usage figures need the database among the audit destinations (`AUDIT_LOG_DEST` default `db`, or `db,kafka`); with `stdout` alone they show a dash and say why, while the user and connection counts still show.
- **Top tools:** the most-called tools over 7 days with error counts and average time.
- **Recent failures:** the last five failed calls, with the error text, linking to Activity.
- **Instance:** version, database backend, cluster mode, audit-log destination, user count and the number of allowlisted admins (a number, never the list; it counts allowlist entries, whether or not they have signed in).
- **Activity:** every user's tool calls, newest first, with the user's email. Filter by app, errors only, or a user's email. An unrecognised `status` filter is refused with a 400 rather than ignored. Shows tool names and error text, never arguments. It also shows `curl_session` mints (`CURL_SESSION`) and proxied curl requests (`CURL_REQUEST`, method and path only). With `AUDIT_LOG_DEST=stdout` alone the events are not in the database, and the card says so. With `kafka` listed the rows are written by the Kafka consumer, so they appear once it has stored them. Under each email: how the call authenticated (API key, OAuth with the client's name, Portal, Curl token) and the source IP; hover for the user agent. With `AUDIT_PAYLOAD` on, a call with captured arguments or result has a **Details** button showing them (pretty-printed, or marked truncated with the full size); every open is itself recorded in the audit log.
- **Connections:** connected users per integration. "Needs reconnect" counts connections whose access token has expired and which have no refresh token; the server does not record refresh failures, so a connection that merely failed to refresh is not counted.
- **Custom apps:** every user's custom apps with owner and URL. Credentials are never shown.
- **Browser profiles:** disk used per user and whether the profile is live. "Live" means a use-marker file moved in the last hour. Workers and pods that share a profiles volume all show up here.
- **Vault:** counts only. Secrets stored, users holding any, secrets unused for 90 days, pending one-time links, and the users holding the most. No secret name or value is ever returned.
- **Files:** the agent file workspace. Disk used, file count, the age of the oldest file (older than `WORKSPACE_TTL_HOURS` means the reaper is not running), and the largest users and files by size. No file name or content is ever returned.

- **Spaces:** every Space, newest updated first, as a card with title and name, owner email, audience (Only me, Specific people with the count, or Everyone signed in), last updated, the description clamped to two lines, the like count and how many people opened it in the last 30 days. Expanding a card lists who opened it and when they last did (the owner's own opens are excluded). The list is paged and has a search box (name prefix or title). It is read only: no delete, edit or open from here. Each opener list is capped at 50 people per Space; the count stays the true number.

## Managing users

The **Users** tab lists every user with their connection and custom-app counts, last activity, whether they have an API key, and their status. The search box filters by email as you type (case-insensitive, matching anywhere in the address), and the view switch shows active and disabled users, pending sign-ups, or all. Both are kept in the address (`/admin/users?q=...&show=...`), so a link or a reload keeps them. The list is capped at 500 users, and search covers only those; the tab says so when the list was cut off.

Click a row, or the email in it, to open that person's page at `/admin/users/<id>`. The **Users** link at the top of the page goes back to the list with the same search and view.

### One user's page

The header shows the email, the status, when they joined and when they were last active, and holds the account actions:

- **Approve** (a pending sign-up) or **Enable** (a disabled user) activates the account, with no confirmation. Approving closes the open request in **Approvals**.
- **Disable** signs the user out of the portal and stops every credential: their API key, OAuth logins and refresh tokens, and new SSO sign-ins. Their connections, vault and files are kept, so **Enable** restores the account. Disabling asks for confirmation.
- **Revoke API key** clears the user's API key; agents using it stop working until they create a new one. It asks for confirmation and is offered only when the user has a key.
- You cannot disable yourself or any email on `ADMIN_EMAILS`. Admins are managed by that variable, not here, and this also stops an admin locking everyone out.
- Every action is written to the audit log with your account as the actor.

Six sub-tabs sit under the header, each with its own address:

| Tab | Shows |
|---|---|
| **Overview** | Counts (connections, custom apps, Spaces owned, delegated Spaces, API key) and the account: id, email, sign-in provider (Google or Keycloak, when known), joined, last active and the last identity sync |
| **Permissions** | The per-capability choices described [below](#per-user-permissions) |
| **Identity** | Their groups and attributes, described under [Identity: groups and attributes](#identity-groups-and-attributes) |
| **Activity** | The tool calls made by this user, with the same filters as the instance Activity tab except the user filter. The second column is **Origin** (where the request came from) in place of the user |
| **Connections** | One row per connection with its app, **Connected** or **Needs reconnect**, and the date. It never shows the remote account's name, label or id, and nothing from the tokens or cookies. Custom apps that connect with OAuth show a **Custom app** chip |
| **Spaces** | The Spaces they own, newest first, with who can open each one and whether delegated access is on or paused. A title opens the Space. The list stops at 200 and says so |

A tab that cannot be loaded shows an error with **Try again**, never an empty list. "Needs reconnect" uses the same rule as the Connections overview card: the access token has expired and there is no refresh token to renew it.

### Per-user permissions

The **Permissions** tab on a user's page holds their per-user permissions. Each capability shows its default and offers two choices: the opposite of the default (**Allow** for a capability that is off by default) or **Default**. When an admin set it, the row says who and when ("Granted by admin@example.com, 26 Nov").

| Capability | Default | What it allows |
|---|---|---|
| Add and use custom apps | off | The user can connect their own MCP servers as custom apps. A user without it cannot add or update custom apps, and agents stop seeing the tools of any custom apps they already have (the apps themselves are kept) |
| Delegate access in Spaces | off | The user can turn on [delegated access](../integrations/spaces.md#delegated-access) for their shared Spaces, so viewers run its tools with this user's connections |

Users created after this permission shipped start without **Add and use custom apps**; an admin allows it per user. On first start after the upgrade, the old Config setting "Who can add custom apps" is converted once: with everyone allowed (also the old default, when it was never set), every existing user is granted the permission; with selected users, each listed user that still exists; with no one, nobody. Those rows show as granted by `system`. A `custom_apps_policy_migrated` marker in `instance_settings` stops it running again, and the old setting is then ignored.

Setting **Delegate access in Spaces** back to Default while the user has Spaces using it asks first ("dev@example.com has 2 Spaces using delegated access. They will stop working for viewers until it is allowed again."). Their Spaces keep the setting: viewers get **Shared access is off**, and allowing it again resumes them. The permission is read on every call, so a change applies at once.

The same, over the admin API (portal session of an admin only, like every `/api/admin/*` route):

| Method and path | Purpose |
|---|---|
| `GET /api/admin/users/:id/permissions` | `{ permissions: [{ capability, label, description, default, effect, source, grantedBy, grantedByEmail, grantedAt }], delegatedSpaces }`; `source` is `rule` or `default`, `grantedAt` Unix seconds |
| `PUT /api/admin/users/:id/permissions/:capability` | Body `{ effect }`. Only the opposite of the default is accepted (400 `invalid_effect` otherwise) |
| `DELETE /api/admin/users/:id/permissions/:capability` | Back to the default |

An unknown capability is 400 `unknown_capability`, an unknown user 404 `user_not_found`. Each change is audited as `ADMIN_PERMISSION_SET` or `ADMIN_PERMISSION_CLEAR` with your account as the actor.

The per-user page reads three more routes (portal session of an admin only; read-only, nothing is audited; an unknown user is 404 `user_not_found`):

| Method and path | Purpose |
|---|---|
| `GET /api/admin/users/:id` | The same fields as a row of `GET /api/admin/users` (`id`, `email`, `created_at`, `disabled_at`, `status`, `has_api_key`, `connection_count`, `custom_app_count`, `last_activity`) plus `spaces_owned`, `delegated_spaces` (Spaces with delegated access on, paused ones included), `provider` (`google`, `keycloak` or `null`; Keycloak wins when both are linked, and the subject id is never returned) and `identity_synced_at` (epoch milliseconds or `null`) |
| `GET /api/admin/users/:id/connections` | `{ connections: [{ integration, integration_name, kind, status, connected_at }] }`; `kind` is `integration` or `custom_app`, `status` is `connected` or `needs_reconnect`, `connected_at` Unix seconds, sorted by app name. One row per stored connection (several for one app with multiple accounts); no labels, remote ids, scopes, expiry or custom-app URLs. Custom apps that connect with OAuth are listed (`integration` is `custom:<id>`); a custom app that uses static headers keeps its key on the app and has no connection, so it is only in `custom_app_count` |
| `GET /api/admin/users/:id/spaces` | `{ spaces: [{ name, title, visibility, delegate_access, delegation_suspended, updated_at }], truncated }` for the Spaces the user owns, newest first, at most 200 (`truncated` is true when there are more); `delegate_access` is the stored setting, `delegation_suspended` true when delegated access is on but not in effect now (owner disabled, permission not granted, no actions, tools or actions changed since confirmation, or a pinned account changed), `updated_at` epoch milliseconds |

On the Approvals list, `GET /api/admin/approvals` items now carry `requester_id`, so a row can link to the user's page.

## Identity: groups and attributes

[Space actions](../integrations/spaces.md#space-actions) decide who may do what from the viewer's identity. Besides their `id`, `email` and `domain`, a viewer has **groups** and **attributes**. They come from the identity provider at sign-in and from admins, and every value is labelled with where it came from. The server builds the identity per call and never sends it to a Space page. Nothing here can be set by an agent: the admin routes accept the portal session only, like the rest of `/api/admin/*`, and every write is audited.

### Declaring attributes

An attribute must be declared before it can be set, synced or referenced by an action. Open **Admin > Identity** and choose **Add attribute**:

| Field | Meaning |
|---|---|
| Key | `[a-z][a-z0-9_]{0,39}` |
| Label | Shown in the admin page |
| Type | `string` (Text) or `string[]` (List) |
| Allowed values | Optional. A value outside the list is rejected when an admin sets it and dropped on sync |
| Provider claim | Optional dot path into the ID token, for example `department` or `resource_access.app.roles`. When set, the attribute is synced at each Keycloak sign-in |

Suggested keys follow OIDC and SCIM: `department`, `division`, `organization`, `cost_center`, `employee_number`, and per-integration ids such as `jira_account_id`, `slack_user_id` and `github_login`. An id attribute is what lets an action place "the viewer's own" account in a query, because a display name in a tool result is not an identity.

Changing an attribute's type is refused (409 `ATTRIBUTE_TYPE_LOCKED`) while any user holds a value for it. Deleting one is refused (409 `ATTRIBUTE_IN_USE`, with the Spaces named) while any Space action references it; otherwise it also removes every stored value.

### Provider sync from Keycloak

At each Keycloak sign-in, in one transaction, the server replaces that user's provider rows from the verified ID token:

- **Groups** come from the claim named by `KEYCLOAK_GROUPS_CLAIM` (default `groups`), a list of strings. A leading `/` is stripped (Keycloak group paths look like `/sales`), non-string entries are ignored, and a name must be 1 to 128 characters without control characters. A dot path reaches a nested claim.
- **Attributes**: each declared attribute that has a provider claim and a present, well-typed value in the token is stored. A single string for a list attribute counts as a one-element list. A value that fails the attribute's rules is skipped.
- An **absent claim means removed**: if the token no longer carries a group or attribute, it disappears at the next sign-in.
- The user's `identity_synced_at` is set to now. A failed sync is logged and does not block the sign-in; the old rows and the old timestamp stay, so the freshness check still holds.

**Google sign-in syncs nothing in this version.** A user who signs in with Google has no provider groups or attributes. Admins can still set values by hand (below).

What a Keycloak admin must configure on the workbench client, so the claims reach the ID token:

1. A **Group Membership** mapper (mapper type "Group Membership", token claim name equal to `KEYCLOAK_GROUPS_CLAIM`, "Add to ID token" on). Turn "Full group path" off if you want `sales` rather than `/sales`; both work, as the leading `/` is stripped.
2. A **User Attribute** mapper for each attribute you declared with a provider claim: user attribute `department`, token claim name `department` (the same string as the attribute's provider claim), claim JSON type String, "Add to ID token" on. For a list attribute, turn "Multivalued" on.
3. Check that the claim is in the **ID token**, not only the access token or the user info: the server reads the ID token. Keycloak's client scope evaluator (Client scopes, Evaluate) shows exactly what a token for a user will hold.

See [Portal SSO](portal-sso.md) for the client itself.

### Setting values by hand

On **Admin > Users**, the **Identity** tab of a user's page shows their groups and attributes with a source label. Provider values are read only. Admin values are editable: a list of groups and a value for each declared attribute. Saving replaces that user's admin-sourced groups and attributes.

An admin value wins over a provider value for the same attribute. Groups never merge: a provider group is `idp:sales`, an admin group is `wb:sales`, and an action compares against the prefix it means. Admin values are read on every call, so a change or a removal applies on the person's next call, with no sign-in needed.

### Freshness

Provider-sourced values are as old as the person's last sign-in. When an action reads `groups` or any attribute, and the viewer has been synced, a sync older than `IDENTITY_MAX_AGE_HOURS` (default 24, the session lifetime) fails the call with `REAUTH_REQUIRED` (401), and the page should ask the person to sign in again. `0` turns the check off. A viewer who was never synced (no Keycloak sign-in) is not stale: only admin values exist, and those are always current. An action that reads only `id`, `email` or `domain` is never affected.

### Admin API

Portal session of an admin only.

| Method and path | Purpose |
|---|---|
| `GET /api/admin/identity/attributes` | `{ attributes: [{ key, label, type, allowed_values, idp_claim, created_by, created_at }] }` |
| `PUT /api/admin/identity/attributes/:key` | Declare or change one: `{ label, type, allowed_values?, idp_claim? }`. 400 `invalid_key`, `invalid_label`, `invalid_type`, `invalid_allowed_values` or `invalid_idp_claim`; 409 `ATTRIBUTE_TYPE_LOCKED`. Audited as `ADMIN_IDENTITY_ATTR_SET` |
| `DELETE /api/admin/identity/attributes/:key` | Remove it and its values. 404 `attribute_not_found`; 409 `ATTRIBUTE_IN_USE` with `spaces`. Audited as `ADMIN_IDENTITY_ATTR_DELETE` |
| `GET /api/admin/users/:id/identity` | `{ groups: [{ name, source }], attributes: [{ key, value, source }], definitions, synced_at }`; `source` is `idp` or `admin`, `synced_at` epoch milliseconds or `null` |
| `PUT /api/admin/users/:id/identity` | Replace the user's admin groups and attributes: `{ groups?: string[], attributes?: { <key>: string \| string[] } }`. Nothing is written unless every entry is valid: 400 `invalid_body`, `invalid_group`, `unknown_attribute` or `invalid_attribute_value` (with `key`). An empty list clears a list attribute. Audited as `ADMIN_IDENTITY_SET` |

An unknown user is 404 `user_not_found`.

## Approving new accounts

By default anyone who can sign in gets an account at once. Set
`REQUIRE_SIGNUP_APPROVAL=true` (and restart) to hold new accounts instead: a
first-time sign-in creates the account as **pending**, and the person sees
"waiting for an admin to approve" on the login page. A pending account cannot use
the portal, an API key, an agent connection or any OAuth grant.

Pending accounts appear under **Admin, Approvals** with a count. **Approve**
activates the account; **Reject** keeps it blocked and can carry a note. A
rejected person can ask again 24 hours after their last request. **Disable** on
the Users tab is the permanent no. Approving from the user's page (the **Approve**
button in its header, reached from the Users tab or by clicking the email in
**Approvals**) does the same thing.

Admins (anyone on `ADMIN_EMAILS`) are never held, so there is always someone who
can approve. Turning the setting on does not change existing accounts.

## Slack notifications

Workbench can tell people in Slack when an approval needs them or when one they
asked for is settled. One Slack bot, installed once for the whole instance, sends
direct messages and, if you set one, posts to an admin channel. Each message
carries a button that opens the right page of the portal, where the decision is
made; nothing is approved from Slack.

| Event | Who gets a message |
|---|---|
| A new sign-up is waiting for approval | Every admin on `ADMIN_EMAILS` (direct message), plus the admin channel when set. Links to **Admin, Approvals** |
| Someone asks for access to a Space | The Space's owner (direct message). Links to Spaces |
| An account is approved (under **Admin, Approvals**, or by enabling a pending user on the **Users** tab) | The new user (direct message), with a sign-in link |
| An account is rejected | Nobody |
| Space access is granted or declined | The person who asked (direct message), with a link |
| A request is cancelled, closed automatically or no longer needed | Nobody |

The person who made a decision is never sent a message about it, and disabled or
pending accounts get no direct messages, with two exceptions: the new user of an
approved account (active by then), and an admin on `ADMIN_EMAILS` whose own
account is still pending (released at their next sign-in), who is still told
about new sign-ups. A request that was decided or cancelled before its
notification went out sends nothing.

### Setting it up

1. Create a Slack app in your workspace (api.slack.com, **Create New App**, from
   scratch).
2. Under **OAuth & Permissions**, add these **Bot Token Scopes**: `chat:write`,
   `users:read` and `users:read.email`.
3. Install the app to the workspace and copy the **Bot User OAuth Token**, which
   starts with `xoxb-`. Set it as `SLACK_NOTIFY_BOT_TOKEN`.
4. Optional: to also post new sign-ups to a channel, invite the bot to that
   channel (`/invite @<app name>`) and set `SLACK_NOTIFY_ADMIN_CHANNEL` to the
   channel id (such as `C0123ABCD`, shown at the bottom of the channel's details).
   A channel the bot is not in gets nothing.
5. Restart. Links in the messages use `PORTAL_URL`, so make sure it is the address
   people open the portal at.

Without a token the feature is off. Each server process logs whether
notifications are on once at boot, so with `CLUSTER_ENABLED` there is one such
line per worker. There is no admin page setting, test button or per-event
switch.

### Who is found in Slack

Recipients are matched by their Workbench email against the email on Slack
accounts in the workspace. Someone with no Slack account under that email (a
different address, or not in the workspace) is skipped, and a lookup that finds
nobody is not retried for an hour. Found accounts are remembered for an hour
too. This lookup cache is per process, so each worker or pod looks a person up
on its own.

### What is never sent

- The message a person adds to a request. It is typed
  by the requester and could carry mentions or disguised links, so the
  notification only links to the portal, where it can be read.
- Notes an approver adds to a decision.
- Anything to a person whose sign-up was rejected: the bot never confirms to a
  stranger that they were reviewed.

The bot token is never logged; errors from Slack are logged by their error code
only.

### Delivery is best effort

Notifications wait in an in-memory queue in each server process and are sent in
the background, so a request never waits on Slack. Sends go out one at a time,
so a burst (many sign-ups at once) can take a while to drain. A Slack rate limit
is waited out once per message; temporary Slack errors are retried up to three
times; permanent ones (a revoked token, a channel the bot is not in) are not. A restart loses whatever is still queued, and past
`NOTIFY_QUEUE_MAX` new notifications are dropped. Only the ping is lost: the
request itself is stored and always shows in the portal, so check **Admin,
Approvals** (or the Space) rather than relying on Slack alone.

`workbench_notifications_total{channel,event,result}` counts, per channel:
`sent` and `skipped` (no Slack account for that email, or no admin channel set)
once per recipient; `failed` once per recipient whose message could not be
sent, and once per event whose recipients could not be worked out; `dropped`
once per event refused because the queue was full. What is still queued at
shutdown is not counted; the server logs how many were left. Next to it,
`workbench_notifications_queue_depth` is the number of events waiting.

## Instance config

The **Config** tab holds four instance-wide settings:

- **Integrations:** turn an integration off for every user. It disappears from tool search, schema lookup and execution, the REST endpoint and the connect flow. Existing connections are kept, and turning it back on restores everything.
- **Browser blocked domains:** domains that agent browser tabs may not load, one per line. A plain entry also blocks its subdomains; a `*.example.com` entry blocks only the subdomains, not `example.com` itself. A second list holds **exceptions**: hosts to allow even though a block entry matches. The more specific entry wins and an exception wins a tie, so block `*.prod.example.com` plus exception `x.prod.example.com` allows only `x.prod.example.com` (and its subdomains) among the prod hosts. Entries in both lists are normalised (lowercased, a trailing dot dropped, a pasted URL reduced to its host, international names to punycode), and an entry that is not a hostname or IP rejects the save and is named in the error. Every HTTP(S) request is checked, not just navigations; WebSocket connections are not. See [Browser](../integrations/browser.md).
- **Space trusted origins:** the outside hosts that Spaces may load from. A Space page normally loads nothing from outside the workbench; this list is the one place an admin opens a host, for every Space at once. Each host is an https origin, or an origin with a path prefix such as `https://cdn.example.com/chart.js@4.4.1/`; wildcards, credentials, query strings and fragments are rejected. Mark what each host is allowed for:
  - **Video and embeds** lets a Space show a video from that host. The Space asks the portal to play a link (for example a YouTube, Vimeo, Google Drive or Loom link), and the portal plays it in its own player, outside the Space, only when the host is on this list. The viewer sees the host name and presses Play first, so nothing loads from the host until they do. Nothing from these hosts ever loads inside the Space itself.
  - **Images, media, fonts** lets a Space load pictures, audio, video and fonts from that host.
  - **Styles and scripts** lets that host run code and apply styles inside every Space. Allow it only for a vetted CDN, pinned to a versioned path. Adding a host with this use, and turning it on for an existing host, asks for a confirmation.
  - **Links** lets a Space open a page on that host for the viewer. The portal opens it in a new tab, without telling the site which page the viewer came from and with no access back to the portal. A Space cannot open outside hosts that are not on this list, so only list hosts you are happy for a Space to send people (and whatever it puts in the URL) to. If the browser needs a click before it opens a tab, the portal shows the host and the full address with an Open link button. Nothing from these hosts loads inside the Space. Links to other workbench pages, including other Spaces, need no entry. Adding a host for links, or turning it on, needs no confirmation.

  Every change saves at once, and each add, removal and change of use is recorded in the audit log. Removing a host (which also asks for a confirmation) takes effect on each Space's next load; a Space that is already open keeps what it loaded until it is reopened. A listed host can see the IP address of anyone who opens a Space that loads from it. Network requests from a Space (fetch, XHR, WebSocket) are never allowed, whatever the list says.
- **Session transfer:** whether cookie app pages show the session export and import section, for moving a captured login to another workbench (see [Moving a session between deployments](../guides/browser-sessions.md#moving-a-session-between-deployments)). Off by default; when on, it sits in a collapsed **Advanced** section at the bottom of the app page. It only hides the portal section: the export and import HTTP routes work either way. The change is recorded in the audit log. Other workers and pods pick it up within `INSTANCE_SETTINGS_POLL_SECONDS`, and people see it on their next page load.

Changes apply at once in the process that handled the request. Other workers and pods pick them up within `INSTANCE_SETTINGS_POLL_SECONDS` (default 5), so allow that long before assuming a change is everywhere. OAuth client secrets are not editable here; they stay in environment variables.

> [!WARNING] The allowlist is a trust boundary
> The Overview shows every user's tool-call metadata (app, tool, error text, never
> arguments) and which users have which integrations connected, and the other tabs
> disable accounts and turn integrations off for everyone. List only people you
> would trust with that.
