---
title: Auth modes
description: The four auth types a manifest can declare — oauth2, apikey, cookie, none — with the exact manifest shape, the connect experience, and what ctx.http does for each.
---

`manifest.auth` is a discriminated union on `type`. Pick the one the target
service supports. It determines the whole connection experience and how
`ctx.http()` authenticates.

| `type` | Use when | Credential stored | `ctx.http()` attaches |
|---|---|---|---|
| `oauth2` | The service has an OAuth 2.0 app you can register | Access + refresh token, encrypted | `Authorization: Bearer <token>` |
| `apikey` | The service authenticates with a long-lived key in a header | The secret field, encrypted | `<headerName>: <key>`, verbatim |
| `cookie` | There is no API auth — only a browser login | Captured cookies | A filtered `Cookie` header |
| `none` | No credential at all | Nothing | `Bearer` from `getToken()`, which will throw |

## `oauth2`

The default choice, and what 14 of the 16 shipped plugins use.

```ts
export interface OAuthConfig {
  type: "oauth2";
  authorizationUrl: string;
  tokenUrl: string;
  scopes: string[];
  instance?: { label: string; placeholder?: string; default: string };
}
```

```ts
auth: {
  type: "oauth2",
  authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  scopes: ["https://www.googleapis.com/auth/generative-language.retriever"],
},
```

**Operator setup.** Register an OAuth app with the provider, set the redirect URI
to `${SERVER_PUBLIC_URL}/api/auth/plugin/<name>/callback`, and put the
credentials in env vars named from the plugin name (`google-gemini` →
`GOOGLE_GEMINI_CLIENT_ID` / `GOOGLE_GEMINI_CLIENT_SECRET`).

**What the user sees.** From the portal, clicking Connect redirects them to the
provider's consent screen and back. From an agent, `connect({ integration })`
returns a workbench link plus a `connectionId` to pass to `wait_for_connection` —
not the provider URL directly. The link names the workbench user the agent is
connected to; opening it while signed in as anyone else produces a mismatch page
instead of the consent screen. Only after that check passes does the server build
the provider's consent URL and send the user there.

**Refresh tokens.** `ctx.getToken()` refreshes automatically 30 seconds before
expiry, and `ctx.http()` refreshes and retries once when the upstream answers 401,
but only if a `refresh_token` was issued. That usually requires an
explicit scope. Atlassian needs `offline_access` in the scope list. Google needs
`access_type=offline`, which the server adds for you.

Add an `instance` block when the product can be self-hosted. See
[the manifest reference](manifest.md).

## `apikey`

For services authenticated by a long-lived key sent in a header. New Relic is the
shipped example.

```ts
export interface ApiKeyConfig {
  type: "apikey";
  headerName: string;      // value sent verbatim — no "Bearer " added
  fields: ApiKeyField[];   // exactly one field sets secret: true
  allowedHosts?: string[];
}

export interface ApiKeyField {
  key: string;             // form name and getConfig() key
  label: string;           // portal field label
  description?: string;    // helper text under the label
  placeholder?: string;
  secret?: boolean;        // the credential — encrypted, masked input
  options?: string[];      // renders a <select> instead of a text input
  optional?: boolean;      // may be left blank at connect time
}
```

The New Relic manifest's `auth` block, abridged (field descriptions and comments
are shortened here — read `packages/plugins/newrelic/manifest.ts` for the exact text):

```ts
auth: {
  type: "apikey",
  // NerdGraph authenticates with the user API key in the `Api-Key` header.
  headerName: "Api-Key",
  // All tool traffic goes to NerdGraph; pin the key to New Relic's hosts so it
  // can never leak to another destination.
  allowedHosts: ["api.newrelic.com", "api.eu.newrelic.com"],
  fields: [
    {
      key: "apiKey",
      label: "New Relic User API Key",
      description: "The User API key for authenticating requests to New Relic's APIs.",
      placeholder: "Enter New Relic User API Key",
      secret: true,
    },
    {
      key: "region",
      label: "Account Region",
      description: "The region of the New Relic account, either 'US' or 'EU'.",
      placeholder: "US",
      options: ["US", "EU"],
    },
    {
      key: "accountId",
      label: "Default Account ID",
      description: "Optional. The numeric account ID tools use when you don't pass accountId explicitly.",
      placeholder: "1234567",
      optional: true,
    },
  ],
},
```

