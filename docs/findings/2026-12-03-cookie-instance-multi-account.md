# Cookie integrations: per-connection instance and several accounts

Cookie auth was fixed at manifest load: one `loginUrl`, one `targetDomain`, one
row per person. A Grafana per environment (prod, UAT, payments) needs a different
host per connection and, with `MULTI_ACCOUNT_ENABLED`, one account per host.

## What changed

- `CookieConfig.instance` (same shape as the OAuth one). The connection keeps the
  chosen origin as `config.instanceUrl`, beside the auto-reconnect state that
  already lived in `connections.config`.
- One resolver, `resolveCookieAuth(auth, instanceUrl)` in
  `auth/cookie-instance.ts`, used by connect, capture, `ctx.http()` and the
  reconnect runner. It returns the manifest object itself when there is no
  instance block or no instance URL, so existing cookie plugins take exactly the
  old path. With one: host and cookie domains become the instance host, absolute
  URLs on the default host get the instance origin, `/` paths in `goto`/`waitUrl`
  resolve against it, `allowHosts` (the IdP) stays.
- Cookie functions (`storeCookies`, `getCookies`, `deleteCookies`,
  `hasValidCookies`, reconnect state, `reconnectSession`, `ensureCookieSession`)
  take an optional connection selection. Omitted is the old one-row query
  (`ORDER BY is_default DESC, id ASC LIMIT 1`), unchanged.
- `selectAccount` no longer excludes cookie integrations, so `account` routes a
  call to one cookie row and `createContext` reads that row's cookies and config.

## Decisions

- **The connect plan is kept server-side.** A cookie connect is two requests
  (start opens the login page, capture stores). Which instance was opened and
  which row the cookies go to is decided at start and kept in the same
  process-local map as the connect lock (`connect-lock.ts`, same TTL): capture
  runs on the process that owns the chromium anyway, and taking the instance
  from the capture request would let it differ from the page the person logged
  in to. With no plan (expired, other process), capture re-plans with no new
  instance: flag off keeps the row's stored instance, flag on reconnects the
  default.
- **A reconnect never takes a new instance.** It opens the row's own; the portal
  does not prompt for it.
- **Allow policy differs from OAuth.** OAuth instances receive the shared client
  secret, so they must be allow-listed. A cookie instance receives only the
  person's own session for that host, so with no `<PREFIX>_ALLOWED_INSTANCES`
  any public https origin is accepted. Shape rules are shared
  (`normalizeInstanceUrl`, moved to `auth/instance-url.ts`), and a host the
  agent browser guard refuses (admin blocklist, internal names, names that
  resolve to loopback; `isBlockedAgentRequest`) is refused too, because
  `ctx.http()` makes server-side requests there. The DNS check is at connect
  time only (rebinding later is possible): set the allowlist where that matters.
- **One account per host.** The capture chromium profile is per person, so two
  identities on one host share browser cookies and the second login replaces the
  first. Adding an account for an origin that already has one is a 409
  `INSTANCE_ALREADY_CONNECTED`, checked at start and again at capture.
- **Runner memory keyed by host, not row id.** The in-process copy of the last
  recipe run exists so an agent cannot delete and re-import a row to reset the
  cooldown. A row id changes on re-import, a host does not, and one account per
  host makes the host a stable key. Without an instance it is the same single
  key per person and integration as before.
- New accounts are labelled with the instance host; the first takes the alias
  `default` like every first account.

## Not covered

Spaces and the curl proxy stay on the default cookie account (no pin). A
connect link carries no instance (an add opens the default instance). The
portal auto-reconnect panel edits the default account's bindings; other
accounts' bindings are set with `?connectionId=` on the same endpoint.

## Follow-up: Set-Cookie and session refresh (Grafana token rotation)

