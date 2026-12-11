---
title: Google setup & scopes
description: Create the Google Cloud project, consent screen, and eight OAuth clients that the google-* plugins need.
---

Google ships as **eight separate plugins**, one per product. Each has its own manifest, its own scopes, its own OAuth client, and its own row in the connections table. A user who connects Gmail grants Gmail only. Drive stays unconnected until they connect it too.

That split is the point: one consent prompt per product, and no way for a Calendar tool to reach a user's mail. It does mean the operator setup is one Cloud project with several clients, rather than one client for everything.

| Plugin | Scopes |
|---|---|
| `google-gmail` | `https://www.googleapis.com/auth/gmail.modify` |
| `google-drive` | `https://www.googleapis.com/auth/drive` |
| `google-docs` | `https://www.googleapis.com/auth/documents`, `https://www.googleapis.com/auth/drive.file` |
| `google-sheets` | `https://www.googleapis.com/auth/spreadsheets`, `https://www.googleapis.com/auth/drive.file` |
| `google-slides` | `https://www.googleapis.com/auth/presentations`, `https://www.googleapis.com/auth/drive.file` |
| `google-calendar` | `https://www.googleapis.com/auth/calendar` |
| `google-gemini` | `https://www.googleapis.com/auth/generative-language.retriever` |
| `google-firebase-remote-config` | `https://www.googleapis.com/auth/cloud-platform` (see [Firebase Remote Config](#firebase-remote-config)) |

Per-plugin tool lists are on [Google tools](google-tools.md).

## The shared scope model

Each plugin asks for the narrowest scope that still lets its tools work. It adds `drive.file` where the product needs to create or find its own documents.

`drive.file` is per-file, not per-drive: it grants access only to files the app itself created or the user explicitly opened with it. That is why Docs, Sheets, and Slides can create documents and search for their own without holding the full `drive` scope. The `google-drive` plugin does hold full `drive`, because a general file manager has to see files it did not create.

`gmail.modify` covers reading, sending, drafting, and label changes, but not permanent deletion.

## Set up

> [!NOTE] The console steps are Google's UI, not this server's
> Menu names, labels, and page URLs below come from Google's console and change
> without notice. If what you see differs, follow [Google's own documentation](https://developers.google.com/identity/protocols/oauth2) — the values this server needs (the callback URL and the scopes in the tables
> below) are unaffected.

:::steps
### Create or pick a Cloud project

[console.cloud.google.com/projectcreate](https://console.cloud.google.com/projectcreate). One project can hold all eight clients.

### Enable one API per plugin you will ship

In the [API Library](https://console.cloud.google.com/apis/library), enable only what you need:

| Plugin | API |
|---|---|
| `google-gmail` | Gmail API |
| `google-drive` | Google Drive API |
| `google-docs` | Google Docs API |
| `google-sheets` | Google Sheets API |
| `google-slides` | Google Slides API |
| `google-calendar` | Google Calendar API |
| `google-gemini` | Generative Language API |
| `google-firebase-remote-config` | Firebase Remote Config API, Firebase Management API |

Fewer enabled APIs means a smaller verification surface later.

### Configure the consent screen

[console.cloud.google.com/auth/overview](https://console.cloud.google.com/auth/overview). Choose **Internal** if a Google Workspace org owns the project — no verification needed — or **External** otherwise.

Under **Scopes**, add every scope string from the table at the top of this page that belongs to a plugin you are enabling. One consent screen covers all eight clients.

Under **Test users**, add every Google account that will connect while the app is in Testing status. Without this they get `Error 403: access_denied`.

### Create the portal SSO client

Only if you are using Google for portal login. [console.cloud.google.com/auth/clients](https://console.cloud.google.com/auth/clients) → **Create Client** → **Web application**, with redirect URIs:

```
https://<your-workbench-host>/api/auth/google/callback
http://localhost:3000/api/auth/google/callback
```

This client is portal login only. Its credentials go in `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` and are never used by any `google-*` plugin.

### Create one client per plugin

Repeat **Create Client** → **Web application** for each plugin. Each gets only its own redirect URI:

| Plugin | Redirect URI |
|---|---|
| `google-gmail` | `https://<host>/api/auth/plugin/google-gmail/callback` |
| `google-drive` | `https://<host>/api/auth/plugin/google-drive/callback` |
| `google-docs` | `https://<host>/api/auth/plugin/google-docs/callback` |
| `google-sheets` | `https://<host>/api/auth/plugin/google-sheets/callback` |
| `google-slides` | `https://<host>/api/auth/plugin/google-slides/callback` |
| `google-calendar` | `https://<host>/api/auth/plugin/google-calendar/callback` |
| `google-gemini` | `https://<host>/api/auth/plugin/google-gemini/callback` |
| `google-firebase-remote-config` | `https://<host>/api/auth/plugin/google-firebase-remote-config/callback` |

Add the `http://localhost:3000` equivalent to the same client for local development.
:::

## Server configuration

One pair per plugin, named after the plugin:

```bash
GOOGLE_GMAIL_CLIENT_ID=...
GOOGLE_GMAIL_CLIENT_SECRET=...
GOOGLE_DRIVE_CLIENT_ID=...
GOOGLE_DRIVE_CLIENT_SECRET=...
GOOGLE_DOCS_CLIENT_ID=...
GOOGLE_DOCS_CLIENT_SECRET=...
GOOGLE_SHEETS_CLIENT_ID=...
GOOGLE_SHEETS_CLIENT_SECRET=...
GOOGLE_SLIDES_CLIENT_ID=...
GOOGLE_SLIDES_CLIENT_SECRET=...
GOOGLE_CALENDAR_CLIENT_ID=...
GOOGLE_CALENDAR_CLIENT_SECRET=...
GOOGLE_GEMINI_CLIENT_ID=...
GOOGLE_GEMINI_CLIENT_SECRET=...
GOOGLE_FIREBASE_REMOTE_CONFIG_CLIENT_ID=...
GOOGLE_FIREBASE_REMOTE_CONFIG_CLIENT_SECRET=...
```

> [!WARNING] `GOOGLE_CLIENT_ID` is not a fallback
> It configures portal SSO and nothing else. A `google-*` plugin with no `_CLIENT_ID` of its own shows as unconfigured in the portal. It will not connect, no matter what `GOOGLE_CLIENT_ID` is set to.

## Firebase Remote Config

`google-firebase-remote-config` asks for `cloud-platform`, because no narrower scope lets a person
grant an app Remote Config access (`firebase.remoteconfig` works for service
accounts only). That sounds broader than it is:

- **A scope adds no permission.** The token can do only what the person's own IAM
  roles allow. Someone whose only role is **Firebase Remote Config Viewer** connects,
  and the plugin can view Remote Config on the projects where they hold it, and
  nothing else: Google refuses every write tool for them. Nobody needs a new role or
  Cloud console access to use the plugin.
- **IAM decides who can write; the tools decide how.** Writes are on for everyone, and
  publishing needs **Firebase Remote Config Admin**. On top of that role, every write
  goes through a tool that checks it first (see [Writes](#writes)): it is based on a
  version the caller saw and sent with Google's `If-Match` guard, values that belong to
  a running experiment, rollout or personalization are left alone, and the result is
  validated locally and by Google before it is published. The manifest declares no curl
  proxy, so an agent cannot send a raw request that skips those checks. A person with
  an editor role still holds a token that could write if it leaked; it is stored
  encrypted like every other connection.
- **Google's consent screen** shows its fixed text for this scope ("See, edit,
  configure, and delete your Google Cloud data"), whatever the person's roles are.
- `cloud-platform` is a sensitive scope: an External app needs Google's verification
  to leave Testing; an Internal (Workspace) app does not. Workspace admins can restrict
  apps that request Cloud scopes and can set Google Cloud session length, which forces
  people to reconnect when it expires.
- **Give it an OAuth client of its own.** Google adds every scope a person has
  granted one client to each new token from that client (`include_granted_scopes`).
  If `google-firebase-remote-config` shares a client with Drive, Gmail or another Google plugin,
  that plugin's token carries `cloud-platform` too, and those plugins do have a curl
  proxy.

### Whose access each call uses

Every call, read or write, runs with the Google access of whoever connected, never
someone else's:

| Caller | Acts with | Limited by |
|---|---|---|
| A person, through their agent | their own connection | their IAM roles |
| A Space | each viewer's own connection | that viewer's IAM roles |
| An agent with its own Google account | the agent's connection | the roles that account holds |

- **Spaces never lend the owner's access.** All thirteen tools are `delegable: false`, so a
  Space with **Delegate my access** turned on refuses them (`403 TOOL_NOT_DELEGABLE`)
  and a delegated Space action cannot use them. A viewer sees, and can change, only
  the Remote Config their own account can.
- **Give an agent's Google account only Firebase Remote Config Viewer**, on the
  projects it needs, unless it is meant to publish. Its grant is `cloud-platform` like
  everyone else's, so its roles are the only thing that narrows it. An account holding
  just that role lists those projects and reads their Remote Config, is refused
  everywhere else (`403 ... GET_TEMPLATE`), and cannot publish. It cannot list
  experiments either: those belong to Firebase A/B Testing, so add **Firebase A/B
  Testing Viewer** if it needs them.

### Writes

What Google's API can change, and so what the plugin can:

| Can | Cannot (Firebase console only) |
|---|---|
| Parameters: add, change, delete, move between groups | Create or edit A/B tests, rollouts or personalizations |
| Conditions: add, change, reorder, delete | Change a value that a running experiment, rollout or personalization holds |
| Parameter group descriptions | |
| Publish a whole template, roll back to a version | |
| Delete an experiment or a rollout | |

A change is two calls:

1. **`google_firebase_rc_preview_update`** takes a list of edit operations
   (`set_parameter`, `delete_parameter`, `move_parameter`, `set_group`,
   `set_condition`, `delete_condition`), applies them to the live template in memory and
   returns the diff, every local error, Google's validate-only result and
   `baseVersion`, the live version it started from. It publishes nothing, so it is a
   read tool: an agent or a Space can be allowed to preview without being allowed to
   publish.
2. **`google_firebase_rc_update`** takes the same operations and that `baseVersion`. It
   reads the template again and refuses if the live version is no longer `baseVersion`
   ("preview again"), then validates and publishes once, with the read's ETag in
   `If-Match`. If someone publishes between that read and the publish, Google refuses it
   and the error says to preview again. (Google does not always say so itself: when the
   two changes collide, for example both add the same key, it reports the collision.
   The tool then reads the version again and says the template moved.) All operations
   in one call make one version.

The same rules hold for the other writes:

- **Never forced.** `google_firebase_rc_publish_template` needs `baseVersion` too.
  `google_firebase_rc_rollback` needs `expectedCurrentVersion`: Google's rollback is
  a forced update, so that check is the only thing between a rollback and someone's
  newer publish.
- **Running tests are left alone.** An update, a whole-template publish or a rollback
  that would change or remove a value held by an experiment, rollout or
  personalization is refused, with the parameter named. Change those in the Firebase
  console.
- **Checked before Google sees it.** Values must match the parameter's `valueType`
  (`NUMBER` a finite number, `BOOLEAN` `true` or `false`, `JSON` parseable), every
  conditional value must name an existing condition, a condition still in use cannot
  be deleted, and Google's limits hold (3,000 parameters, 2,000 conditions, keys up to
  256 characters starting with a letter or `_`, names and descriptions up to 256,
  1,000,000 characters of values). Then Google's own validate-only check runs.
- **Marked as ours.** Every version published through workbench carries the
  description `workbench: <the caller's description>`, so the version history shows
  where it came from.
- Conditions are evaluated in order and the first match wins, so `set_condition` takes
  a `position`, and the preview reports a reorder.

**To stay read-only, grant Firebase Remote Config Viewer, not Admin.** The plugin has no
switch of its own for this: the role is the gate, and a Viewer gets a `403` from every
write tool. A Viewer can still preview: the diff and the local checks come back, and
Google's validate-only check reports the missing permission. Experiments are A/B
Testing's: listing them needs Firebase A/B Testing Viewer, deleting them A/B Testing
Admin.

> [!WARNING] Config as code wins
> Where a repository or a pipeline owns Remote Config and publishes it, a change
> published through workbench is overwritten by the next pipeline run. Keep people and
> agents on Firebase Remote Config Viewer there, and change Remote Config through the
> repository.

## Connect

Portal: Connections → **Connect** on each Google card you want. Google lists only that plugin's scopes on the consent screen. Grants are independent — connecting Gmail does not connect Drive.

Agent:

```
connect({ integration: "google-gmail" })
wait_for_connection({ connectionId })
```

The server adds `access_type=offline`, `prompt=consent`, and `include_granted_scopes=true` to every `google-*` authorize request, so each connection comes back with a refresh token.

## Notes and gotchas

Google classes several of these scopes as sensitive or restricted, the Gmail and Drive ones especially. An External app publishing to Production therefore goes through Google's verification process. An app whose scopes are restricted has additional requirements on top. Google defines what that process demands, and it changes over time. Check [Google's OAuth verification documentation](https://support.google.com/cloud/answer/13463073) before you plan around it. An Internal Workspace app does not go through it.

`Error 400: redirect_uri_mismatch` means the URI registered on the client and the one the server sends are not the same string. Register exactly what this server builds — scheme, host, port, and path all matter, and `/api/auth/plugin/google-gmail/callback` is not the same as the portal's own `/api/auth/google/callback`.

`invalid_grant` on refresh means Google no longer honours the stored refresh token — a revoked grant at [myaccount.google.com/permissions](https://myaccount.google.com/permissions) is the common cause. Whatever the reason, the fix from this server's side is the same: the user reconnects.

Adding a scope to a manifest does not upgrade an existing grant. Add it to the consent screen as well, then have each user reconnect.

Quotas are set per API by Google, not by this server, and are visible in the Cloud Console under APIs → Quotas. For the Gemini plugin specifically, see [the Gemini API rate-limit documentation](https://ai.google.dev/gemini-api/docs/rate-limits).
