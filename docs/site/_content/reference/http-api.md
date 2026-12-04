---
title: HTTP API
description: Every HTTP route the server exposes, with its auth scheme, request and response shapes, and notable error codes.
---

Everything runs on one Fastify instance listening on `0.0.0.0:$PORT`. Registration
order matters, because it decides route precedence and which content-type parser
wins:

```mermaid
flowchart TB
  A["/api/* portal routes"] --> B["OAuth 2.1 server + /oauth/callback"]
  B --> C["/metrics + hooks"]
  C --> D[CDP live-view bridge]
  D --> F["POST /mcp"]
  F --> F2["/rest/:integration"]
  F2 --> G["/c/:integration/* curl proxy"]
  G --> H["/j/* jots"]
  H --> I[portal static + SPA fallback]
```

The portal is registered last, so API, MCP, and CDP routes always win and the SPA
fallback only catches genuine client-route 404s.

## Auth schemes

Six distinct credentials exist. Confusing them is the main hazard when reading this
page.

| Scheme | Carrier | Used by |
|---|---|---|
| Portal session JWT | `Authorization: Bearer <jwt>` | protected `/api/*` routes |
| Workbench API key | `x-workbench-api-key: <hex>` | protected `/api/*` routes, `/mcp`, `/rest/*` |
| OAuth 2.1 access token | `Authorization: Bearer <jwt>` | `/mcp` and `/rest/*` only |
| Connect JWT (link claim) | request body `token`, alongside a portal session | `/api/connect/redeem`, `/api/connect/capture` |
| Curl-session JWT | `Authorization: Bearer <jwt>` | `/c/:integration/*` |
| Jot password cookie | `Cookie` | `/j/:name/*` on password-gated jots |

**The `/api/*` precedence rule:** the shared authenticator checks
`x-workbench-api-key` **first**, then falls back to `Authorization: Bearer` treated
as a *portal session JWT only*.

> [!WARNING] An OAuth access token does not authenticate `/api/*`
> The `/api/*` authenticator never tries the access-token verifier. Only `/mcp`
> accepts an OAuth 2.1 Bearer. Sending one to `/api/integrations` gets a 401.

Protected routes answer 401 `{ "error": "Unauthorized" }`.

## Portal auth and identity