Verified live: about 10 minutes after login, every Grafana 10+ API call with the
captured `grafana_session` answers
`401 {"message":"Unauthorized","messageId":"session.token.rotate"}`. A browser
recovers by calling `POST /api/user/auth-tokens/rotate` with its cookies; the
response sets fresh `grafana_session` and `grafana_session_expiry`. `ctx.http()`
never kept a `Set-Cookie` and had no light refresh step, so each connection went
dead and fell through to the full browser reconnect recipe.

- **Set-Cookie is kept, browser-like** (`auth/set-cookie.ts`,
  `absorbSetCookies` in `auth/cookie.ts`). After every cookie `ctx.http()`
  response (and the refresh response) each `Set-Cookie` is parsed against the
  request URL: no `Domain` means the request host (stored without a dot, as
  chromium does), a `Domain` that does not domain-match the request host is
  ignored, default path per RFC 6265. Kept only when its domain is
  `targetDomain`/`cookieDomains` or under one, the rule capture already uses, so
  nothing is stored for other hosts. Max-Age wins over Expires; Max-Age <= 0 or a
  past Expires deletes.
- **Merge, not replace.** The row is re-read and updated by name + domain +
  path, then written (cookies and `updated_at` only) when something changed.
  Concurrent writers: last write wins per cookie, unrelated cookies survive. The
  leading dot is not part of the key: the header builder sends `.host` and
  `host` cookies to the same host, so two copies of one name would replay the
  stale value beside the fresh one. The row is the selected connection's
  (`connectionId`), else the legacy default-row lookup. A failed write never
  fails the call.
- **`session.refresh`** (`auth/cookie-refresh.ts`). Matched on status
  (default `dead.status`) and, if set, `bodyIncludes` read from a clone, so the
  handler's response stays readable. The refresh is sent to
  `connectionOrigin()` (the instance when there is one) with the latest stored
  cookies and `redirect: "manual"`. On a 2xx it clears `deadAt` and the call is
  retried once with a replayable body. It is checked before `session.dead`,
  never writes `last`/`recipeAt` and never consults the cooldown, because it
  types nothing. Failure (non-2xx, network error) or a retry that still matches
  `dead` falls through to the unchanged dead/reconnect path.
- **Single-flight per connection, per process** (a module map keyed by user,
  integration and connection id). Ten concurrent calls on a rotated token send
  one rotate. Across processes or for a call that arrives just after the flight
  settled, a second rotate can happen; Grafana accepts rotating the fresh token,
  so no cross-process lock (unlike the OAuth refresh lock) was added.
- **Streamed body:** the refresh still runs, the original 401 is returned, and
  the session is not marked dead (it is alive again).
- **Validation** sits next to the recipe check (`validateCookieRefresh` in
  `shared/reconnect.ts`, called by `stripInvalidRecipe`): `path` must start with
  a single `/` with no whitespace or backslash (so it cannot name another host),
  `method` GET or POST, `when.status` HTTP codes, `bodyIncludes` non-empty. A bad
  block is dropped alone, a valid recipe stays.
- `method` defaults to GET (like `probe`); Grafana needs `method: "POST"`.

## Follow-up: a login on another host was captured as a reconnect of the default

Seen live with the flag on, one Grafana account (default, UAT host). *Add
account* for a new host was cancelled, *Add account* for the UAT host got the
409, then the person clicked the page-level **Reconnect** (shown while there is
one account), typed the new host into the instance prompt and logged in there.
Capture answered 200 and nothing new was stored: the UAT row's cookies were
rewritten with the same values and the new login was dropped.

Three faults lined up:

- **Portal.** The page-level Reconnect (and Reconnect in the Apps quick view)
  called `connect()` with no intent. For an integration with `instance` that
  always opened the instance prompt and then the legacy
  `GET /api/auth/:integration?instanceUrl=...`, flag or no flag.
