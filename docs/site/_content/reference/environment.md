---
title: Environment variables
description: Every variable the server reads, with its validation, default, and effect.
---

Configuration is one Zod schema parsed at module import time. A validation failure
crashes the process on boot, before routes are registered or plugins load — so a bad
value fails loudly and immediately rather than at first use.

Two variables are genuinely required. Everything else has a default.

| Variable | Requirement | Generate with |
|---|---|---|
| `ENCRYPTION_KEY` | exactly 64 hex characters | `openssl rand -hex 32` |
| `SESSION_SECRET` | at least 32 characters | `openssl rand -base64 32` |

Both default to `""` outside tests, and `""` fails validation — which is how the
requirement is enforced. When `NODE_ENV=test` they fall back to fixed development
values so the suite runs without setup.

> [!DANGER] `ENCRYPTION_KEY` is unrecoverable and unrotatable
> It is the AES-256-GCM key for every stored OAuth token, cookie bundle, and API key,
> read once at module load. There is no re-encryption path. If you change it or lose
> it, every stored credential becomes undecryptable and every user must reconnect
> every integration. It must also stay identical across any database move
> (a dump and restore, or the [migration from SQLite](../deploy/database.md#coming-from-sqlite)),
> because ciphertext is copied verbatim. Back it up with the same care as the
> database.

## Core

| Variable | Type / validation | Default | Required | Purpose |
|---|---|---|---|---|
| `PORT` | string | `3000` | no | Listen port. The server binds `0.0.0.0` |
| `NODE_ENV` | `development` \| `production` \| `test` | `development` | no | Selects test defaults for the two secrets; also makes the jot cookie `Secure` in production |
| `SERVER_PUBLIC_URL` | URL | `http://localhost:3000` | no | The server's own public origin. Drives every OAuth redirect URI, the OAuth metadata documents, the access token's `iss`/`aud`, and half the live-view origin allowlist |
| `PORTAL_URL` | URL | `http://localhost:5173` | no | Where SSO and connect flows redirect the user; the other half of the live-view origin allowlist |
| `PORTAL_DIST_DIR` | string | `./portal` | no | First candidate path for the built portal SPA |
| `INSTANCE_SETTINGS_POLL_SECONDS` | positive integer | `5` | no | How often each process re-reads the admin-set instance settings (disabled integrations, custom-app policy). A change made through one process applies there at once; other workers and pods pick it up within this many seconds |
| `PLUGINS_DIR` | string | `./plugins` | no | External plugin directory. Always resolved to an absolute path before import |
| `SCHEDULER_MODE` | `worker` \| `inline` | `worker` | no | Where expiry sweeps run. `worker`: only in the [worker process](../deploy/docker.md#the-worker). `inline`: in the server processes too. Each sweep fires once per interval for the whole deployment in both modes |
| `SCHEDULER_DISK_SWEEPS` | boolean | `false` | no | Also sweep the file workspace and the browser profiles from the scheduler. The process running it must have those volumes mounted |
| `SHUTDOWN_TIMEOUT_MS` | positive integer | `25000` | no | Upper bound on graceful shutdown after `SIGTERM`/`SIGINT`: stop taking requests, close every Chromium the process owns, flush audit, close the database. The process exits when it runs out even if a step hangs. Keep it below `terminationGracePeriodSeconds` minus the `preStop` sleep (Kubernetes) or `stop_grace_period` (Compose, whose default is 10 s). See [graceful shutdown](../field-notes/2026-12-04-graceful-shutdown-rolling-deploy.md) |

> [!WARNING] The default `PORTAL_URL` does not match the dev portal
> The Vite dev server binds port 3000 with `strictPort`, so the default
> `http://localhost:5173` is wrong for local development. Unless you set
> `PORTAL_URL=http://localhost:3000`, the CDP live-view origin allowlist rejects the
> dev portal with a 403 and browser-session capture fails.

## Database

| Variable | Type / validation | Default | Required | Purpose |
|---|---|---|---|---|
| `DATABASE_URL` | string starting `postgres://` or `postgresql://` | none | **yes** | PostgreSQL connection string. Unset, or anything else (a file path included), and the server refuses to boot |
| `DATA_DIR` | string | `./data` | no | Parent directory for files kept on disk: `browser-profiles/`, `jots/` and `spaces/`, each with its own override. Relative paths resolve against the process working directory |
| `PG_POOL_MAX` | positive integer | `2` | no | Maximum pooled connections **per worker** |
| `PG_CONNECT_TIMEOUT_MS` | non-negative integer | `5000` | no | Milliseconds to wait for a free pool slot. `0` = unlimited |

`DATABASE_URL` does more than pick a database: the browser-profile directory and the
jots directory both default to siblings of its dirname.

## Authentication and SSO

| Variable | Type / validation | Default | Required | Purpose |
|---|---|---|---|---|
| `ENCRYPTION_KEY` | string, exactly 64 chars (hex) | `""`; all-zeros when `NODE_ENV=test` | **yes** | AES-256-GCM key for tokens, cookie bundles, and the API-key copy |
| `SESSION_SECRET` | string, min 32 chars | `""`; fixed value when `NODE_ENV=test` | **yes** | Keys five credentials: the four HS256 JWTs (portal session, MCP OAuth access, connect, curl-session) and the jot unlock cookie, which is a plain HMAC-SHA256 digest rather than a JWT. Rotating it invalidates all five |
| `ADMIN_EMAILS` | comma-separated emails, trimmed and lowercased | `""` | no | Who may use the portal's Admin page and `/api/admin/*`. Empty means nobody. Matched against the signed-in user's stored email. Changing it needs a restart. See [Admin page](../deploy/admin.md) |
| `REQUIRE_SIGNUP_APPROVAL` | `true` or `false` | `false` | no | When `true`, a person signing in for the first time is created as pending and cannot use Workbench until an admin approves them under Admin, Approvals. People already signed up are not affected, and anyone on `ADMIN_EMAILS` is never held. Needs `ADMIN_EMAILS` set: the server refuses to start otherwise. Turn it on only after every instance runs the release that supports it. See [Admin page](../deploy/admin.md#approving-new-accounts) |
| `SLACK_NOTIFY_BOT_TOKEN` | string, must start with `xoxb-` | unset | no | Bot token of the Slack app that sends approval notifications as direct messages (new sign-ups to admins, Space access requests to owners, decisions to the requester). Unset means notifications are off; the server logs that once at boot. Links in the messages are built from `PORTAL_URL`. See [Slack notifications](../deploy/admin.md#slack-notifications) |
| `SLACK_NOTIFY_ADMIN_CHANNEL` | Slack channel id, such as `C0123ABCD` | unset | no | A channel that also gets each new sign-up waiting for approval, besides the admins' direct messages. The bot must be invited to the channel. Ignored without `SLACK_NOTIFY_BOT_TOKEN`. See [Slack notifications](../deploy/admin.md#slack-notifications) |
| `NOTIFY_QUEUE_MAX` | positive integer | `1000` | no | Per-process cap on notifications waiting to be sent. Past it, new ones are dropped and counted in `workbench_notifications_total{result="dropped"}`. See [Slack notifications](../deploy/admin.md#slack-notifications) |
| `GOOGLE_CLIENT_ID` | string | — | no | Google Workspace SSO for portal login. Its presence alone enables the `google` provider |
| `GOOGLE_CLIENT_SECRET` | string | — | no | Required for the token exchange; without it the auth URL builds but the exchange throws |
| `KEYCLOAK_ISSUER_URL` | URL | — | no | OIDC discovery base for Keycloak SSO |
| `KEYCLOAK_CLIENT_ID` | string | — | no | Keycloak client, also the ID-token audience |
| `KEYCLOAK_CLIENT_SECRET` | string | — | no | Keycloak is a confidential client — no PKCE on this flow |
| `KEYCLOAK_GROUPS_CLAIM` | string, dot path | `groups` | no | The ID token claim holding the user's groups, a list of strings. Each becomes a provider group `idp:<name>` at Keycloak sign-in; a leading `/` is stripped. See [Identity: groups and attributes](../deploy/admin.md#identity-groups-and-attributes) |

Keycloak counts as configured only when all three of its variables are set. The
Google callback URL is `${SERVER_PUBLIC_URL}/api/auth/google/callback` and the
Keycloak one is `${SERVER_PUBLIC_URL}/api/auth/keycloak/callback` — both server-side,
not portal-side.

## OAuth server (MCP clients)

| Variable | Type / validation | Default | Required | Purpose |
|---|---|---|---|---|
| `OAUTH_ACCESS_TOKEN_TTL_SECONDS` | positive integer | `3600` | no | Lifetime of an MCP OAuth access token, and the `expires_in` value returned by `/token`. Also the revocation lag — revoking an agent does not invalidate live access tokens |
| `CONNECT_TTL_SECONDS` | positive integer | `600` | no | Pending-connection TTL and connect-JWT lifetime, used by `connect`, the browser live-URL route, and `browser_live_url` |

## Browser sessions

| Variable | Type / validation | Default | Required | Purpose |
|---|---|---|---|---|
| `BROWSER_PROFILES_DIR` | string | `DATA_DIR/browser-profiles` | no | Root for per-user Chromium profiles |
| `BROWSER_SESSION_TTL_SECONDS` | positive integer | `300` | no | Idle cutoff before a warm browser session is killed. Checked every 30 seconds |
| `BROWSER_LAUNCH_TIMEOUT_MS` | positive integer | `15000` | no | How long a chromium launch may take to bring DevTools up before the call fails. A cold start in a container measured 5.3 s; raise it on slow storage or small nodes |
| `BROWSER_LOCK_WAIT_MS` | integer, 0 to 25000 | `10000` | no | How long a Chromium spawn waits for a profile `SingletonLock` held by a **live** owner (another pod, or another worker on this host) to be released after asking it to close that browser. The owner normally does so in 1-2 s. Past the wait the spawn fails with the retryable `BROWSER_BUSY_ELSEWHERE` and the lock is left alone; it is never deleted while its owner is alive. A lock whose host lease has lapsed is cleared at once. Capped below the 30 s browser forward timeout. See [graceful shutdown](../field-notes/2026-12-04-graceful-shutdown-rolling-deploy.md) |
| `BROWSER_HOST_LEASE_TTL_MS` | integer, at least 4000 | `20000` | no | A host counts as alive while its lease file under `<profiles>/.hosts/` was refreshed within this window; each process refreshes it every TTL/4 (at most every 5 s) and removes it on graceful shutdown. Ages are judged on the file server's clock (a probe file each process rewrites), so node clock skew does not count; keep it well above the volume's attribute cache time |
| `BROWSER_PROFILE_TTL_DAYS` | non-negative integer | `30` | no | Age at which an unused whole profile is **deleted**. `0` disables deletion |
| `BROWSER_PROFILE_REAP_INTERVAL_SECONDS` | positive integer | `3600` | no | Disk-reaper interval. It also runs once immediately at boot |
| `BROWSER_DISK_CACHE_MB` | non-negative integer | `32` | no | Becomes Chromium's `--disk-cache-size` |
| `BROWSER_TAB_LIMIT` | positive integer | `8` | no | Maximum tabs one user's browser session may hold at once, including the default tab. `browser_start` past it returns `BROWSER_TAB_LIMIT` |
| `BROWSER_DISABLE_PASSKEYS` | `true` / `false` | `true` | no | Turns off Chromium's native passkey (WebAuthn) dialog in every tab of a user's browser and gives each page an empty virtual authenticator, so a login page's passkey prompt fails at once and the site offers its password path. The native dialog is browser UI: the live view never shows it and it cannot be dismissed, so a login that asks for a passkey otherwise hangs. Set `false` to get Chromium's default behaviour back |
| `BROWSER_HIDE_AUTOMATION` | `true` / `false` | `true` | no | Launches Chromium with `--disable-blink-features=AutomationControlled`, so pages see `navigator.webdriver` as `false`. Google's sign-in refuses a browser that reports automation. See [Looking like an ordinary browser](../guides/browser-sessions.md#looking-like-an-ordinary-browser) |
| `BROWSER_USER_AGENT` | string, or `off` | unset | no | The user agent Chromium sends, as `--user-agent`. Unset or empty: the one Chromium reports when headed on this OS, built from the installed binary's major version (`Chrome/<major>.0.0.0`, no `HeadlessChrome`); if the version cannot be read the flag is left out. `off`: Chromium's own headless user agent. Any other value is used as given (surrounding whitespace trimmed); it must be printable ASCII on one line, at most 512 characters, or the server refuses to start |
| `BROWSER_LOOPBACK_ALLOW_PORTS` | comma-separated ports | empty | no | Loopback ports agent browser tabs may open (a local dev server, for example `8080`). Honoured in every environment. A live Chromium debugging port and the server's own `PORT` are refused even when listed, and no Chromium is ever started on a listed port. **Never list a port that proxies to the workbench server** (the portal's Vite dev server on `5173` does): the agent's tab would reach the server through it |
| `BROWSER_ALLOW_LOOPBACK` | `true` / `false` | `false` | no | **Test only.** Lets agent browser tabs load loopback URLs (chromium e2e fixtures on 127.0.0.1). Agent tabs otherwise fail every request to loopback, any port, because every user's chromium debugging endpoint listens there. Ignored when `NODE_ENV=production`; never set it in a deployment |

> [!WARNING] `BROWSER_PROFILE_TTL_DAYS` deletes credentials
> Deleting a profile logs that user out of **every** cookie-auth integration at once.
> The 30-day default is deliberately conservative. The cache trim that runs far more
> often is free by comparison. Raise it or set `0` if your users connect cookie
> integrations rarely.

### Capture proxy — read straight from `process.env`

These three are **not** in the config schema, so they are invisible to the boot-time
validation and easy to miss when reading `config.ts`. They are read directly where
Chromium is spawned.

| Variable | Type | Default | Required | Purpose |
|---|---|---|---|---|
| `CAPTURE_PROXY` | string | — | no | Passed to Chromium as `--proxy-server=` |
| `CAPTURE_PROXY_USERNAME` | string | — | no | Proxy username |
| `CAPTURE_PROXY_PASSWORD` | string | — | no | Proxy password |

Proxy authentication is armed only when all three are set. The answering handler
responds to proxy auth challenges specifically, and declines anything else. Because
they bypass the schema, a typo in one of these names fails silently rather than at
boot.

## Jots

| Variable | Type / validation | Default | Required | Purpose |
|---|---|---|---|---|
| `JOTS_DIR` | string | `DATA_DIR/jots` | no | Root for deployed jot files |
| `JOTS_MAX_BYTES` | positive integer | `5242880` (5 MiB) | no | Per-file and total decompressed size cap |
| `JOTS_MAX_FILES` | positive integer | `1000` | no | Maximum files in one archive, enforced during extraction |
| `JOTS_UPLOAD_TTL_SECONDS` | positive integer | `300` | no | Lifetime of a single-use upload token |

## Spaces

| Variable | Type / validation | Default | Required | Purpose |
|---|---|---|---|---|
| `SPACES_DIR` | string | `DATA_DIR/spaces` | no | Root for deployed Space files |
| `SPACES_MAX_BYTES` | positive integer | `52428800` (50 MiB) | no | Per-file and total decompressed size cap on a Space upload, and on a patch's merged tree |
| `SPACES_MAX_FILES` | positive integer | `1000` | no | Maximum files in one Space, enforced during extraction and after a patch |
| `SPACES_DELEGATED_RAW_CALLS` | `true`, `false`, `1` or `0` | `false` | no | A delegated Space must use [actions](../integrations/spaces.md#space-actions). Set `true` to let a delegated Space without actions keep raw tool calls with the owner's access while you migrate. Without it such a Space pauses with reason `actions_required`. A stopgap: it lends every declared tool with any input |
| `IDENTITY_MAX_AGE_HOURS` | number, at least 0 | `24` | no | How old provider-sourced groups and attributes may be before a Space action that reads them fails with `REAUTH_REQUIRED`. The default matches the session lifetime. `0` turns the check off. Admin-set values are never stale |

Space uploads use `JOTS_UPLOAD_TTL_SECONDS` for their token lifetime.

## Space rooms

[Live presence and messages](../guides/spaces.md#live-presence-and-messages) between viewers of a Space. Best effort: when rooms are unavailable, Spaces keep working and `workbench.room` answers `ROOM_UNAVAILABLE`.

| Variable | Type / validation | Default | Required | Purpose |
|---|---|---|---|---|
| `REDIS_URL` | `redis://` or `rediss://` URL | unset | with more than one server process | The bus that carries room traffic between processes and pods, and holds presence for people who join later. Unset, rooms use an in-process bus that only reaches viewers on the same process; with `CLUSTER_ENABLED` and no `REDIS_URL`, rooms are refused |
| `ROOMS_ENABLED` | `"true"` \| `"false"` \| `"1"` \| `"0"` | `true` | no | Turns rooms off for the whole instance |
| `ROOM_MAX_STREAMS` | integer, 1 to 100000 | `2000` | no | Most open room streams one server process holds; past it new ones are refused |

## Cluster

| Variable | Type / validation | Default | Required | Purpose |
|---|---|---|---|---|
| `CLUSTER_ENABLED` | `"true"` \| `"false"` \| `"1"` \| `"0"` | `false` | no | Forks one worker per available core |

Note the enum: an arbitrary truthy-looking string such as `yes` is a **validation
error** that crashes the boot, not a falsy value.

> [!WARNING] Cluster mode multiplies connections
> The total connection count becomes
> `PG_POOL_MAX × worker count`, which must stay well under the server's
> `max_connections`. In-flight connection records are held in process-local
> maps, so they are not shared across workers. (The SSO nonce is stored in the
> `pending_auth` row and is shared across workers through the database.)

## Audit and telemetry

| Variable | Type / validation | Default | Required | Purpose |
|---|---|---|---|---|
| `AUDIT_LOG_DEST` | comma-separated `db` \| `stdout` \| `kafka` | `db` | no | Where audit events go. With `kafka` the server publishes and a consumer writes the database, so it always implies `db` |
| `TRUST_PROXY` | `true` \| hop count \| comma-separated IPs / CIDRs | unset (trust none) | no | Proxies whose `X-Forwarded-For` is believed, so the audit log's `source_ip` and the request log's `remoteAddress` are the client, not the load balancer (the request log keeps the proxy as `peerAddress`). Use `true` only when nothing can reach the server except through your proxy |
| `CLIENT_IP_HEADER` | header name, e.g. `cf-connecting-ip` | unset | no | A single-value header your CDN sets to the client address (`cf-connecting-ip` for Cloudflare, `true-client-ip`, `x-real-ip`). Used for the audit log's `source_ip` and the request log's `remoteAddress`. Believed only when the connection comes from a peer `TRUST_PROXY` trusts and the value is a valid IP; otherwise `X-Forwarded-For` / the socket address is used. Ignored (with a startup warning) without `TRUST_PROXY` |
| `AUDIT_PAYLOAD` | `off` \| `args` \| `full` | `off` | no | Record tool-call arguments (`args`) or arguments and result (`full`) in the audit log |
| `AUDIT_PAYLOAD_ARGS_MAX_BYTES` | integer 256–262144 | `8192` | no | Cap on recorded arguments (UTF-8 bytes of JSON); longer values are cut and flagged `args_truncated` |
| `AUDIT_PAYLOAD_RESULT_MAX_BYTES` | integer 256–262144 | `8192` | no | Cap on recorded results; longer values are cut and flagged `result_truncated` |
| `AUDIT_LOG_KAFKA_BROKERS` | comma-separated `host:port` | — | when `kafka` is listed | Kafka bootstrap brokers |
| `AUDIT_LOG_KAFKA_TOPIC` | string | `audit-log` | no | Topic for audit events; must already exist |
| `AUDIT_LOG_KAFKA_CLIENT_ID` | string | `workbench` | no | Kafka client id |
| `AUDIT_LOG_KAFKA_SSL` | `true` \| `false` \| `1` \| `0` | `false` | no | TLS to the brokers |
| `AUDIT_LOG_KAFKA_SASL_MECHANISM` | `plain` \| `scram-sha-256` \| `scram-sha-512` | — | no | SASL; needs the two below |
| `AUDIT_LOG_KAFKA_SASL_USERNAME` | string | — | with SASL | SASL user |
| `AUDIT_LOG_KAFKA_SASL_PASSWORD` | string | — | with SASL | SASL password |
| `AUDIT_LOG_KAFKA_GROUP_ID` | string | `workbench-audit-writer` | no | Consumer group of the audit writer |
| `AUDIT_LOG_KAFKA_PUBLISH_TIMEOUT_MS` | integer 100 to 30000 | `2000` | no | How long a tool call waits for the broker to acknowledge its event before the event is written to the database directly |
| `AUDIT_CONSUMER_MODE` | `worker` \| `inline` | `worker` | no | Where the consumer that writes `audit_log` runs: the [worker process](../deploy/docker.md#the-worker), or the server processes |

`db` writes to the PostgreSQL database `DATABASE_URL` points at. The old alias
`sqlite` is no longer accepted: replace it with `db`. See [Audit log](../deploy/observability.md#audit-log) for how
the audit log through Kafka behaves.

There is no variable for tracing. OpenTelemetry instrumentation is registered but
starts with no exporter configured, so spans are produced and nothing exports them by
default. Any export has to come from the standard `OTEL_*` variables the OTel SDK
reads on its own.

## Plugin credentials

Per-plugin OAuth clients are read directly from `process.env` by name, not declared in
the schema. The prefix is the plugin name converted from kebab-case to
UPPER_SNAKE_CASE.

| Pattern | Example | Purpose |
|---|---|---|
| `<PLUGIN>_CLIENT_ID` | `GOOGLE_GMAIL_CLIENT_ID` | OAuth client ID. Without it the integration reports `configured: false` and cannot be connected |
| `<PLUGIN>_CLIENT_SECRET` | `GOOGLE_GMAIL_CLIENT_SECRET` | OAuth client secret. Empty or unset means a public, PKCE-only client — which is valid, not an error |
| `<PLUGIN>_ALLOWED_INSTANCES` | `GITLAB_ALLOWED_INSTANCES` | Comma-separated extra self-hosted origins for a plugin that declares `instance` |

There are 16 built-in plugins. The 14 that use OAuth, by the prefix they take:
`ASANA`, `ATLASSIAN_BITBUCKET`, `ATLASSIAN_CONFLUENCE`, `ATLASSIAN_JIRA`,
`GITHUB`, `GITLAB`, `GOOGLE_CALENDAR`, `GOOGLE_DOCS`, `GOOGLE_DRIVE`,
`GOOGLE_GEMINI`, `GOOGLE_GMAIL`, `GOOGLE_SHEETS`, `GOOGLE_SLIDES`, `SLACK`.

The other two take no `_CLIENT_ID` because they do not use OAuth: `newrelic`
(`NEWRELIC`) is API-key auth, and `httpbin-cookie` (`HTTPBIN_COOKIE`) is
cookie auth.

`<PLUGIN>_ALLOWED_INSTANCES` entries are each normalised: https only, no userinfo in
the URL, and no private or loopback address literals. The manifest's cloud default is
always allowed — with the variable unset, it is the *only* allowed origin. This is
what stops a shared client secret being POSTed to an attacker-chosen host.

For a cookie plugin with `instance` the variable works differently: unset, any
https origin whose name resolves to public addresses only is accepted; set, only
listed origins and the default. Listed origins skip the private-address check,
so the list is how an instance on an internal network is used. See
[Per-connection instance](../plugins/auth-modes.md#per-connection-instance).

New Relic's key, region, and account ID are entered per user in the portal — the
running server never reads them from the environment. The one exception is the
shipped verification script, below.

## Tooling

Read only by the shipped scripts and by tests, never by the running server.

| Variable | Read by | Purpose |
|---|---|---|
| `TEST_POSTGRES_URL` | test suite | PostgreSQL the server suite runs against. Defaults to `postgres://postgres:postgres@127.0.0.1:5432/workbench_test` (`docker compose -f docker-compose.test.yml up -d` starts one). The suite creates a throwaway schema per run and refuses a database whose name lacks `test` |
| `NEW_RELIC_API_KEY` | `scripts/verify-newrelic.ts` | NerdGraph user key the script authenticates with |
| `NEW_RELIC_REGION` | `scripts/verify-newrelic.ts` | Uppercased; selects the region-scoped NerdGraph endpoint. Defaults to `US` |
| `NEW_RELIC_ACCOUNT_ID` | `scripts/verify-newrelic.ts` | Account to query, parsed as a number |

> [!NOTE] `.env.example` is incomplete
> It documents 11 of the 31 schema variables. Missing entirely: `NODE_ENV`,
> `PORTAL_DIST_DIR`, `OAUTH_ACCESS_TOKEN_TTL_SECONDS`, every `BROWSER_*`, every
> `JOTS_*`, both `PG_*`, all three `KEYCLOAK_*`,
> `CLUSTER_ENABLED` (present only as a comment), every `CAPTURE_PROXY*`, and
> `<PLUGIN>_ALLOWED_INSTANCES`. On the plugin side only the seven Google plugins
> get real `_CLIENT_ID` / `_CLIENT_SECRET` placeholders: six more (`GITHUB`,
> `SLACK`, `ATLASSIAN_JIRA`, `ATLASSIAN_CONFLUENCE`, `ATLASSIAN_BITBUCKET`,
> `ASANA`) appear only as commented examples, and `GITLAB` is absent altogether.
> Treat this page as the list, not that file.
