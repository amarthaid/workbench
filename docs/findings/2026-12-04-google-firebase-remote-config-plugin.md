# google-firebase-remote-config: the name prefix, and why Remote Config read needs `cloud-platform`

**Date:** 2026-12-04

`google-firebase-remote-config` reads Firebase Remote Config: the live template or any past version,
the version history, and a diff between two versions, plus a project list to find
project IDs. It runs as the connected user, like every other plugin. Four things about
it were not obvious from the manifest format alone.

## 1. A Google plugin must be named `google-*`, or it loses its refresh token

`plugin-oauth.ts` decides Google behaviour by the integration's name, not by its
`authorizationUrl`:

- `providerExtraParams()` adds `access_type=offline`, `prompt=consent` and
  `include_granted_scopes=true` only when the name starts with `google-`. Without
  `access_type=offline` Google returns no refresh token, so the connection dies when
  the first access token expires (about an hour).
- With `MULTI_ACCOUNT_ENABLED`, the same prefix check adds the `userinfo.email`
  scope that `identify()` needs to tell two Google accounts apart.

So a plugin named `firebase` would connect, work for an hour, and then report
`NOT_CONNECTED`. The plugin is `google-firebase-remote-config` for that reason, and the env vars
follow from the name: `GOOGLE_FIREBASE_REMOTE_CONFIG_CLIENT_ID` / `_SECRET`.

## 2. A person cannot grant Remote Config read without `cloud-platform`

The REST reference lists exactly two scopes for `projects.getRemoteConfig` and
`projects.remoteConfig.listVersions`: `firebase.remoteconfig` and `cloud-platform`.
Tested against a real consent flow and a real project:

| Scopes granted | Firebase projects | Remote Config |
|---|---|---|
| `firebase.readonly` + `firebase.remoteconfig` | - | Google refuses the authorize request: `Error 400: invalid_scope`, "Some requested scopes cannot be shown" |
| `firebase.readonly` | works | `403 PERMISSION_DENIED`, "Request had insufficient authentication scopes" |
| + `cloud-platform.read-only` | works | same 403 |
| + `firebase` | works | same 403 |
| `cloud-platform` (alone) | works | works |

`firebase.remoteconfig` is usable by service accounts only, which is how Firebase's
own Remote Config automation docs use it; the Cloud console's consent-screen editor
calls it "invalid" when pasted. A REST reference lists the scopes an API *accepts*,
not the ones a person can *grant*. So the plugin asks for `cloud-platform`, the scope
the Firebase CLI requests too.

## 3. `cloud-platform` is a ceiling, the person's roles are the limit

A scope adds no permission: the token can do only what the person's IAM roles allow.
Tested with an account whose only role on the project was **Firebase Remote Config
Viewer**, granted `cloud-platform`:

- `list_projects` worked and listed only that project (not another project owned by
  the same tester), so a Remote-Config-only role is enough to find the project ID;
- versions, filtered reads, past versions and diffs all worked;
- Remote Config of a project where it had no role failed with
  `403 ... User does not have the following permission: GET_TEMPLATE`.

