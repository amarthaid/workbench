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
