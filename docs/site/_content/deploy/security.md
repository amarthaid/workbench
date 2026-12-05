---
title: Security model
description: The credentials the server issues and accepts, how third-party tokens are protected at rest, the SSRF posture and its limits, and what the operator is responsible for.
---

workbench holds other people's credentials. A single deployment stores every
user's OAuth tokens and browser cookies for every SaaS tool they connected, and
hands agents a way to use them. This page is the operator's view of that.

To report a vulnerability, use the **Report a vulnerability** button under the
repository's Security tab. Do not open a public issue.

## The credentials in play

Seven distinct credential types exist. Four of them are HS256 JWTs signed with
`SESSION_SECRET` — portal session, MCP OAuth access token, connect token,
curl-session token — separated by audience and a distinguishing claim rather than
by key. The jot unlock cookie is keyed on the same secret but is **not** a JWT: it
is a bare HMAC-SHA256 hex digest over the jot's name and password hash, with no
header, no payload, and no expiry claim. The remaining two, the workbench API key
and the MCP OAuth refresh token, are random opaque strings.

| Credential | Authenticates | Where it comes from | Lifetime |
|---|---|---|---|
| Portal session JWT | The browser portal against `/api/*`, and `/mcp` as a fallback | Google or Keycloak SSO callback, delivered in the URL fragment | 24h |
| Workbench API key | A person or agent against `/api/*` and `/mcp`, via `x-workbench-api-key` | `POST /api/keys`, or the seed script | Until rotated |
| MCP OAuth access token | `/mcp` only | The MCP OAuth 2.1 flow: `/register` → `/authorize` → `/token` | `OAUTH_ACCESS_TOKEN_TTL_SECONDS`, default 1h |
| MCP OAuth refresh token | `/token` with `grant_type=refresh_token` | Same flow; rotated on every use | 30 days |
| Connect token | The magic-link connect page and the CDP live view | Minted by the `connect` meta-tool for a cookie integration | `CONNECT_TTL_SECONDS`, default 600s |
| Curl-session token | The `/c/<integration>/<path>` proxy, for the integrations named in the token | Minted by the `curl_session` meta-tool | `expiresInSeconds` on the mint, 60–3600s, default 900s |
| Jot unlock cookie | One password-protected jot | Submitting the jot's password | `Max-Age=2592000` (30 days); carries no expiry itself, and is invalidated by a password change |

Two boundaries matter operationally:

- **An OAuth access token authenticates `/mcp` and nothing else.** The `/api/*`
  routes accept only the `x-workbench-api-key` header or a portal session JWT. An
  agent holding an OAuth token cannot list connections, reveal an API key, or
  disconnect an integration.
- **The API key uses a dedicated header,** deliberately not `Authorization`, so it
  never collides with the two bearer-token types.

`/mcp` resolves a caller by trying the API-key header first, then the
`Authorization` bearer as an OAuth access token, then as a portal session JWT.
Unauthenticated requests get a 401 with a `WWW-Authenticate: Bearer` challenge
pointing at `${SERVER_PUBLIC_URL}/.well-known/oauth-protected-resource`.

The MCP OAuth server issues public clients only — dynamic client registration at
`POST /register` is unauthenticated and never issues a client secret, PKCE with
`S256` is mandatory on `/authorize`, `redirect_uri` must match a registered value
exactly, authorization codes live 60 seconds and are single-use, and refresh
tokens rotate on every use with single-use enforced inside a database transaction.

> [!WARNING] `POST /register` is open
> Dynamic client registration takes no initial access token and has no rate
> limiting in the application. Anyone who can reach the server can register a
> client id. That alone grants no access — the client still has to complete an SSO
> login to get a code — but if the deployment is internet-facing, rate-limit
> `/register` at the proxy.

Users can see and revoke the agents holding refresh tokens on their account:
`GET /api/agents` lists them by client, `DELETE /api/agents/:clientId` deletes
that client's refresh tokens and outstanding codes. Revocation is **soft** —
already-issued access tokens are self-contained JWTs and remain valid until they
expire, up to `OAUTH_ACCESS_TOKEN_TTL_SECONDS`.