So nobody needs a new role or Cloud console access to use the plugin: it reuses the
Firebase roles people already have. What `cloud-platform` does widen is what a stolen
token could do for someone with broad roles (an editor's token could write). Read-only
is therefore the plugin's own guarantee, not the grant's:

- every tool is `effect: "read"` and sends only `GET`;
- the manifest declares no `proxy`, so `curl_session` refuses the integration and an
  agent cannot send a raw request with the stored token. A proxy would also have been
  one host only, and Firebase spans several API hosts.

`ctx.http()` applies no host guard to oauth2 integrations (see `context.md`), so every
URL is built from fixed hosts and the project ID is checked against a pattern and
URL-encoded. No tool takes a URL as input.

A narrower design was built and dropped: users grant only `firebase.readonly`, and the
server reads Remote Config as a service account with only Remote Config Viewer, after
checking with the user's grant that they can see the project. It worked live, but it
introduced a deployment-wide credential (no portal entry or per-user revocation,
Google's audit log shows the service account instead of the person, and the check was
"can see the project" rather than "may read Remote Config"). Every other plugin acts
as the user, so this one does too.

Other things `cloud-platform` brings: Google's consent screen shows its fixed text
("See, edit, configure, and delete your Google Cloud data") whatever the person's
roles; it is a sensitive scope, so an External app needs verification to leave
Testing (an Internal Workspace app does not); Workspace admins can restrict apps that
request Cloud scopes and can set a Google Cloud session length that forces reconnects.
`include_granted_scopes=true` also makes Google keep earlier, broader grants on a
reconnect: narrowing a manifest's scopes does not narrow existing grants until the
app's access is removed in the Google account.

### Each caller reads with its own access, so Spaces may not delegate

The callers are people (through their agents), Spaces (as each viewer) and agents with
their own Google accounts. Each must read with its own grant. A Space's **Delegate my
access** would show viewers Remote Config through the owner's `cloud-platform` grant,
including viewers who hold no access of their own, so all four tools are
`delegable: false` (refused with `403 TOOL_NOT_DELEGABLE`, and rejected in a delegated
Space action). `delegable: false` was introduced for tools that rewrite their own
credential; here it encodes "this data is read only with the reader's own access". An
agent's Google account should hold only Firebase Remote Config Viewer: its grant cannot
be narrowed below `cloud-platform`, so its roles are the only limit.

### One plugin per Firebase product

The plugin was first named `google-firebase`, which promises all of Firebase. It is
`google-firebase-remote-config` because each Firebase product can need a different
scope (Firestore, Cloud Messaging, Realtime Database and Hosting each document a
narrower one), and splitting by product lets each plugin request its own narrowest
scope after its own live test, matching the one-plugin-per-product split of the
Google Workspace plugins. The project lister is `google_firebase_rc_list_projects`, so
a later Firebase plugin does not collide on a generic name in the flat tool namespace.
The name is part of the connection rows, the `GOOGLE_FIREBASE_REMOTE_CONFIG_CLIENT_*`
variables and the OAuth callback path, so it was settled before release.

## 4. Quota and API enablement follow the OAuth client's project

With user credentials Google charges a call's quota to the Cloud project that owns the
OAuth client, not to the Firebase project being read, so the Firebase Remote Config
and Firebase Management APIs must be enabled in the **client's** project. If not,
calls fail with `403 PERMISSION_DENIED` and reason `SERVICE_DISABLED` ("... has not
been used in project N before or it is disabled"), even though the user can open the
project in the Firebase console. `firebaseApiError()` recognises that response and
names the project to fix; it also tells a missing scope ("reconnect") apart from a
missing role ("ask for Remote Config Viewer").

## Smaller points

- **Version numbers are strings.** The API types `versionNumber` as a string (`"53"`)
  in both the `Version` object and the query parameter. The tools accept a number or a
  numeric string, so a value copied from `google_firebase_rc_list_versions` works as
  is.
- **Templates are large.** A real template with about 160 parameters was 186 KB, three
  times the 60k result cap. `google_firebase_rc_get` filters by keys, prefix or group,
  and `namesOnly` lists keys without values. Parameters live in two places in a
  template (top-level `parameters` and `parameterGroups[g].parameters`), and a key is
  unique across both, so the tools flatten them and report the group as a property. A
  parameter that moves between groups therefore diffs as one change (`fields:
  ["group"]`), not as a removal and an addition.
- **Conditions are ordered.** Remote Config evaluates conditions in list order and the
  first match wins, so the diff reports a reorder even when no condition's text
  changed.
- **A project that never published Remote Config** returns `200` with an empty
  template and no versions, not a 404.

## Verified live

Against a local server, a Testing-mode External OAuth client and a personal Firebase
project with three published Remote Config versions: the connect stores a refresh
token (the `google-` prefix at work) and only `cloud-platform`; with a
Remote-Config-Viewer-only account every tool works and the limits in section 3 hold.

Not tested: an Internal (Workspace) consent screen and Workspace policies on Cloud
scopes; a write attempt with the stored token (the plugin has no write tool to make
one); and section 4's quota rule, because the OAuth client and the Firebase project
were the same Cloud project, so this test cannot tell whose project pays.