**How the fields split.** Exactly one field sets `secret: true`. That value is
stored encrypted as the connection's access token and is the *only* thing
`ctx.http()` sends. Every other field is stored as per-connection config and read
back with `ctx.getConfig()[field.key]` — so a handler gets `region` and
`accountId`, but never `apiKey`.

**What the user sees.** A portal modal rendering one input per field: masked for
the secret one, a `<select>` where `options` is set, and required unless
`optional: true`. No redirect, no provider consent screen.

**What `ctx.http()` does.** Sets `headers[headerName] = <secret>` with no
transformation — no `Bearer` prefix is added. If the API wants
`Authorization: Bearer <key>`, either bake the prefix into the value the user
pastes or choose a header where the raw key is correct.

> [!DANGER] `allowedHosts` is optional, and omitting it means no host check at all
> Unlike the cookie branch, `ctx.http()` for `apikey` auth validates the host only
> when `allowedHosts` is non-empty. A plugin that passes a user- or tool-supplied
> URL to `ctx.http()` without it will forward the API key to whatever host it is
> given. Set `allowedHosts`, or guard the host in the handler.

Matching is case-insensitive, strips a leading dot, and accepts an exact host or
any subdomain of a listed host.

## `cookie`

For services with no usable API auth, where the only way in is a browser login.
The server drives a headless Chromium to the login page, the user signs in live,
and the resulting cookies are captured and stored.

```ts
export interface CookieConfig {
  type: "cookie";
  loginUrl: string;
  targetDomain: string;
  cookieDomains?: string[];
  session?: CookieSessionConfig;
  reconnect?: CookieReconnectConfig;
  instance?: { label: string; placeholder?: string; default: string };
}
```

`httpbin-cookie` is the reference plugin, kept deliberately minimal:

```ts
export default {
  name: "httpbin-cookie",
  version: "1.0.0",
  displayName: "HTTPBin (cookie demo)",
  description: "Reference cookie-auth plugin for testing.",
  // No logo on purpose — exercises the portal's default cog fallback.
  categories: ["demo"],
  auth: {
    type: "cookie" as const,
    loginUrl: "https://httpbin.org/cookies/set?session=test123",
    targetDomain: "httpbin.org",
    cookieDomains: [".httpbin.org"],
  },
};
```

Its tools are ordinary — `ctx.http()` handles everything:

```ts
export const getHeaders = {
  name: "httpbin_get_headers",
  description: "Get request headers (useful to verify Cookie header is injected)",
  integration: "httpbin-cookie",
  effect: "read",
  inputSchema: z.object({}),
  handler: async (ctx: any, _args: any) => {
    const res = await ctx.http("https://httpbin.org/headers");
    return res.json();
  },
};
```

