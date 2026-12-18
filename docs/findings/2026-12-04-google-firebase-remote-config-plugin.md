# google-firebase-remote-config: the name prefix, why Remote Config needs `cloud-platform`, and guarded writes

**Date:** 2026-12-04

`google-firebase-remote-config` reads Firebase Remote Config: the live template or any past version,
the version history, and a diff between two versions, plus a project list to find
project IDs. Since section 5 it also previews and publishes changes, rolls back, and
lists and deletes experiments and rollouts. It runs as the connected user, like every
other plugin. These things about it were not obvious from the manifest format alone.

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
token could do for someone with broad roles (an editor's token could write). The first
release was read-only by its own guarantee (GET-only tools); since the write tools
(section 5) the role is the gate for writing, and the plugin's guarantee is narrower:

- every write goes through a tool with its own guards (section 5);
- the manifest declares no `proxy`, so `curl_session` refuses the integration and an
  agent cannot send a raw request with the stored token, which would skip those
  guards. A proxy would also have been one host only, and Firebase spans several API
  hosts.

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

### Each caller acts with its own access, so Spaces may not delegate

The callers are people (through their agents), Spaces (as each viewer) and agents with
their own Google accounts. Each must read with its own grant. A Space's **Delegate my
access** would show viewers Remote Config through the owner's `cloud-platform` grant,
including viewers who hold no access of their own, so every tool is
`delegable: false` (refused with `403 TOOL_NOT_DELEGABLE`, and rejected in a delegated
Space action). With the write tools this matters more: a delegated Space would let any
viewer publish with the owner's Admin role. `delegable: false` was introduced for tools that rewrite their own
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

## 5. Writes: on by default, IAM is the gate, the tools add the guards

Nine tools were added after the read-only release: `preview_update`, `update`,
`publish_template`, `rollback`, `download_defaults`, and list/delete for experiments
and rollouts. Decisions and why:

- **No feature flag.** Writes are on for every connection. Google already refuses a
  publish without `cloudconfig.configs.update` (Firebase Remote Config Admin), so a
  flag would duplicate IAM and would have to be per-project to be useful. Staying
  read-only is a role choice: grant Viewer. Where config is managed as code, a publish
  through workbench is overwritten by the next pipeline run, so the docs say to keep
  people and agents on Viewer there.
- **Preview and update are two tools.** A tool has one `effect`. `preview_update` is
  `read` (it publishes nothing), `update` is `destructive`, so an approval policy or a
  Space can allow the dry run without allowing the publish. The preview's only `PUT`
  goes through a helper that always appends the validate-only parameter; the publish
  has its own helper, so a flag cannot be dropped by mistake.
- **Optimistic concurrency, never forced.** `update` and `publish_template` take the
  `baseVersion` the caller previewed or read, re-read the live template, refuse if its
  version moved, and publish with that read's `ETag` in `If-Match` (never `*`, never
  the validate response's `-0` ETag). A read without an `ETag` fails closed.
  firebase-admin-node sends `Accept-Encoding: gzip` because Google can omit the ETag
  otherwise, so the read asks for gzip too. Rollback is a forced update on Google's
  side (`:rollback` takes no ETag), so `expectedCurrentVersion` is its only guard.
- **Stale ETag errors.** Google's docs give both a 409 and a 400 "version mismatch".
  Both, plus a 412 and a 400 naming the ETag or If-Match, map to "changed since you
  read it; preview again". A write 403 names the Admin role instead of Viewer. Live,
  a stale `If-Match` is not always answered as one: two racing updates adding
  different keys got `412 FAILED_PRECONDITION [VERSION_MISMATCH]: Expected version 4,
  found 5` for the loser, but two adding the same key got `400 INVALID_ARGUMENT
  DUPLICATE_KEY`. Google checks the change against the newer template and reports
  the collision first. Both racers' dry runs had passed; the loser's real publish
  failed. So when the dry run or the publish fails, `update` and `publish_template`
  read the version again, and if it moved they report "the live template moved from
  version N to M; preview again" instead of Google's message. Two dry runs racing on
  their own never conflicted.
- **Running tests are never broken silently.** A value is a oneof: `value`,
  `useInAppDefault`, `experimentValue`, `rolloutValue`, `personalizationValue`, and
  the API cannot create the last three. `protectedViolations(live, next)` compares the
  live template with the result, slot by slot (default value, each conditional value):
  any change to or removal of a protected value, adding one, or changing the
  `valueType` of a parameter that holds one is refused with "change it in the Firebase
  console". One function covers `update`, `publish_template` and `rollback`; a
  rollback to a version from before an experiment is refused too, since rolling back
  in the console is the deliberate path for that.
- **Local validation before Google's.** Values against `valueType`, conditional values
  naming existing conditions, no deleting a condition still in use, and Google's
  documented limits. Value types and key rules are checked only on parameters that
  differ from the live template, so an old value that Google accepted and these rules
  would not can never block an unrelated edit. Then Google's validate-only call, in
  the preview and again just before the publish.
- **Edit operations, not a template.** `update` takes operations applied to a fresh
  read, so the caller never has to send a 186 KB template back (larger than one tool
  result) and cannot accidentally drop parameters it did not fetch. `publish_template`
  exists for imports and bulk changes, where "what it leaves out is deleted" is the
  point. A no-op is not published.
- **Version description stamp.** `workbench: <description>`, trimmed to 1,024
  characters, so the version history shows where a version came from. The publish
  body carries `conditions`, `parameters`, `parameterGroups` and only the description
  of `version`; the other version fields are output-only.
- **Client and server templates.** `template: "server"` uses the `firebase-server`
  namespace paths. Server-template conditions are structured objects, not
  `expression` strings (per firebase-admin-node), so `set_condition` is refused there.
- **Experiments and rollouts: client namespace, project number.** Google answers
  `Invalid namespace: firebase-server. Expected namespace: firebase.` for the server
  namespace, so these four tools take no `template`. Rollouts refuse a project ID
  (`Expected format: projects/{project_number}/namespaces/{namespace}`) while
  experiments take either, so both resolve the number from the Firebase Management
  API (`GET v1beta1/projects/{id}`) first; a number is used as given.
- Every tool is still `delegable: false`, and the manifest still has no `proxy`.

The dry run sends `validate_only=true`, the spelling Google's publishing guide and
firebase-admin-node use (the REST reference says `validateOnly`). Because a dry run
that Google took as a publish would make a read tool write, the reply is checked:
Google answers a real dry run with an ETag ending in `-0`, and any other reply stops
with `DryRunNotConfirmedError`, which the preview never softens into a validation
result and which stops an update before its real publish.

Not verified live (mocked tests only): the server-template paths. Google accepted
`namespaces/firebase-server/remoteConfig` (and `:listVersions`, `:downloadDefaults`)
with `200`, but the test project has no server template, and an unpublished template
also answers `200` and empty, so this does not show the path is the one Google
publishes to (firebase-admin-node reads `namespaces/firebase-server/serverRemoteConfig`).
Also untested: deleting an experiment or rollout (the test project has none; the
list endpoints and their empty shapes were checked; a Viewer deleting a rollout that
does not exist got `404`, so Google checks existence before permission there), and
whether Firebase A/B Testing Viewer is enough to list experiments.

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

Writes, 2026-12-11, as the project owner on the same project: a preview validated
with Google (`-0` ETag) and published nothing (the version list was unchanged); an
update published a new version with `updateOrigin: REST_API` and the description
`workbench: live test A`; the races in section 5; a rollback with a wrong
`expectedCurrentVersion` was refused before any call, a correct one published a
`ROLLBACK` version (Google writes its own description, `Rollback to version 3`) whose
diff to the source version was empty; defaults downloaded as XML, PLIST and JSON.

As a second account whose only role is Firebase Remote Config Viewer: `list_projects`,
`get`, `list_versions`, `diff`, `download_defaults` and `list_rollouts` worked; the
preview returned its diff with `googleValidation: { ok: false }` and `403
[AUTHORIZATION_ERROR]: User does not have the following permission: UPDATE_TEMPLATE`
(so the validate-only call needs the publish permission); `update` and `rollback` got
the same 403 and the Admin hint; nothing was published. `list_experiments` got a bare
`403 The caller does not have permission` although every Remote Config read worked:
experiments are A/B Testing's, so the old hint ("needs a role such as Firebase Remote
Config Viewer") told a Viewer to get the role they had. Experiment calls now name A/B
Testing roles; rollouts are covered by the Remote Config roles.

Not tested: an Internal (Workspace) consent screen and Workspace policies on Cloud
scopes; the writes section 5 lists as unverified; and section 4's quota rule, because the OAuth client and the Firebase project
were the same Cloud project, so this test cannot tell whose project pays.