| Method | Path | Auth | Request | Response | Errors |
|---|---|---|---|---|---|
| GET | `/api/auth/providers` | none | — | `{ providers: string[] }` — `"google"` when `GOOGLE_CLIENT_ID` is set, `"keycloak"` when all three Keycloak vars are set | — |
| GET | `/api/auth/google` | none | — | `{ url }` | 503 if `GOOGLE_CLIENT_ID` unset |
| GET | `/api/auth/keycloak` | none | — | `{ url }` | 503 if not configured |
| GET | `/api/auth/google/callback` | provider redirect | query `code`, `state`, `error`; cookie `awb_oauth_binding` | 302 to `PORTAL_URL#token=<sessionJWT>`, or 302 to the MCP client's `redirect_uri` when `state` carries a ticket | 400 on provider `error`, missing `code`, or failure |
| GET | `/api/auth/keycloak/callback` | provider redirect | query `code`, `state`, `error` | 302 to `PORTAL_URL#token=<sessionJWT>` | 400 |
| GET | `/api/auth/me` | session or api-key | — | `{ id, email, isAdmin, canCreateCustomApps, multiAccountEnabled, sessionTransferEnabled }` | 401, 404 |
| GET | `/api/activity` | session or api-key | query `limit`, `cursor`, `integration`, `status`, `since`, `until`, `delegated`, `space`, `auth`, `person` (a `since` range is capped at 90 days) | `{ stored, events[], next_cursor }` for the caller's own calls and delegated calls they are part of; `auth_method`, `client_name`, `source_ip` and `user_agent` are null on a call someone else made through the caller's Space | 400 (`invalid_status`, `invalid_since`, `invalid_until`, `invalid_range`, `range_too_large`, `invalid_delegated`, `invalid_space`, `invalid_auth`, `invalid_person`), 401 |
| GET | `/api/activity/people` | session or api-key | query `since`, `until` | `{ stored, people: [{ email, count }] }`, the other parties on the caller's delegated calls, max 50 | 400, 401 |
| GET | `/api/admin/overview/instance` | session only, admin | — | `{ version, db_backend, cluster_enabled, audit_log_dest, audit_stored, user_count, admin_count }` | 401, 403 |
| GET | `/api/admin/overview/activity` | session only, admin | query `limit`, `cursor`, `integration`, `status`, `email`, `since`, `until`, `delegated`, `space`, `auth` (a `since` range is capped at 90 days, 400 `range_too_large`) | `{ stored, events[], next_cursor }`; each event carries `user_id`, `user_email`, `has_payload`, `source_ip`, `user_agent`, `auth_method`, `client_id`, `client_name` | 400, 401, 403 |
| GET | `/api/admin/overview/activity/:id/payload` | session only, admin | — | `{ audit_id, args, args_truncated, args_bytes, result, result_truncated, result_bytes }`; each read writes an `ADMIN_AUDIT_PAYLOAD_VIEW` audit event | 400 `invalid_id`, 401, 403, 404 `not_found` |
| GET | `/api/admin/overview/connections` | session only, admin | — | `{ integrations: [{ integration, connected, needs_reconnect }] }` | 401, 403 |
| GET | `/api/admin/overview/custom-apps` | session only, admin | — | `{ apps[], total }` | 401, 403 |
| GET | `/api/admin/overview/browser-profiles` | session only, admin | — | `{ profiles[] }` | 401, 403 |
| GET | `/api/admin/spaces/search` | session only, admin | query `q` (2 to 64 characters), `limit` (max 20) | `{ spaces: [{ name, title, owner_email }], has_more }`, name prefix first | 400 `invalid_q` / `invalid_limit`, 401, 403 |
| GET | `/api/admin/spaces` | session only, admin | query `q` (name prefix or title, at most 64 characters), `limit` (default 24, max 100), `cursor` | `{ spaces: [{ name, title, description, owner_email, visibility, updated_at, share_count, favorite_count, openers_30d, openers: [{ email, last_opened_at }] }], has_more, next_cursor }`, newest updated first; `openers` holds at most 50, `openers_30d` is the true count | 400 `invalid_q` / `invalid_limit` / `invalid_cursor`, 401, 403 |
| GET | `/api/admin/users` | session only, admin | — | `{ users: [{ id, email, created_at, disabled_at, has_api_key, connection_count, custom_app_count, last_activity }], total }` | 401, 403 |
| POST | `/api/admin/users/:id/disable` | session only, admin | — | `{ ok: true }` | 400 `cannot_disable_self` / `cannot_disable_admin`, 401, 403, 404 |
| POST | `/api/admin/users/:id/enable` | session only, admin | — | `{ ok: true }` | 401, 403, 404 |
| POST | `/api/admin/users/:id/revoke-key` | session only, admin | — | `{ ok: true }` | 401, 403, 404 |
| GET | `/api/admin/config` | session only, admin | none | `{ integrations: [{ name, display_name, enabled }], browser_blocked_domains, browser_allowed_domains, space_origins: [{ origin, uses: ("embed" \| "media" \| "code" \| "link")[], added_by, added_at }], session_transfer_enabled }` | 401, 403 |
| PUT | `/api/admin/config/integrations/:name` | session only, admin | `{ enabled: boolean }` | `{ ok: true }` | 400, 401, 403, 404 `unknown_integration` |
| PUT | `/api/admin/config/custom-apps` | session only, admin | `{ mode: "all" \| "none" \| "allowlist", user_ids? }` | `{ ok: true }` | 400 `invalid_policy` / `unknown_user`, 401, 403 |
| PUT | `/api/admin/config/browser-blocked-domains` | session only, admin | `{ domains: string[], allowed?: string[] }` (each a whole list, max 1000; `allowed` omitted = unchanged) | `{ ok: true }` | 400 `invalid_body` / `invalid_domains` (with `invalid[]`), 401, 403 |
| PUT | `/api/admin/config/session-transfer` | session only, admin | `{ enabled: boolean }` | `{ ok: true }`; audited as `ADMIN_SESSION_TRANSFER_SET` | 400 `invalid_body`, 401, 403 |
| PUT | `/api/admin/space-origins` | session only, admin | `{ origins: [{ origin, uses }] }` replaces the whole list (max 100; `origin` an https origin or origin plus path prefix, max 200 characters; `uses` a non-empty subset of `embed`, `media`, `code`, `link`) | `{ space_origins: [...] }` as in `GET /api/admin/config`; `added_by` and `added_at` are kept for unchanged origins and stamped for new ones; one audit row per add, removal and change of uses | 400 `invalid_body` / `invalid_origins` (with a `message` naming the entry), 401, 403 |
| POST | `/api/auth/logout` | **none** | — | `{ success: true }` | — |