| Field | Purpose |
|---|---|
| `loginUrl` | Where Chromium navigates when the user clicks Connect. |
| `targetDomain` | The host tools call. Always part of the allowed set. |
| `cookieDomains` | Additional domains cookies may be captured from and sent to. |
| `instance` | Optional. Ask for an instance origin at connect time (see [Per-connection instance](#per-connection-instance)). |

**No env vars needed.** There is no OAuth app to register.

**What the user sees.** A portal login view where they complete the real login
flow in a live browser session, then click Capture. From an agent,
`connect({ integration })` returns a workbench link and a `connectionId`. Opening
the link requires being signed in to workbench as the user the agent is connected
to; only then does the server warm the browser session and show the live login
view.

**What `ctx.http()` does.** Checks the URL host against `targetDomain` plus
`cookieDomains` — this check is mandatory and cannot be disabled — filters
cookies by expiry and by domain match to that host, sets one `Cookie` header, and
forces `redirect: "manual"` so the session can never follow a redirect off the
allowed hosts. Your handler sees any 3xx directly.

Cookies the upstream sets on a response are kept, like a browser cookie jar.
Each `Set-Cookie` is matched to the request host (or its `Domain` attribute,
which must domain-match that host) and kept only when that domain is
`targetDomain` or a `cookieDomains` entry (or under one), the same rule used
for sending. It is merged by name, domain and path into the cookies of the
connection that made the call (the selected account, with several), so
unrelated cookies stay. `Max-Age` and `Expires` set the expiry; `Max-Age=0` or
a past `Expires` deletes the cookie. The row is written only when something
changed. Cookies for any other host are dropped.

Sending follows RFC 6265 too: a cookie goes only to request paths its `Path`
matches, longer paths first. A `Set-Cookie` without `Path` gets the request's
directory as its path (`/api/session` for a response to
`/api/session/renew`), so it is kept beside a captured `Path=/` cookie of the
same name and is not sent to `/api/x`, exactly as a browser would do.

Writes to one connection's cookies never lose a newer jar: a merge and a full
store (capture, import, reconnect) take turns in one process, and across
processes the merge only lands if the row still holds what it read (it is
redone once on the newer row otherwise). A response to a request that was sent
with an older jar than the one stored since (a capture landed meanwhile)
deletes nothing.

> [!WARNING] `loginUrl` must be reachable from the server
> The login runs in Chromium on the workbench host, not on the user's machine. If
> the service is only reachable over a VPN, the workbench host needs that VPN.

### Auto-reconnect

A cookie session eventually dies. Declare `session` and `reconnect` on the
manifest and the server logs back in by itself, in the user's own Chromium,
captures the fresh cookies, and retries the call once. Plugins without these
blocks behave exactly as before.

```ts
export interface CookieConfig {
  type: "cookie";
  loginUrl: string;
  targetDomain: string;
  cookieDomains?: string[];
  session?: {
    probe?: { path: string; alive: number[] };        // GET, relative to targetDomain
    dead: { status: number[]; redirectTo?: string };  // redirectTo: Location path prefix
    refresh?: {                                        // see Session refresh below
      method?: "GET" | "POST";                         // default GET
      path: string;                                    // on the connection's origin, starts with "/"
      when?: { status?: number[]; bodyIncludes?: string }; // status default: dead.status
    };
  };
  reconnect?: {
    credentials?: { key: string; label: string; secret?: boolean }[];
    allowHosts?: string[];                            // hosts outside cookieDomains (the IdP)
    steps: ReconnectStep[];
    timeoutMs?: number;                               // whole run; default 30000, max 120000
  };
}
```

`session.dead` says what a dead session looks like in a `ctx.http()` response: a
status in `status`, and, when `redirectTo` is set, a 3xx whose `Location` path
starts with it. `reconnect` is rejected without `session.dead`. `session.probe`
is optional; with it, a reconnect only counts once the probe returns a status in
`alive`. Without it, success is "at least one cookie captured, and the tab has
left `loginUrl`" (its URL no longer starts with it).

**SSO.** The identity provider's session in the persistent profile usually
outlives the app session, so the recipe just clicks through:

```ts
session: { probe: { path: "/api/v1/me", alive: [200] }, dead: { status: [401, 302] } },
reconnect: {
  allowHosts: ["idp.example.net"],
  steps: [
    { goto: "loginUrl" },
    { click: "text=Sign in with SSO" },
    { click: "[data-email]", optional: true, timeoutMs: 3000 },  // account picker, sometimes
    { waitUrl: "/dashboard" },
  ],
},
```

**Username and password.** The user keeps the credentials in the workbench vault:

```ts
session: { dead: { status: [401] } },
reconnect: {
  credentials: [
    { key: "username", label: "Username" },
    { key: "password", label: "Password", secret: true },
  ],
  steps: [
    { goto: "loginUrl" },
    { fill: "#username", value: "{{cred:username}}" },
    { fill: "#password", value: "{{cred:password}}" },
    { press: "Enter" },
    { waitUrl: "/" },
  ],
},
```

**Steps.** They run in order in a dedicated private tab, under the overall
`timeoutMs` (each step defaults to 10 s; the run deadline is enforced per step).
The private tab is invisible to the `browser_*` tools and to the live view, so
an agent cannot list it, evaluate in it or attach to it while it holds a
credential. Agent tabs cannot load anything on loopback (see the browser integration page), which is
where every chromium's debugging endpoint listens (its `/json/list` would name
the private tab). The profile's password manager is turned off, so chromium never
saves a filled password.

| Step | Meaning |
|---|---|
| `{ goto }` | Navigate. `"loginUrl"`, a single-slash path on `targetDomain`, or an `http(s)` URL on an allowed host. |
| `{ click, optional?, timeoutMs? }` | Click the element. With `optional: true`, not found within the timeout means skip. |
| `{ fill, value, timeoutMs? }` | Set `value` on the field via the native value setter in an isolated world, then fire `input` and `change`. No keystrokes are typed. `{{cred:key}}` is valid only here. |
| `{ press }` | Press a key, for example `"Enter"`. |
| `{ waitFor, timeoutMs? }` | Wait for a selector to appear. |
| `{ waitUrl, timeoutMs? }` | Wait until the URL starts with a path or absolute URL. |

**Selectors** are CSS, or `text=<label>`: a case-insensitive substring match on
the visible text of `button`, `a`, `[role=button]` and `input[type=submit]`.
`text=` works for `click` and `waitFor` but not for `fill`; a fill target must be
a real, editable input. `goto` and `waitUrl` URLs may not contain whitespace or
control characters.

> [!WARNING] The host allowlist has two meanings
> Navigation may visit `targetDomain`, `cookieDomains` and `allowHosts`, and a
> subdomain of any of them. A credential is stricter: `fill` delivers it only
> when the page's hostname is an **exact** match for `targetDomain` or an
> `allowHosts` entry, the page is a secure context (`https`, or `http` on
> loopback for local testing), and the field belongs to that page's own
> document. An `http://` login page on a public host never receives a
> credential. If the login form lives on `login.idp.example.net`, list
> that exact host in `allowHosts` (or as `targetDomain`); `idp.example.net` alone
> will navigate there but refuse to type the password.

**Cooldown.** After a failed reconnect the connection is marked as needing a
manual reconnect and no further attempt runs for 10 minutes, at most six per
hour, so a wrong password or an MFA wall never hammers a login form. A
reconnect whose retried request is still refused counts as a failed attempt,
and so does a recipe run that succeeded but whose session is dead again inside
the 10 minutes: the recipe does not run twice in one window. Reusing a session
the browser profile still holds types no credential: it holds no cooldown and
still runs inside one, so such a session is never refused.
Saving new bindings, or reconnecting by hand from the portal, clears the
cooldown. A session import made with an API key or OAuth token stores the
cookies but leaves the cooldown in force, so an agent cannot loop the recipe;
disconnecting with an API key inside the cooldown is refused (`409
RECONNECT_COOLDOWN`), and the server also remembers the last run apart from the
connection, so deleting and re-importing it does not reset the clock. A reconnect
stands down without recording anything while the user is in the middle of a
portal connect (the connect link or live view), or when the browser is already
at its tab limit.

**Binding credentials.** For recipes with `credentials`, the user opens the
integration's detail page in the portal, presses *Auto-reconnect* on the
account's row in the Accounts card, picks a vault entry for each slot, and
saves. Only the entry name is stored. The binding endpoint accepts a portal
session only, never an API key or an OAuth bearer, so an agent cannot choose
which secret is typed into a login form. SSO recipes have no slots, so there is
nothing to set up. Each account row shows its own state (ready, needs
credentials, failed, session expired), and the dialog shows the last attempt in
full: reconnected, failed with a step number and reason code, or session
expired.

**Dead-session handling moves to core.** Once `session.dead` is declared, delete
any hand-rolled "session expired" throw in the plugin: core detects the dead
response, sets the connection to not connected, and either reconnects and
retries or returns the original response unchanged.

A bad recipe is dropped at load with a warning naming the step. The integration
still loads and manual connect keeps working. See the
[browser sessions guide](../guides/browser-sessions.md) for how the underlying
Chromium profile behaves.

### Session refresh

Some apps rotate the session token instead of letting it run to expiry. Grafana
10 and later answer every call with `401 {"messageId":"session.token.rotate"}`
about ten minutes after login, until the browser calls
`POST /api/user/auth-tokens/rotate`, whose response sets fresh
`grafana_session` and `grafana_session_expiry` cookies. Without a refresh step
the connection would look dead and fall through to the full browser reconnect.
Declare it on `session`:

```ts
session: {
  probe: { path: "/api/user", alive: [200] },
  dead: { status: [401] },
  refresh: {
    method: "POST",
    path: "/api/user/auth-tokens/rotate",
    when: { status: [401], bodyIncludes: "session.token.rotate" },
  },
},
```

When a `ctx.http()` response has a status in `when.status` and, if
`bodyIncludes` is set, its body contains that text (without `when`: when it
matches the whole `session.dead` rule, `redirectTo` included), the server:

1. sends the refresh request to the connection's own origin (its instance, else
   the default instance or `targetDomain`, port included) with the stored
   cookies, `redirect: "manual"` and a 10 second timeout;