## Credentials at rest

Third-party credentials are encrypted with **AES-256-GCM** before they reach the
database. The layout is a 16-byte IV, a 16-byte auth tag, then the ciphertext. The
key is `ENCRYPTION_KEY` decoded from hex, resolved once at module load.

| Stored | Protection |
|---|---|
| OAuth access and refresh tokens for integrations | AES-256-GCM ciphertext |
| Cookie bundles from browser capture | AES-256-GCM ciphertext |
| API keys supplied for `apikey` integrations | AES-256-GCM ciphertext |
| Workbench API keys | bcrypt hash, plus an indexed SHA-256 for lookup, plus an encrypted copy so the owner can re-reveal it |
| MCP OAuth refresh tokens | SHA-256 hex only — the plaintext is never stored |
| Jot passwords | scrypt with a fresh random 16-byte salt per jot, verified in constant time |
| Scopes, expiry timestamps, connection `config` | **Not encrypted** — a self-hosted instance origin or a New Relic region is plaintext |

There is no local account password anywhere in the system. The only scrypt hashes
are jot passwords.

> [!DANGER] There is no key rotation path
> `ENCRYPTION_KEY` is read once at startup and every stored blob is ciphertext
> under it. Changing it does not re-encrypt anything — it makes every existing
> token, cookie bundle, and API key undecryptable, and every user has to reconnect
> every integration. Back it up with at least the care you give the database, and
> keep it identical across every replica and across a
> [database migration](database.md).

Storage guidance is the same for both backends. Older documentation described the
store as "SQLite" and told operators to protect `data/tokens.db`. **PostgreSQL is
a first-class backend.** On a PostgreSQL deployment the equivalent duty is to
restrict network access and role grants on the database, and to protect the
connection string.

## SSRF posture and its limits

Several code paths take a URL that ultimately comes from a user or an agent.

| Path | Control |
|---|---|
| Self-hosted instance URLs for OAuth plugins | `https` only; userinfo rejected; private and loopback literals rejected; path and query dropped, only the origin is kept. On top of that, the origin must be the manifest's cloud default or an entry in `<PLUGIN>_ALLOWED_INSTANCES` |
| `browser_navigate` | Protocol allowlist at the schema layer: only `http:` and `https:`. Added after `file:///proc/self/environ` was found to be readable through the browser tools |
| Custom MCP apps | `http(s)` only; userinfo rejected; every discovered endpoint is re-checked; private literals **and hostnames that resolve privately** are refused, redirects are not followed. `CUSTOM_APP_ALLOWED_HOSTS` (comma-separated exact hostnames, operator-set) exempts named internal servers; nothing else private is reachable |
| Tools that fetch a user-supplied URL (e.g. Drive upload-from-URL) | Host validation rejecting RFC-1918 and internal addresses |
| Cookie-auth `ctx.http` | The target host must match the manifest's `targetDomain` or `cookieDomains`; only cookies whose own domain matches the host are sent; redirects are `manual`, so cookies are never replayed across a redirect hop |
| API-key `ctx.http` | If the manifest sets `allowedHosts`, the target host must equal or be a subdomain of an entry, checked **before** the credential is attached |

Two limits to know:

- The private-address check is **literal only, no DNS resolution**. It rejects
  `localhost`, IPv6 loopback/ULA/link-local, and the IPv4 `0.`, `127.`, `10.`,
  `169.254.` (including cloud metadata), `172.16–31.`, `192.168.` ranges. A
  hostname that resolves into one of those ranges is not caught.
- **The OAuth branch of `ctx.http` has no host allowlist at all.** It attaches the
  user's bearer token to whatever URL the plugin passes. The API-key branch has no
  host validation either unless the manifest opts in with `allowedHosts`. This is
  a plugin-trust boundary, not a runtime control — see below.