- **Server.** With the flag on, the legacy route with no intent planned a
  reconnect of the default account and ignored `instanceUrl` (the "a reconnect
  never takes a new instance" rule above), so the live view opened the typed
  host while capture was planned for the default's host.
- **Capture.** The chromium profile is per person and still held the UAT
  cookies, so a capture filtered to the UAT host found cookies and passed the
  zero-cookie rule.

Fixes:

- **Portal** (`useConnectFlow`). With the flag on, a cookie connect that names
  no account resolves one first (`GET .../accounts`): no account is an add
  (prompt, then `intent=add` with the typed URL); otherwise a reconnect of the
  default account by id, with no prompt and no URL. Several accounts and no
  default: an error asking to pick one in the Accounts list. A reconnect never
  sends an `instanceUrl`. A 409 from start is shown as the error, nothing falls
  back to another route. Flag off is unchanged (legacy route, prompt).
- **Server** (`planCookieConnect`, flag on). A request `instanceUrl` is never
  dropped silently. With no intent (the legacy route) it chooses the account:
  the one already on that origin is reconnected, else a new account is added
  for it. With `reconnect:<id>` it must normalize to that account's own origin,
  else `400 INSTANCE_MISMATCH`. Treating it as an add (rather than refusing)
  matches what the portal sends now: it only reaches the legacy route with an
  `instanceUrl` from an old portal build, or a first connect, where add is
  right. The 409 now names the account (`... as account "<label>"`).
- **Capture** (`commitCookieConnect`). After the zero-cookie rule, the live
  tab's URL is read (`Target.getTargetInfo` on the default tab). When its host
  is outside the plan's `targetDomain`/`cookieDomains`, capture is refused with
  `409 WRONG_HOST` ("You are signed in to <tab host>, but this connection is
  for <planned host>..."), unless the tab is on a `reconnect.allowHosts` page
  (the IdP) and at least one captured cookie for the planned host is new or
  changed against the target row (compared by name, domain without the
  leading dot, path and value; an add has no row, so everything is new). A tab
  that cannot be read or is not http(s) is not checked, so the rule only adds
  refusals. The reconnect runner does not use this path.

## Follow-up: passkey prompts hung the capture login

A login page that calls `navigator.credentials.get()` or `.create()` (Google,
Grafana.com "Sign in with a passkey") makes chromium open its native passkey
dialog. It is browser UI, not page content: the live view (a CDP screencast of
the page) never shows it and nothing can dismiss it, so the person sees a page
that does nothing. Measured in the server's chromium (playwright
chromium-1243, `--headless=new`) on an `http://localhost` page: `get()` and
`create()` with `timeout: 60000` were both still pending after 90 seconds. The
request's own timeout does not end it.

Fix (`BROWSER_DISABLE_PASSKEYS`, default on): the network guard's auto-attach
hook (`installBrowserNetGuard`, `auth/agent-net-guard.ts`) already sees every
target before it runs, the default tab, agent tabs, popups, out-of-process
iframes and the private reconnect tabs alike, so `auth/passkey-suppress.ts` is
called there for every `page` and `iframe` target, before
`Runtime.runIfWaitingForDebugger`: `WebAuthn.enable {enableUI: false}`, then
`WebAuthn.addVirtualAuthenticator`. A failure is logged at debug and the target
is guarded and resumed as before.

The authenticator options were chosen by measurement (get and create, each with
`userVerification` preferred, discouraged and required):

| Options | `get()` | `create()` |
|---|---|---|
| none (native UI) | pending at 90 s | pending at 90 s |
| `WebAuthn.enable` only, no authenticator | pending | pending |
| ctap2 internal, `automaticPresenceSimulation: false`, `isUserVerified: false` | pending | pending |
| same, `automaticPresenceSimulation: true`, `isUserVerified: true` | NotAllowedError (preferred); **succeeds** once a credential exists | **succeeds**: registers a credential |
| **chosen**: ctap2 internal, resident key, UV capable, `automaticPresenceSimulation: true`, `isUserVerified: false` | NotAllowedError, 3 to 16 ms | NotAllowedError, 4 to 7 ms, all three UV modes |

Without presence simulation chromium waits for a touch that never comes, which
is the same hang. With UV passing, `create()` registers a credential the site
would store against the account. The chosen set fails both, and
`WebAuthn.getCredentials` on the authenticator afterwards returns none.
`isUserConsenting: false` changed nothing here. The real-chromium e2e
(`reconnect.chromium.test.ts`, `TEST_CHROMIUM=1`) pins it for the default,
agent and private tabs (both calls reject in under 2 s) and the flag-off hang.

Notes: `localhost`, not `127.0.0.1`, for a WebAuthn fixture (an IP address is
not a valid RP ID). A cross-origin iframe's `get()` fails with `SecurityError`
and its `create()` with `NotAllowedError` without any of this; the hook covers
iframe targets anyway. A person whose only sign-in is a passkey still cannot
log in in the capture browser; they now get the site's fallback instead of a
frozen page.

## Review fixes

A review of the branch found the gaps below. Each is fixed with tests unless
it is listed under known limits.

- **An agent could choose the instance (security).** `refusedWithoutPortal`
  only gates with the flag on and two or more accounts, and the connect start
  and capture routes take an API key. With the flag off, or with 0 or 1
  accounts, an agent could pass `instanceUrl=https://<host it controls>`:
  capture rewrote `config.instanceUrl` and kept the reconnect bindings, so the
  next auto-reconnect typed the vault password into that host. Or
  `instanceUrl=https://<a site the person is signed in to>`: capture took that
  site's cookies from the profile, and session export (API key accepted) handed
  them out. Now (`api/routes.ts`): a connect start that carries `instanceUrl`
  needs a portal session (`refusedInstanceWithoutPortal`), in both flag states
  and whatever the account count; a capture whose plan would add an account on
  an origin other than the manifest default, or move the one row (flag off) to
  another origin, needs one too (`planMovesInstance` in `cookie-connect.ts`,
  `refusedPlanWithoutPortal`, on `/api/auth/cookie/:i/capture` and
  `/api/connect/capture`). An agent can still start and capture a plain
  reconnect of the row it has, and a first account on the default origin.
  `POST /api/auth/plugin/:i/start` was portal-only already. When a row's origin
  changes, `setConnectionInstanceUrl` drops `bindings`, `last`, `recipeAt` and
  `deadAt` (`clearedAt` stays). Session export of a row whose host is not the
  manifest default answers `403 PORTAL_SESSION_REQUIRED` to anything but a
  portal session.
- **Ports were dropped.** `connectionOrigin` rebuilt `https://<targetDomain>`,
  so refresh and the reconnect probe went to `:443` for an instance on `:8443`.
  `cookieOrigin(auth, instanceUrl)` returns the full origin: the instance, else
  the default instance, else the `loginUrl` origin when it is on
  `targetDomain`, else `https://targetDomain`. Used for refresh and the probe.
  Chosen over an `origin` field on the resolved `CookieConfig` so the shared
  manifest type does not grow a field plugins could set. The one-account check
  compares hosts (`connectionHost`), since cookies ignore the port.
- **The private-address check was incomplete.** `isPrivateHost` missed CGNAT,
  NAT64 and more, and connect time only asked whether the name resolved to
  loopback. `isPrivateAddress` (`instance-url.ts`, a `net.BlockList`) covers
  this network, RFC 1918, CGNAT, loopback, link-local, IETF and documentation
  ranges, benchmarking, multicast, reserved, unspecified, unique local,
  site-local, discard, and IPv4-mapped, IPv4-compatible, NAT64 (`64:ff9b::/96`,
  and `64:ff9b:1::/48` as private) and 6to4 forms judged by their IPv4 address.
  `isPrivateHost` uses it for literals (OAuth and the custom-app SSRF check get
  the wider ranges too). A cookie instance that is neither listed nor the
  default is resolved (`dns.lookup`, all addresses) and refused if any address
  is private or the name does not resolve. Listed origins skip it: the
  allowlist is the documented way to use an internal instance. The sync checks
  (shape, allowlist membership when set, browser blocklist) plus the resolve
  run again before every `ctx.http()` call on a stored instance (once per call,
  covering its refresh and retry), before the reconnect probe, and before a
  recipe types anything (`HOST_NOT_ALLOWED`, no run recorded). DNS is not
  pinned: undici is not a direct dependency of the server, and threading a
  dispatcher with a custom `lookup` through every `fetch` was more than this
  fix needed. Residual: a rebinding answer between the check and fetch's own
  lookup. The error text no longer promises "any public https origin" and
  names the allowlist.
- **Set-Cookie without Path.** The default path made a second cookie of the same
  name, and the header builder sent every path in stored order. Now the header
  follows RFC 6265 5.4: only cookies whose path matches the request path, longer
  paths first, then stored order (a replaced cookie keeps its place). A
  `Path`-less refresh cookie set at `/api/session/renew` is not sent to `/api/x`
  (a browser would not either) and goes before the older `Path=/` copy where
  both match. Grafana sets `Path=/`, so its rotation is unaffected.
- **Refresh default trigger.** Without `when`, `matchesRefresh` used
  `dead.status` alone, so any 302 (not only the login redirect) triggered a
  refresh and a body re-send. It now uses the full `matchesDead` predicate.
  After a refresh that answered 2xx but whose retry still matched `when`,
  refreshes for that row stop for 60 s (`REFRESH_HOLD_MS`, per process).
- **Absorb raced store.** `absorbSetCookies` read, merged and wrote the row,
  so a capture landing in between was overwritten with the old jar. Now a
  per user+integration lock in the process is shared by `storeCookies` and
  `absorbSetCookies`, and the merge's UPDATE is a compare-and-swap on the
  ciphertext it read (`WHERE id = ? AND cookies = ?`; each encryption has a
  fresh IV, so any other write changes it), redone once on a fresh read.
  `updated_at` is in seconds, too coarse for a CAS, and no version column was
  needed, so there is no migration. Each full store stamps `storedAt` (ms) in
  the encrypted jar JSON; `ctx.http()` and refresh pass the `storedAt` of the
  jar the request carried, and deletions (`Max-Age<=0`, past `Expires`) in a
  response to an older jar than the stored one are skipped. New values from
  such a response still land.
- **Refresh robustness.** The refresh fetch has `AbortSignal.timeout(10_000)`.
  The single-flight key is the resolved row id, so a call with no selection and
  one naming the default row by id share one flight.
- **Default row mismatch.** `getCookies` and the reconnect state used
  `ORDER BY is_default DESC, id ASC LIMIT 1` while `getConnectionConfig` used
  `resolveConnectionId`, which answers none for several accounts and no
  default (flag on). Cookies, config, absorb and reconnect state now all use
  `resolveConnectionId` (`cookieRowId`, `state.ts readRow`); the state update
  writes by the id it read.
- **Passkey calls could hold a target paused.** `suppressPasskeys` runs before
  `Runtime.runIfWaitingForDebugger`; both WebAuthn calls now share a 2 s bound
  (`__passkey.timeoutMs`), after which the target is resumed without them.
  The real-chromium test adds get() and create() with `userVerification`
  required, preferred and discouraged (each rejects with NotAllowedError in
  under 2 s) and reads `WebAuthn.getCredentials` on every authenticator the
  session added: none holds a credential.
- **Portal add prompt.** *Add account* pre-filled `instance.default` even when
  that host already had an account, so Continue went straight to 409. The
  accounts list now carries `instanceHost` for cookie integrations with an
  instance; when the default's host is taken the field starts empty with the
  default as placeholder and Continue is disabled until a URL is typed. The
  first connect still pre-fills.

### Second review round

- **DNS re-check cost and error meaning.** The resolve before each
  `ctx.http()` on an unlisted instance was an uncached `dns.lookup`, and any
  lookup error (a transient `EAI_AGAIN` too) became `INSTANCE_NOT_ALLOWED`.
  Now the verdict is cached per host in the process (`cookie-instance.ts`,
  `instanceRequestError`): "allowed" for 60 s, "refused" for 10 s, at most
  1000 hosts (expired entries swept, then the oldest dropped), no explicit
  invalidation. The sync checks (shape, allowlist, blocklist) are not cached
  and still run on every call, so a policy change applies at once. Only
  `ENOTFOUND`/`ENODATA` mean "does not resolve" (a refusal); any other lookup
  error is `INSTANCE_DNS_UNAVAILABLE`, retryable, never cached and not worded
  as a policy block. Connect time looks up afresh and answers it as `503
  INSTANCE_DNS_UNAVAILABLE`. The reconnect runner does not guess on it: a fast
  path whose probe could not be sent, or the check before the recipe, returns
  `INSTANCE_DNS_UNAVAILABLE` with nothing typed and no `last`, `recipeAt` or
  run memory written (so no cooldown); only `deadAt` is set, so the next call
  tries again. The residual grows a little: an "allowed" verdict is reused for
  up to 60 s on top of fetch's own lookup. The allowlist stays the control.
- **Relative goto dropped the port.** `runStep` built
  `https://<targetDomain><goto>` for a `/` goto on a row without an instance
  (with one, `resolveCookieAuth` already makes it absolute). It now uses the
  connection's `cookieOrigin`, so a `:8443` default keeps its port.
- **Wider private ranges reach OAuth and custom apps too.** `isPrivateHost`
  is shared, so since the first round it also refuses OAuth instance and
  custom-app IP literals in 100.64.0.0/10 (CGNAT), 198.18.0.0/15
  (benchmarking) and 192.0.0.0/24 (IETF), unless the existing private-host
  allowlists allow them: `CUSTOM_APP_ALLOWED_HOSTS` for custom apps; for an
  OAuth instance none can, since `<PREFIX>_ALLOWED_INSTANCES` entries pass
  the same literal check. A deployment that pointed either at such a literal
  must use a name.
- **Trailing dot.** `normalizeInstanceUrl` drops one trailing dot of the
  host, so `https://h.example.com.` and `https://h.example.com` are one origin:
  one account per host holds (`assertOriginFree`), and `ctx.http()` treats
  them alike. OAuth instances get the same normalization.
- **Exact origin for an instance row.** `ctx.http()` on a row with an
  instance accepts only that origin (scheme, host, port): not its subdomains,
  not another port, not http. A row without an instance keeps the manifest's
  `targetDomain` + `cookieDomains` suffix rule.
- **Repeated `instanceUrl`.** `?instanceUrl=a&instanceUrl=b` parses to an
  array and reached `.trim()` (500). Every route that reads it
  (`GET /api/auth/:i` for cookie and OAuth, `POST /api/auth/plugin/:i/start`)
  now answers `400 INVALID_INSTANCE_URL` for anything but one string.
- **Legacy jars had no stale-delete protection.** A request sent with a jar
  without `storedAt` passed `sentJarAt: undefined`, which applied every
  deletion. Unknown age now counts as 0: deletions in a response to such a jar
  are skipped once a stamped jar is stored; a stored legacy jar still takes
  them.
- **Manifest instance on another host.** `stripInvalidRecipe` now also runs
  `validateCookieInstanceBlock` (`shared/reconnect.ts`): the host of
  `instance.default`, and of an absolute `loginUrl`, must equal `targetDomain`
  (case-insensitive, trailing dot ignored, a port allowed). On a mismatch the
  `instance` block is dropped with a `console.error` and the plugin keeps
  working pinned to the manifest host.
- **Failing refresh retried every call.** A refresh that answered non-2xx or
  threw (network error, timeout) now holds refreshes for that row for
  `REFRESH_HOLD_MS` (60 s, per process), like a refresh that did not cure the
  response, so calls go straight to the dead path meanwhile.

### Known limits (documented, not changed)

- An instance forces `cookieDomains` to its own host and keeps only the origin
  of the URL: parent-domain SSO cookies and sub-path deployments
  (`https://host/app`) are not supported.
- `assertOriginFree` is a check followed by an insert, so two portal adds for
  one host at the same moment can create two rows. Portal-only and rare.