2. keeps the cookies it sets, by the rules above;
3. on a 2xx, ends any dead spell (as a fresh capture does) and retries the
   original call once with the new cookies. A streamed body is not re-sent:
   the original response is returned and the session is not marked dead.

Concurrent calls on one connection share one refresh request (a call with no
account named and one naming the same row share it too). When a refresh
fails (non-2xx, network error, timeout), or answers 2xx but the retried call
still matches `when`, no refresh is sent for that connection for the next 60
seconds, so a run of such calls does not refresh (and re-send its body) each
time. A refresh is not
a reconnect: it types nothing, is not an attempt and does not touch the
cooldown. If the refresh fails, or the retry still matches `session.dead`, the
dead path runs as before (mark dead, then the recipe when there is one). The
body is read from a copy, so the response your handler gets is intact either
way. A refresh block with a bad `path` (it must start with `/`), method or
`when` is dropped at load with a warning; the rest of the manifest, a valid
recipe included, stays.

### Per-connection instance

Some products run one deployment per environment: a Grafana for production,
one for UAT, one for payments. Declare `instance` and each connection picks its
own origin at connect time, like the OAuth [`auth.instance`](manifest.md):

```ts
auth: {
  type: "cookie" as const,
  loginUrl: "https://grafana.example.com/login",
  targetDomain: "grafana.example.com",
  cookieDomains: ["grafana.example.com"],
  session: { probe: { path: "/api/user", alive: [200] }, dead: { status: [401] } },
  instance: {
    label: "Grafana URL",
    placeholder: "https://grafana.example.com",
    default: "https://grafana.example.com",
  },
},
```