The one plugin that intentionally reaches an arbitrary host, `slack_download_file`,
allowlists Slack hosts before sending the bearer and drops it on the presigned-CDN
redirect hop.

## The internal-plugin boundary

Two integrations, `browser` and `jots`, are marked internal. Their handlers reach
directly into server modules — the shared browser session and the jots filesystem —
and those modules are deliberately **not** part of the `ToolContext` that
third-party plugins receive. A disk plugin gets `userId`, `getToken()`,
`getConfig()`, and `http()`, and nothing else. It cannot drive the user's browser
or touch the jots store.

The plugin loader enforces the names as well: a directory in `PLUGINS_DIR` called
`browser` or `jots` is skipped with an error, so a dropped-in plugin cannot shadow
an internal capability by taking its name.

That boundary is the reason to treat plugin installation as a privileged
operation. A plugin's `ctx.http` carries the user's live credentials for its own
integration, and on the OAuth branch it chooses the destination. Mount
`PLUGINS_DIR` read-only and review what goes in it.

## Spaces and outside hosts

Space pages run in a sandboxed frame under a fixed Content-Security-Policy: `connect-src 'none'`, `frame-src 'none'`, and assets only from the server and portal origins. An admin can widen it, instance-wide, with an allowlist of https origins on the Admin Config page. Each host is trusted for video and embeds, for images, media and fonts (`img-src`, `media-src`, `font-src`), or for styles and scripts (`style-src`, `script-src`). The last is a code grant: the host can run script in every Space, so allow only vetted CDNs, pinned to a path prefix where you can.

Video and embeds never enter a Space's policy. A Space asks the portal to play a video, and the portal shows it in its own player outside the sandbox, only from hosts on the list, after the viewer presses Play. An allowed host can serve content to every viewer who loads or plays it and sees their IP address. It cannot receive data a Space chooses to send, because `connect-src` is never configurable and a fetch host would sidestep the bridge's per-call rules. Entries are validated on write and again on load, so a stored value cannot inject a header. Changes are audited, and removing a host takes effect on the next load. See [Spaces](../integrations/spaces.md) for the full list of rules.

## Space actions: what is lent