The session JWT arrives in the URL **fragment**, not a query parameter, so it never
reaches the server logs of the portal host.

> [!NOTE] Logout performs no auth check and revokes nothing
> `POST /api/auth/logout` has no authentication and no server-side effect. Sessions
> are stateless JWTs with no revocation list, so logout is a client-side contract:
> the portal drops the token from `localStorage`. A leaked session JWT stays valid
> for its full 24 hours.

The Google callback's ticket branch is the SSO bridge for MCP OAuth — see
[MCP endpoint](mcp-endpoint.md).

## API keys

All four require a session JWT or an existing API key.

| Method | Path | Response | Errors |
|---|---|---|---|
| POST | `/api/keys` | `{ apiKey }` — mints or rotates; the plaintext is returned here and also stored encrypted | 401 |
| GET | `/api/keys` | `{ hasKey: boolean }` | 401 |
| GET | `/api/keys/reveal` | `{ apiKey }`, decrypted | 401; 404 `{ error: "No key set." }` |
| DELETE | `/api/keys` | `{ success: true }` | 401 |

A key is 32 random bytes in hex. It is stored three ways: a bcrypt hash, a SHA-256
hash for the indexed lookup, and an AES-256-GCM ciphertext so the owner can reveal it
again.

## Integrations and connections

| Method | Path | Auth | Response |
|---|---|---|---|
| GET | `/api/integrations` | yes | `{ integrations: [{ name, version, displayName, description, categories, logo, authType, instance?, apikeyFields?, toolCount, configured }] }` |
| GET | `/api/integrations/:integration` | yes | Same fields minus `toolCount`/`configured`, plus `tools: [{ name, description }]`. 404 for an unknown name |
| GET | `/api/integrations/:integration/logo` | **public** | Image bytes, `Cache-Control: public, max-age=86400`. 404 `{ error: "No logo" }` |
| GET | `/api/connections` | yes | `{ connections: [{ name, connected }] }` |
| DELETE | `/api/connections/:integration` | yes | `{ success: true }`. 404 unknown; **400** for `auth.type: "none"` |
| GET | `/api/agents` | yes | `{ agents: [{ client_id, client_name?, scopes, connected_since, expires_at }] }` |
| DELETE | `/api/agents/:clientId` | yes | `{ revoked: <count> }` — idempotent |

`configured` reports whether the *operator* has supplied credentials: always true for
`none`, `cookie`, and `apikey`. It is true for `oauth2` only when the plugin's client-ID
environment variable is set. `connected` reports whether *this user* has a credential.

The logo route is deliberately unauthenticated so a plain `<img src>` works. Path
traversal is defused by reducing the parameter to its basename.

`/api/agents` lists OAuth clients that hold live refresh tokens on this account —
which AI clients can reach your workbench — grouped by `client_id`. Revocation
deletes refresh tokens and outstanding authorization codes. Live access tokens
survive until their TTL.

## Connecting an integration

**`GET /api/auth/:integration`** is the connect entry point. It is authenticated, and
the response is a union keyed on the integration's auth type:

| Auth type | Response | Notes |
|---|---|---|
| `none` | `{ type: "none", connected: true }` | |
| `cookie` | `{ type: "cookie", status: "login_required", cdpToken, cdpProxyUrl, loginUrl }` | Side effect: ensures the warm per-user Chromium and navigates it to `loginUrl` |
| `oauth2` | `{ type: "oauth2", url }` | Optional `?instanceUrl=` for self-hosted. **503** with the thrown message when credentials are missing |
| `apikey` | `{ type: "apikey", fields }` | The portal renders the fields |
| anything else | `{ state }` | Fallthrough: mints an auth state row and returns it. Unreachable with the shipped manifests, which declare only the four types above |

| Method | Path | Auth | Request | Response and errors |
|---|---|---|---|---|
| POST | `/api/auth/apikey/:integration` | yes | `{ values: Record<string,string> }` | `{ success: true }`. 404 if not apikey; 400 `Missing required field: <label>`; 400 `<label> must be one of: …`; 500 if the manifest declares no `secret` field |
| GET | `/api/auth/plugin/:integration/callback` | provider redirect | query `code`, `state`, `error` | 302 to `PORTAL_URL#connected=<integration>`. 400 on provider error, missing code or state, or exchange failure |
| POST | `/api/auth/cookie/:integration/capture` | yes | no body | `{ success: true, cookieCount }`. **400 when zero cookies were captured**; 404 if not cookie-auth |
| POST | `/api/auth/cookie/:integration/cancel` | yes | no body | `{ success: true }` — a deliberate no-op; the idle reaper closes the shared session |
| GET | `/api/integrations/:integration/session/export` | yes | — | `{ integration, session }`. 404 if not cookie-auth or nothing stored |
| POST | `/api/integrations/:integration/session/import` | yes | `{ session }` or a bare cookie array | `{ success: true, cookieCount }`. 400 on an empty or invalid bundle; 404 if not cookie-auth |
| POST | `/api/browser-session/reset` | yes | — | `{ success: true }`. **409** while a session is active; else 400 |
| POST | `/api/browser-session/live-url` | yes | `{ url?: string }` | `{ url }` — a portal browser page carrying a connect JWT. 400 for a non-string or non-http(s) `url`; **409** while a session is active |

The plugin OAuth callback is a single generic route. The `/plugin/` segment exists so
it cannot collide with `/api/auth/google/callback`.

> [!WARNING] The callback URL you register with a provider is `/api/auth/plugin/<integration>/callback`
> Not `/api/auth/<integration>/callback`. Registering the shorter form produces a
> `redirect_uri` mismatch at consent time.

`POST /api/browser-session/reset` wipes the whole per-user browser profile, logging
that user out of every cookie integration at once.

## Connect-link endpoints