The manifest fields describe the default instance. For a connection with
another origin the server derives the auth it uses, everywhere cookie auth is
read (connect, capture, `ctx.http()`, auto-reconnect):

- `targetDomain` and `cookieDomains` become the instance host, and `ctx.http()`
  accepts only the instance origin (scheme, host and port): not its
  subdomains, not another port, not the manifest default and not another
  account's instance. A connection without an instance keeps the
  `targetDomain` + `cookieDomains` rule above;
- `loginUrl` and absolute `goto`/`waitUrl` URLs whose host is the default host
  keep their path and get the instance origin;
- `goto` and `waitUrl` paths starting with `/` resolve against the instance
  origin;
- `session.probe.path`, `session.refresh.path` and a `/` `goto` on a
  connection without an instance are requested on the connection's origin,
  port included (`https://host:8443`);
- `reconnect.allowHosts` is unchanged (the identity provider is shared).

Tools read the origin as `ctx.getConfig().instanceUrl` and build URLs from it.
A plugin without `instance`, or a connection without an instance URL, behaves
exactly as before.

**Validation.** The URL must be `https`, without `user:pass@`, and not a
private or loopback address literal, the same rules as OAuth. The allow policy
is looser than OAuth's on purpose: an OAuth instance receives the deployment's
shared client secret, so it must be allow-listed, while a cookie instance only
ever receives the person's own session for that host. So with
`<PREFIX>_ALLOWED_INSTANCES` set (e.g. `GRAFANA_ALLOWED_INSTANCES`) the origin
must be listed or be the default; with it unset any https origin whose name
resolves to public addresses only is accepted. An origin that is neither listed
nor the default is resolved and refused when any address it resolves to is
loopback, private (RFC 1918), link-local, CGNAT (100.64.0.0/10), unique local,
unspecified, multicast or reserved, including IPv4-mapped and NAT64
(`64:ff9b::/96`) forms of those, and a host the agent browser guard refuses
(the admin blocklist, internal names) is refused too, because `ctx.http()`
makes server-side requests to it.

**The allowlist is the control for internal instances.** A listed origin, and
the manifest default, skip the address checks: list a Grafana on an internal
network in `GRAFANA_ALLOWED_INSTANCES` to use it (by name; an IP address
literal is never accepted).

The checks that need no network (shape, allowlist membership when set, browser
blocklist) run again before every `ctx.http()` call, refresh and reconnect probe
on a stored instance, so an allowlist or blocklist change applies to accounts
connected before it. An unlisted name is resolved and checked again too; that
verdict is cached per host for 60 seconds when allowed and 10 seconds when
refused. A lookup that fails for a transient reason (not "no such name") is
`INSTANCE_DNS_UNAVAILABLE`: retryable, not cached, not a refusal, and
auto-reconnect types nothing on it and records no attempt. Residual: `fetch`
resolves the name once more for the connection, and an allowed verdict is
reused for up to a minute, so a DNS answer that changes in between
(rebinding) is not caught. Set the allowlist where that matters.