A Space that runs with its owner's access ([delegated access](../integrations/spaces.md#delegated-access)) lends what the owner declared. Before actions, that was every declared tool with any input: the call route checked only the tool's name, so a viewer could post any arguments to any declared tool, and an owner who shared "my orders" lent the whole sheet and every other sheet the account could read. A delegated Space must now use [actions](../integrations/spaces.md#space-actions), and a Space with actions refuses the raw call route for everyone.

What an action Space lends is exactly its actions, with only their declared parameters. Two parties are untrusted: the Space page, and a viewer with a portal session who posts to the action route directly. The owner's agent is untrusted to widen what is lent: it writes the actions, but only the owner, in the portal, confirms them.

**Held by construction:**

- **No argument injection.** A viewer or param value fills a whole argument, or a template slot whose value passed a strict character-set check. Templates are resolved in one pass, and quoting is the only encoding, so there is no dialect-dependent escaping to get wrong.
- **No raw output.** Only selected fields of filtered rows, or picked paths, reach the page. A result that cannot be shaped is an error. Error messages never contain row contents.
- **Fail closed.** A missing viewer attribute, a stale identity, an upstream error, a truncated or oversized result and a header mismatch are all errors, never an unfiltered or silently partial answer. Action calls run with strict HTTP, so a non-2xx response from the integration is an error rather than an empty result.
- **Deny by default.** A condition leaf with a missing or null operand is false, including under `ne` and `not`. A group the viewer does not hold and an action that does not exist give the same answer.
- **Spreadsheet and chat syntax is neutralised.** Free text written by a viewer into a sheet cannot start a formula, and text sent to Slack cannot carry `<`, `>` or `&` markup, because the write tools declare a text-sink hint.
- **Defaults cannot move.** Schema defaults are pinned into the stored arguments at deploy, so a plugin upgrade cannot change what an action sends.
- **The owner confirms the exact contract.** One hash covers the tools and the actions, for the delegation pin and for each viewer's consent. Changing any action pauses delegation and asks everyone again.

**Stated, not held:**

- **Row ownership is only as strong as edit rights on the data.** An action that returns "rows whose owner is you" trusts the owner column. Anyone who can edit the spreadsheet can re-assign a row, and the enable dialog says so.
- **A query-scoped action is not provable.** The server cannot prove that a SQL or JQL template restricts rows to the viewer. The canary, which runs the action as a viewer who does not exist and fails on any returned row, and the highlighted template in the review dialog are the checks.
- **`fail_if` and `limit_arg` are author-declared.** A tool that reports an error inside a 200 response, or truncates without a limit argument, needs them. A forgotten one gives a partial answer, never an unfiltered one.
- **Identity can be stale.** Provider-sourced groups and attributes are as old as the person's last sign-in, up to `IDENTITY_MAX_AGE_HOURS` (default 24) before an action that reads them fails with `REAUTH_REQUIRED`. Admin-set values are read on every call.
- **Display names are not identity.** Ownership is compared only with the viewer's verified email or an id attribute an admin declared, never a display name.

The identity values come from the identity provider and from admins; see [Identity: groups and attributes](admin.md#identity-groups-and-attributes). `SPACES_DELEGATED_RAW_CALLS=true` restores raw delegated calls for Spaces without actions and brings back the old exposure: leave it off.

## Logging

Fastify's logger redacts `Authorization`, `x-workbench-api-key`, `?token=`, and
`?cdpToken=`. `req.url` is deliberately **not** redacted, for traceability — so
avoid putting secrets in query strings and be deliberate about who can read the
logs.

Tool executions, `curl_session` mints and proxied curl requests are recorded
separately in the audit log, which is configurable —
see [observability](observability.md). With `AUDIT_PAYLOAD` on, the audit log also
holds tool-call arguments and results, so it can contain users' data: credential-named
fields, credentials inside URLs and query strings, `Bearer` / `Basic` values and binary
data are stripped, but a bare secret typed into an ordinary field is recorded as sent.
Treat the audit tables and the Kafka topic with the same care as the logs.

## Operator responsibilities

- Protect `ENCRYPTION_KEY` and `SESSION_SECRET`. Losing the encryption key makes
  stored credentials unrecoverable. Disclosing it makes them decryptable.
  Disclosing `SESSION_SECRET` lets an attacker mint any of the five credentials
  derived from it — the four JWTs and the jot unlock cookie.
- Keep the database on trusted storage: restricted filesystem permissions for a
  SQLite file, restricted network and role grants for PostgreSQL.
- Terminate TLS in front of the server, and set `SERVER_PUBLIC_URL` to the
  `https://` origin — the `awb_oauth_binding` login-CSRF cookie only gets its
  `Secure` flag when that value starts with `https://`.
- **Set the portal's own response headers at the proxy.** The server sets security
  headers on exactly two response families: jot responses (a `sandbox` CSP,
  `nosniff`, `X-Frame-Options: SAMEORIGIN`, `Cross-Origin-Resource-Policy`) and the
  OAuth redirect interstitial (its own CSP plus `X-Frame-Options: DENY`). The
  portal SPA, `/api/*`, and `/mcp` get none — no CSP, no HSTS, no frame
  protection. Add `Strict-Transport-Security`, a `Content-Security-Policy`, and a
  frame-ancestors or `X-Frame-Options` policy in front of the server.
- Treat `/metrics` as internal. It is unauthenticated.
- Rate-limit `POST /register` at the proxy on an internet-facing deployment.
- Rotate per-plugin OAuth client secrets on your own schedule. The server reads
  them from the environment and never stores them.
- Review anything you put in `PLUGINS_DIR`, and mount it read-only.
- Remember that `BROWSER_PROFILE_TTL_DAYS` (default 30) **deletes** an idle
  browser profile, logging that user out of every cookie-auth integration.