These back the `/connect/:integration` and `/browser` portal pages. Both routes
require a portal session — `/connect/:integration` and `/browser` are wrapped in
the portal's `RequireAuth`, so a signed-out visitor is bounced to login first. The
intended destination is stashed in `sessionStorage` before the redirect and
consumed once a session exists again — both SSO callbacks land the browser on the
portal root with the session token in the URL hash, so that consumption happens
at boot in `AuthContext`, not on `/login` (which only handles a human who already
holds a session and lands there directly). Each request also carries the
connect-link JWT (from the page's `?t=` query param) in the body, and the server
403s if the link's `userId` does not match the signed-in session.

| Method | Path | Carrier | Response |
|---|---|---|---|
| POST | `/api/connect/redeem` | portal session + body `{ token }` | oauth2: `{ type: "oauth2", url }` (the provider consent URL, built here for the first time). cookie / `__browser__`: `{ type, cdpProxyUrl, sessionId, cdpToken, ... }`, warming the browser session as part of this call. 401 `AUTH_REQUIRED`/`LINK_INVALID`; **403 `ACCOUNT_MISMATCH`**; 410 `LINK_CONSUMED` (single-use) |
| POST | `/api/connect/capture` | portal session + body `{ token }` | `{ success: true, cookieCount }`. 401 `AUTH_REQUIRED`/`LINK_INVALID`; **403 `ACCOUNT_MISMATCH`**; 404; **400 on zero cookies** |

`GET /api/connect/session` and `GET /api/connect/browser-session` are gone — both
let a token alone stand in for a person, which is what let a connect link minted
for one workbench user be redeemed by whoever opened it. `POST /api/connect/redeem`
replaces both: the provider consent URL and the warm browser session are now
side effects of a successful redeem, not something the link carries or triggers on
its own.

## CDP live-view bridge

Two path prefixes, one implementation: `/api/auth/cookie/:integration/cdp`
(cookie capture) and `/api/browser-session/cdp` (the warm session's live view).
Both are plain HTTP — there is no WebSocket anywhere in the browser-facing path.
Chromium itself only speaks CDP over a socket, but that hop is server-side.

| Method | Path | Request | Response |
|---|---|---|---|
| POST | `<base>/attach` | portal session + `Origin`, no body | `201 { sessionKey, header, keepAliveMs, maxBatch }`. Mints this user's routing key and **starts nothing**. 401 bad bearer, 403 disallowed `Origin` |
| GET | `<base>/events` | portal session + `X-Browser-Session` (`Origin` optional) | `200 text/event-stream`: `event: ready` first, then one `event: cdp` per chromium message, `event: closed` when the session ends. `: keepalive` comment every 15s. 400 `BAD_SESSION_KEY` |
| POST | `<base>/commands` | portal session + `Origin` + `X-Browser-Session` + body: one CDP command object or an array of up to 64 | `202 { sent }`. **The first one starts chromium.** 400 `BAD_COMMANDS` / `BAD_SESSION_KEY`, 409 `BROWSER_SESSION_BUSY` (spawn in flight — retry), 503 `BROWSER_START_FAILED` |
| POST | `<base>/detach` | portal session + `Origin` + `X-Browser-Session`, no body | `204`. Closes the chromium socket and retires the channel |

### Why attach starts nothing

A browser session is process-local, so across replicas every request that
touches one has to reach the replica that owns it (see
[browser session pod affinity](../field-notes/2026-09-10-browser-session-pod-affinity.md)).
`attach` is the one request that *cannot* be routed yet — the caller has no key
to route on — so it must not be the request that commits the pinned resource.
It only mints the key. The first `commands` starts chromium wherever the key
routes it, and the key keeps every later request going to that replica.

So the pod that mints is often not the pod that owns, and that is fine:
minting touches nothing.

### The routing key

`sessionKey` is `HMAC(SESSION_SECRET, userId)` — **stable per user**, not per
attach, so `attach` is idempotent. That stability is load-bearing: chromium is
one process per user holding an exclusive lock on a shared profile directory,
so two keys for one user would route to two replicas that both spawn on that
profile and fight over its `SingletonLock`.

- **It is a routing hint, not a credential.** Every endpoint authenticates the
  portal bearer first and the session it reaches is always *that bearer's own*,
  resolved from the verified userId — never from the key. A leaked key grants
  nothing on its own (401 without a bearer), and another user's key with your
  bearer is a 400 that starts nothing for either party.
- **It is required after attach.** A client that forgets it gets 400 rather
  than silently working on a single replica and failing intermittently behind
  a load balancer.
- The portal sends the same header on every other call that reaches a browser
  session — `GET /api/auth/:integration`, `POST /api/connect/redeem`,
  `.../capture`, `.../cancel`, `/api/browser-session/reset` — because those
  warm or read the browser and must land on the same replica.

### Stream lifetime

`event: ready` means *the stream is attached*, not that chromium is running —
it may not be yet. The client sends its first command on that signal, and that
command is what starts the browser.

One stream per channel, **last one wins**: a reconnecting stream takes the
channel over and the stranded one gets `event: closed`, because a refreshed tab
can arrive before the old response is noticed as dead. When the current stream
drops, the channel closes so chromium stops screencasting into nothing;
reconnecting means a fresh `attach`. A channel with no stream is reaped after
120s.

The `Origin` allowlist is exactly `PORTAL_URL` and `SERVER_PUBLIC_URL`,
normalised to `protocol//host`, and is checked before the channel map is
touched. The stream is the one route that accepts a *missing* `Origin`, because
a browser sends none on a same-origin GET; a present-but-disallowed one still
403s there, and every POST requires the header outright.

> [!WARNING] A wrong `PORTAL_URL` or `SERVER_PUBLIC_URL` breaks cookie capture
> Both variables form the live-view origin allowlist. If either does not match the
> browser's actual origin, `attach` 403s and live login capture silently fails.

## OAuth 2.1 authorization server

All unauthenticated. Full behaviour is on the [MCP endpoint](mcp-endpoint.md) page.

| Method | Path | Request | Response |
|---|---|---|---|
| GET | `/.well-known/oauth-protected-resource` | — | Resource metadata |
| GET | `/.well-known/oauth-authorization-server` | — | Authorization-server metadata |
| POST | `/register` | `{ client_name?, redirect_uris: [] }` | **201** with `client_id`. 400 `invalid_client_metadata` |
| GET | `/authorize` | query `client_id`, `response_type`, `redirect_uri`, `code_challenge`, `code_challenge_method`, `scope?`, `state?`, `resource?` | 302 to Google SSO, setting `awb_oauth_binding`. 400 `invalid_request`; 400 `unsupported_response_type` |
| POST | `/token` | form `grant_type=authorization_code` + `code`, `client_id`, `redirect_uri`, `code_verifier`; or `grant_type=refresh_token` + `refresh_token`, `client_id` | `{ access_token, token_type, expires_in, refresh_token, scope }`. 400 `invalid_grant`; 400 `unsupported_grant_type` |
| GET | `/oauth/callback` | — | Static HTML landing page |

`/oauth/callback` is the out-of-band landing page for CLI agents. It does **zero**
server-side work — no code exchange, no token storage. It renders the current URL
into an input field for a human to copy back to their agent, and ships with a strict
CSP, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`.

## The curl proxy

**`/c/:integration/*`** accepts `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, and
`OPTIONS`. It runs in its own scope with a catch-all raw-buffer body parser, so
request bytes are forwarded exactly as sent.

Auth is a curl-session token only, from [`curl_session`](meta-tools.md):

```
Authorization: Bearer <curl-session-token>
```

Failure modes, in the order they are checked:

| Status | Message |
|---|---|
| 401 | `Authorization: Bearer <curl-session-token> required` |
| 401 | `Invalid or expired curl session token` |
| 403 | `Integration "<x>" is not in this curl session` |
| 400 | `Integration "<x>" does not support curl proxy` |
| 502 | `Cannot resolve proxy base URL: <msg>` |
| 502 | `Upstream request failed: <msg>` |

The upstream base URL comes from the manifest's `proxy` block: a static `baseUrl`, or
`resolver: "instance-url"` (the connection's own instance origin plus
`proxy.pathPrefix`), or `resolver: "newrelic-region"`. The target is
`<base>/<tail>` plus the original query string.

Hop-by-hop headers **and `authorization`** are stripped from the request — the proxy
injects the real credential itself — and hop-by-hop headers are stripped from the
response. On success the upstream status and headers are returned and the body is
streamed, not buffered.

## Jots

Static artifact hosting. Full guide: [Jots](../guides/jots.md).

| Method | Path | Auth | Behaviour |
|---|---|---|---|
| GET | `/j/:name` | none | 301 to `/j/:name/`. 404 on an invalid name |
| GET | `/j/:name/*` | jot cookie when `access` is `password` | Serves files; a directory falls back to `index.html`. 404 for an invalid name, a missing manifest, a missing file, or **any request for the manifest file itself**; **403** on traversal; on a locked jot, 200 plus the unlock page for browser navigations and **401** otherwise |
| POST | `/j/:name/__auth` | password form | Sets the jot cookie (httpOnly, `SameSite=Lax`, `Max-Age=2592000`, `Secure` in production) and 302s to `/j/:name/`. **401** plus the unlock page on a wrong password; 404 invalid name or no manifest; 302 if the jot is not password-gated |
| OPTIONS | `/j/:name/*` | none | Preflight. **204** plus `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods`, and `Access-Control-Max-Age` for a public jot with `cors` enabled; **404** for every other jot, so CORS posture is not discoverable |
| POST | `/j/upload/:token` | single-use mint token in the path | Body is a gzip tarball, streamed. 200 with the commit result. **404** unknown or consumed token, or a patch whose jot no longer exists; **403** a patch whose jot changed owner; **413** `TOO_LARGE` / `TOO_MANY_FILES`, from the archive and again from the merged tree on a patch; **400** `BAD_ARCHIVE`, `NO_INDEX`, `INVALID_PATH`, or another extract error; **409** `JOT_NAME_TAKEN`; **500** `DEPLOY_FAILED` |

A token minted by `update_jot` puts the upload in **patch** mode: the live tree is staged,
the token's delete list applied, and the archive overlaid on top, so an uploaded path wins
over a delete of itself. `NO_INDEX` is still checked, but a patch normally inherits the
live `index.html`. `access` and the password hash come from the live manifest, never the
token, so an upload cannot change a jot's gating — `update_jot` writes those to the
manifest itself, at call time, before any token is minted.

Jot **content** responses carry `Content-Security-Policy: sandbox allow-scripts
allow-forms`, `nosniff`, `X-Frame-Options: SAMEORIGIN`, and
`Cross-Origin-Resource-Policy: same-origin` — that is, every served file plus the
two unlock-page responses. The bare status replies do not: the 404s, the 403 on
traversal, and the plain `401 Unauthorized` for a non-browser request to a locked
jot are sent without any of those headers. The sandbox puts a served page on an
opaque origin, so jot JavaScript cannot read app cookies or make credentialed
same-origin calls to `/api` or `/mcp`.

> [!WARNING] By default, a jot cannot fetch its own data files
> The opaque origin blocks same-origin `fetch` from the page. Inline everything a jot
> needs — it has to be self-contained, unless it opts into `cors`.

A **public** jot deployed or updated with `cors: true` instead carries
`Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin` on its
content responses, which is what lets the page fetch its own files. The `sandbox`,
`nosniff`, and `X-Frame-Options` headers are unchanged. The flag is ignored on password
jots: an opaque-origin fetch sends no cookie, so the request would 401 regardless.

The manifest file is answered with 404 rather than 403, so a probe cannot confirm it
exists.

## MCP

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/mcp` | api key, OAuth access token, or session JWT | See [MCP endpoint](mcp-endpoint.md) |

## REST tool execution

The same execution engine as `/mcp`, without JSON-RPC framing or the 60,000-character
result cap. Same three credentials, same 401 challenge.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/rest` | api key, OAuth access token, or session JWT | Integrations + this user's connection status |
| GET | `/rest/:integration` | same | That integration's tools, each with a JSON Schema |
| POST | `/rest/:integration` | same | Run a tool named in the body. See [REST endpoint](rest-endpoint.md) |

Body parsing is scoped to these routes: an empty body with a JSON content-type parses
to `{}` instead of `FST_ERR_CTP_EMPTY_JSON_BODY`, and a non-JSON content type is
refused with 415.

## Health, metrics, and the portal

**`GET /metrics`** returns Prometheus text format and is **unauthenticated**.
`onRequest`/`onResponse` hooks record `workbench_http_requests_total` and
`workbench_http_request_duration_seconds`, labelled `{method, route, status}`, for
every request except `/metrics` itself.

> [!WARNING] There is no health endpoint
> No `/health`, `/healthz`, or `/readyz` route exists, and the Docker image declares
> no `HEALTHCHECK`. An orchestrator probe has to use `/metrics` or a plain TCP check.

The built portal is served statically at `/`, with a not-found handler that returns
`index.html` for any GET **not** starting with `/api`, `/mcp`, or `/.well-known` —
those keep JSON 404s. If no portal build directory is found the static plugin returns
early, and then there is no 404 handler at all.