The origin is normalized (path dropped, host lowercased, one trailing dot
removed), so `https://grafana.example.com.` is the same instance as
`https://grafana.example.com`. At load, `instance.default` and an absolute
`loginUrl` must be on `targetDomain` (by host; a port is fine); otherwise the
`instance` block is dropped with an error in the log and the plugin works on
the manifest host only.

**Who may choose the instance.** Where a session is sent (and, on
auto-reconnect, where the vault password is typed) is the person's decision.
An API key or OAuth bearer may start a plain reconnect of an existing
connection, but a connect start that names `instanceUrl`, and a capture that
would add an account on an origin other than the default or move the one
connection to another origin, need a portal session (`403
PORTAL_SESSION_REQUIRED`), with the flag on or off and whatever the number of
accounts. When a connection moves to another origin its auto-reconnect state
for the old host (bindings, last run, cooldown, dead mark) is dropped. A
session export of a connection on a host other than the manifest's default
also needs a portal session.

**Known limits.**

- An instance sets `cookieDomains` to its own host and keeps only the origin
  of the URL, so cookies on a parent domain (a single sign-on cookie on
  `.example.com` shared by `grafana.example.com`) are not captured or sent for
  that instance, and a deployment under a sub-path (`https://host/grafana`) is
  not supported: give it its own host.
- The one-account-per-host check at *Add account* is a check followed by an
  insert, so two portal adds for one host started at the same moment can both
  create a row. It needs a person racing themselves in two tabs; delete the
  extra account.

### Several accounts

With `MULTI_ACCOUNT_ENABLED` on, a cookie integration can hold several
accounts, one connection row each, and each account can be a different
instance. *Add account* in the portal asks for the instance, opens the live
login view on that instance, and capture stores a new row labelled with the
instance host. *Reconnect* on an account opens that account's own instance and
stores the cookies back to its row; it never asks for a URL. Cookies, the
instance URL, the auto-reconnect state and the vault bindings (`PUT
/api/connections/:integration/reconnect?connectionId=<id>`; the portal edits
them per account, from each row of the Accounts card) all live on the row. `GET
/api/connections/:integration/accounts` returns each row's `instanceHost` and,
with a recipe, its own `autoReconnect` state. Agents pick an account with
`account`, as for OAuth: reads use the default, writes ask.

**One account per host.** The capture browser profile is per person, so two
identities on the same host would share one set of browser cookies. Adding a
second account for an origin that already has one is refused (`409
INSTANCE_ALREADY_CONNECTED`, naming the account); reconnect the existing
account instead. For a plugin without `instance` that means one account.

The instance in a request is never ignored. On `GET /api/auth/:integration`
(no account named) an `instanceUrl` picks the account: the one on that origin is
reconnected, otherwise a new account is added for it. With
`intent=reconnect:<id>` it must be that account's own origin, else `400
INSTANCE_MISMATCH`. The portal's page-level *Connect*/*Reconnect* names the
account itself (the default one, or an add when there is none), so it asks for
a URL only for a new account.

**Capture checks the live tab.** The capture browser keeps every host's
cookies, so an old session for the planned host would otherwise be stored while
the person had just logged in somewhere else. When the live view's tab is on a
host outside the connection's cookie domains, capture is refused with `409
WRONG_HOST` ("You are signed in to <host>, but this connection is for
<host>"). On a `reconnect.allowHosts` page (the identity provider) capture is
allowed only when a cookie for the planned host is new or changed.

With the flag off a cookie integration keeps one row as before; choosing an
instance on reconnect replaces the stored one. Spaces and the curl proxy use
the default account. A connect link carries no instance: it opens the default
instance for a new account, or the account's own for a reconnect.

## `none`

No credential. The integration is treated as always connected, so
`execute_tools` never returns `NOT_CONNECTED` and the portal shows no Connect
action.

```ts
auth: { type: "none" }
```

Only the two internal plugins, `browser` and `jots`, use it — their handlers
reach into server modules rather than an external API, so there is nothing to
authenticate. `ctx.http()` has no branch for `none`: it falls through to the
oauth2 path and calls `getToken()`, which throws `"Not connected"` because no
token is stored. In practice a `none` plugin should not call `ctx.http()` at all.
