---
title: Docker & Compose
description: What the image contains, how the Compose file is wired, mounting external plugins, and running behind a reverse proxy.
---

Released images are published to GHCR as `ghcr.io/<owner>/<repo>` (the repository
path lowercased), tagged with the git tag. `latest` moves only on stable
releases — see [releases and upgrades](releases.md).

> [!WARNING] Published images are `linux/amd64` only
> The release workflow's build step passes no `platforms:`, so GHCR gets a
> single-architecture image from the `amd64` GitHub runner. ARM hosts — Apple
> Silicon, Graviton — get emulation at best. Build locally on the target
> architecture instead.

## What the image builds

Two stages on the same `bookworm-slim` Node image. Debian on both sides is
deliberate: Playwright's chromium targets glibc, and one libc on both stages means
`node_modules` can be copied across without a platform mismatch in its prebuilt
binaries.

The builder stage copies only the four `package.json` files plus the lockfile for
a cacheable `npm ci`, then runs `npm run build`. No dependency is compiled from
source, so the image carries no build toolchain.

The runtime stage copies:

| From | To in image |
|---|---|
| `packages/server/dist` | `/app/server` |
| `node_modules` | `/app/node_modules` |
| `packages/portal/dist` | `/app/portal` |
| `packages/plugins` | `/app/plugins` |

It then deletes `node_modules/@workbench` and re-materializes
`@workbench/shared` as a real package — the workspace symlinks dangle because
`packages/` is not shipped. Chromium is baked in with
`npx playwright install --with-deps chromium` and made world-readable so any
runtime uid can execute it. `tsx@4.19.4` is installed globally, for one-off
scripts run inside the container.

| | Value |
|---|---|
| Exposed port | 3000 |
| Command | `node --import tsx server/index.js` |
| `NODE_ENV` | `production` |
| `PLAYWRIGHT_BROWSERS_PATH` | `/ms-playwright` |

The entrypoint runs the *built JavaScript* with `tsx` as a loader because
plugins are `import()`ed as `.ts` files at runtime. It is `node` itself, not the
`tsx` CLI, so the server is PID 1 and receives `SIGTERM` directly: the CLI is a
wrapper that SIGKILLs its child when the child does not acknowledge a relayed
signal within a few tens of milliseconds, which skipped the graceful shutdown
whenever the event loop was busy. An image built `FROM` this one inherits the
command unless it overrides `CMD`.

The image has no `USER` directive, so the process runs as root. That is why
chromium is always spawned with `--no-sandbox` and `--disable-dev-shm-usage` —
chromium refuses to start as root otherwise.

## Healthcheck

There isn't one. The Dockerfile declares no `HEALTHCHECK`, and the server exposes
no `/health`, `/healthz`, or `/readyz` route.

The only probe-able HTTP endpoint is `GET /metrics`, which is unauthenticated. Use
that or a plain TCP check on the listen port for orchestrator liveness probes. See
[observability](observability.md).

## Compose services

`docker-compose.yml` defines four services.

**`workbench`** — `build: .`, published on `3000:3000`.

- `env_file: [.env]` pulls SSO credentials *and* every per-plugin OAuth
  credential. Without them `/authorize` and `connect(<plugin>)` fail with
  `"<X> not configured"`.
- An `environment:` block sets values a developer `.env` must not override, so
  it cannot leak into the container and break the port mapping or the data
  volume: `PORT=3000`, `NODE_ENV=production`, `DATABASE_URL` (the `postgres`
  service below), `SERVER_PUBLIC_URL` and `PORTAL_URL` (both defaulting to
  `http://localhost:3000`), `PLUGINS_DIR=/app/custom-plugins`, `DATA_DIR=/data`
  (the parent of `browser-profiles/`, `spaces/` and `jots/`) and
  `WORKSPACE_DIR=/data/workspace`.
- Volumes: `./data:/data` for files only (browser profiles, the agent workspace,
  Spaces and jots), plus `../custom-plugins:/app/custom-plugins:ro`. The database
  is not in it.
- `depends_on` waits for `postgres` to report healthy. No healthcheck of its own
  and no restart policy.

**`worker`**: the same image started as [the worker](#the-worker), which runs the
scheduler. Same `env_file` and database as `workbench`, no published port. The
`./data:/data` volume is only read with `SCHEDULER_DISK_SWEEPS=true`.

**`postgres`**: `postgres:16`, not published on the host.

- User and database are both `workbench`. The password is
  `${POSTGRES_PASSWORD:-workbench}`, read by this service and by the server's
  `DATABASE_URL`, so setting `POSTGRES_PASSWORD` in the shell or in `.env` changes
  both. Set it before the first start: the image applies it only when it
  initialises an empty data directory.
- Data lives in the named volume `postgres-data`. `docker compose down` keeps it;
  `docker compose down -v` deletes the database.
- A `pg_isready` healthcheck gates the server's start.

To use a PostgreSQL you already run, override `DATABASE_URL` and drop the
`postgres` service and the `depends_on` entry. See [database](database.md).

> [!WARNING] The committed Compose file cannot run a published release
> The service declares `build: .` and **no `image:` key**, so `docker compose pull`
> skips it entirely and `docker compose up -d` builds from your working tree. To
> run a GHCR tag you have to add an `image:` key — see
> [the upgrade procedure](releases.md).

**`sample-oauth`** — built from `Dockerfile.sample-oauth` on `3002:3002` with
`NODE_ENV=development`. A test OAuth provider for contributors, not something to
run in production.


> [!WARNING] The committed Compose file carries someone's local overrides
> One comment in `docker-compose.yml` is marked "LOCAL ONLY (do not commit)" and
> was committed anyway: the override `PLUGINS_DIR=/app/custom-plugins`. The bind
> mount it goes with, `../custom-plugins:/app/custom-plugins:ro`, is unmarked but
> just as local — its source is a *sibling of the repository*, so on any machine
> without that directory Docker creates it (owned by root) and you get an empty
> read-only mount rather than an error. The external-plugin pass then finds
> nothing there. Delete both lines, or create the directory, before using the file
> as-is.

One more Compose gap: `SESSION_SECRET` is not in the `environment:` block, so it
has to come from `.env`. With `NODE_ENV=production` forced on and no value
supplied, the empty default fails the 32-character minimum and the container exits
at import.

## Development compose

`docker-compose.dev.yml` is an override that runs the dev servers from your
working tree instead of a built image:

```bash
npm run dev:docker
# = docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
```

It swaps the image for `Dockerfile.dev` (dependencies and a chromium, no
build), bind-mounts the repository at `/app`, and starts the same two processes
`npm run dev` starts on the host: the server under `tsx watch` on
<http://localhost:3001> and the portal under Vite with HMR on
<http://localhost:3000>. Edits under `packages/` are live; only a dependency
change needs `--build`.

Unlike host dev, `SERVER_PUBLIC_URL` is `http://localhost:3000` here: Vite
proxies every server path (`/api`, `/mcp`, `/rest`, `/authorize`, `/token`,
`/j`, `/c`, …), so the SSO redirect URI you registered for the production
compose keeps working and an MCP client can point at either port.

Three things are deliberate:

- **`node_modules` is never the host's.** Anonymous volumes cover every
  `node_modules` the workspace can create, so the Linux tree built into the
  image is what runs and your macOS or Windows native modules stay out of the
  container. `docker compose down -v` discards those volumes; the next
  `up --build` recreates them.
- **`@a-workbench/shared` is built once on start.** The server imports its
  `dist`, and no watcher rebuilds it. Change something in `packages/shared` and
  restart the service.
- **The database and the data volume are shared.** You are developing against
  the same `postgres` service (and its `postgres-data` volume) and the same
  `./data` files the production compose uses. Point `DATABASE_URL` elsewhere in
  an `environment:` override if you want them separate.

File watching polls (`CHOKIDAR_USEPOLLING=1` in the override), because a
VM-backed bind mount — Colima, and some Docker Desktop configurations — never
forwards inotify events into the container. Cheap at this tree size; remove
the two `CHOKIDAR_*` lines if your mount does forward events.

Under Colima, host ports are forwarded through one ssh session that Lima's
host agent keeps open, and it does not always notice a port added to a service
it already forwards. If <http://localhost:3000> answers but
<http://localhost:3001> does not, add the forward to that session yourself —
no restart needed:

```bash
ssh -S ~/.colima/_lima/colima/ssh.sock -O forward \
    -L 127.0.0.1:3001:127.0.0.1:3001 lima-colima
```

## Mounting an external plugins directory

Loading happens in two independent passes, and only the second one is governed by
`PLUGINS_DIR`.

| Pass | Where it looks | Controlled by |
|---|---|---|
| Built-ins | The first of `../plugins`, `../../plugins`, `./plugins` that exists, relative to the process working directory | Nothing — `PLUGINS_DIR` is not consulted |
| External | `PLUGINS_DIR`, resolved to an absolute path before `import()` | `PLUGINS_DIR` |

So pointing `PLUGINS_DIR` somewhere else does not unload the built-ins, and it
cannot be used to relocate them either. In the image the working directory is
`/app`, so the built-in probe finds `/app/plugins`. `PLUGINS_DIR` defaults to
`./plugins`, which resolves to that same directory, which is why the default
configuration loads the built-ins once rather than twice — the external pass skips
built-in directory names. The loader also refuses to load a directory named
`browser` or `jots` (reserved for the internal plugins).

To add your own plugins, mount them somewhere else and point `PLUGINS_DIR` there:

:::tabs
```yaml [docker-compose]
services:
  workbench:
    image: ghcr.io/<owner>/<repo>:v0.24.0
    ports:
      - "3000:3000"
    env_file: [.env]
    environment:
      - PORT=3000
      - NODE_ENV=production
      - DATABASE_URL=postgres://workbench:change-me@db.example.com:5432/workbench
      - DATA_DIR=/data
      - WORKSPACE_DIR=/data/workspace
      - PLUGINS_DIR=/app/custom-plugins
      - SERVER_PUBLIC_URL=https://workbench.example.com
      - PORTAL_URL=https://workbench.example.com
    volumes:
      - ./data:/data
      - ./custom-plugins:/app/custom-plugins:ro
    # Room for the graceful shutdown (SHUTDOWN_TIMEOUT_MS, 25 s by default).
    # Docker's default is 10 s, then SIGKILL.
    stop_grace_period: 30s
```
```bash [docker run]
docker run -d --name workbench \
  -p 3000:3000 \
  --env-file .env \
  -e DATABASE_URL=postgres://workbench:change-me@db.example.com:5432/workbench \
  -e DATA_DIR=/data \
  -e WORKSPACE_DIR=/data/workspace \
  -e PLUGINS_DIR=/app/custom-plugins \
  -e SERVER_PUBLIC_URL=https://workbench.example.com \
  -e PORTAL_URL=https://workbench.example.com \
  -v "$PWD/data:/data" \
  -v "$PWD/custom-plugins:/app/custom-plugins:ro" \
  --stop-timeout 30 \
  ghcr.io/<owner>/<repo>:v0.24.0
```
:::

Keeping the mount inside the repository directory means the file works for anyone
who clones it. If you set `PLUGINS_DIR` to a directory that does not exist, the
loader returns quietly and only the built-ins are registered.

## The worker

Background work that does not belong to a request runs in a second process, the
worker. It uses the same image and the same environment as the server and has no
HTTP port.

```bash
node --import tsx server/worker/cli.js       # in the image
npm run worker -w @a-workbench/server        # from a checkout
```

It runs two things: the **scheduler** (periodic sweeps of rows that have expired) and,
when the audit log goes [through Kafka](observability.md#audit-log-through-kafka),
the **consumer** that writes it to the database.

| Job | Every | Removes |
|-----|-------|---------|
| `pending-auth` | 1 min | Expired handshake rows: OAuth state, connect links, jot and Space upload tokens, one-time vault links, presigned workspace URLs |
| `oauth-auth-codes` | 5 min | Expired authorization codes |
| `oauth-refresh-tokens` | 1 h | Expired refresh tokens |
| `workspace-files` | 1 h | Only with `SCHEDULER_DISK_SWEEPS=true`. Same sweep as `npm run reap -- --files` |
| `browser-profiles` | 6 h | Only with `SCHEDULER_DISK_SWEEPS=true`. Same sweep as `npm run reap -- --profiles` |

Lookups already ignore an expired row, so a late sweep is never a correctness
problem. Without any sweep the tables only grow.

Each job is claimed in the `scheduler_jobs` table with one conditional upsert, so
it fires **once per interval for the whole deployment** however many processes
run the scheduler. You can run two workers for availability. A worker that dies
mid-job holds nothing: the job is claimed again at the next interval.

**Running without a worker.** Set `SCHEDULER_MODE=inline` on the server and its
own processes run the scheduler, with the same once-per-interval guarantee. This
is what `docker-compose.dev.yml` does.

**Knowing it runs.** In the default mode a server logs a warning, and repeats it
hourly, when no job has started for ten minutes. **Admin > Overview** shows the
same on the Instance card. The worker exports
`workbench_scheduler_job_runs_total{job,result}` when `METRICS_PORT` is set.

The worker stops on `SIGTERM` after the job in flight finishes (20 s at most).

## Reclaiming disk

Two trees grow on their own and nothing inside the server reclaims them: the
per-user browser profiles, and the [agent file workspace](../integrations/files.md).

Sweeping them is a **scheduled job**, not a timer inside the server. Either let
[the worker](#the-worker) do it (`SCHEDULER_DISK_SWEEPS=true`, with both volumes
mounted there), or run the command below from one place.

```bash
npm run reap -w @a-workbench/server            # both trees
npm run reap -w @a-workbench/server -- --files # workspace only
npm run reap -w @a-workbench/server -- --dry-run --json
```

Run it from exactly one place — a Kubernetes `CronJob`, a systemd timer, cron on
the host — hourly is ample.

It needs **no secrets**. Not the encryption key, not the session secret, not a
database connection: it takes a path and a number, and the only thing it needs
mounted is the volume it is sweeping. A reaper pod's credentials should stay
empty, and there is a test in the suite that runs the CLI with a blank
environment specifically to keep that true.

| Flag | Environment fallback | Default |
|---|---|---|
| `--dir` | `WORKSPACE_DIR` | — |
| `--profiles-dir` | `BROWSER_PROFILES_DIR` | — |
| `--ttl-hours` | `WORKSPACE_TTL_HOURS` | 24 |
| `--ttl-days` | `BROWSER_PROFILE_TTL_DAYS` | 30 |
| `--max-bytes-per-user` | `WORKSPACE_MAX_BYTES_PER_USER` | unset (no eviction) |

Workspace files go on age alone — no liveness check, no exception for something
mid-transfer. That is what lets the sweep run anywhere with no coordination, and
it is safe because a download still being written has an mtime of *now*, so its
age is effectively zero. Browser profiles are different: a profile whose session
markers moved inside the last hour is assumed to have a live Chromium holding it
and is left alone.

## Behind a reverse proxy

The server binds `0.0.0.0` on `PORT` and serves the portal itself — the built SPA
comes from `PORTAL_DIST_DIR` (`/app/portal` in the image), registered last so
`/api`, `/mcp`, and `/.well-known` 404s stay JSON and only genuine client routes
fall through to `index.html`. A single origin therefore serves the portal, the
HTTP API, the MCP endpoint, and the curl proxy.

```mermaid
flowchart LR
  A[Agent / MCP client] -->|POST /mcp| P[Reverse proxy TLS]
  B[Browser portal] -->|/api, CDP SSE| P
  C[OAuth provider] -->|redirect /api/auth/...| P
  P -->|HTTP :3000| S[workbench]
  S --> D[(Database)]
  S --> X[Chromium profiles]
```

Set both public URLs to the externally reachable origin:

| Variable | Set to | Why it matters |
|---|---|---|
| `SERVER_PUBLIC_URL` | The public origin of the server, e.g. `https://workbench.example.com` | Base for every OAuth redirect URI, the MCP protected-resource and authorization-server metadata, the `iss`/`aud` of OAuth access tokens, and whether the `awb_oauth_binding` cookie gets `Secure` (it does only when the value starts with `https://`) |
| `PORTAL_URL` | The origin the browser loads the portal from — the same value, when the server serves the SPA | SSO and connect redirect target, and half of the live-view `Origin` allowlist |

The allowlist for the CDP live-view endpoints is exactly the set
`{PORTAL_URL, SERVER_PUBLIC_URL}`. Anything else is rejected with a 403.

> [!WARNING] Only the incoming `Origin` is normalized — the allowlist is compared verbatim
> The browser's `Origin` header is reduced to `protocol//host` before the lookup,
> but `PORTAL_URL` and `SERVER_PUBLIC_URL` go into the set exactly as you wrote
> them. A trailing slash, a path suffix, or an explicit default port
> (`https://workbench.example.com:443`) can therefore never match any real origin,
> and every CDP attach 403s. Set both variables to a bare scheme-and-host origin
> with no trailing slash.

If cookie capture or the live browser view fails with a 403 behind your proxy,
check the two variables for that exact shape first, then check that they match the
origin the browser is actually using.

The live view needs no WebSocket support in your proxy — it is REST plus an
SSE stream (`.../cdp/events`). Your proxy must preserve the `Origin` header, and
must not buffer or compress that stream: the server sends
`Cache-Control: no-transform` and `X-Accel-Buffering: no`, which nginx honours;
other proxies may need response buffering disabled explicitly. Read
timeouts should exceed the 15s keepalive comment the stream emits.

Browser audio (`BROWSER_AUDIO_ENABLED`) adds one long upload and one long
download per call on `/api/browser/audio/*`. The path carries a capability (the
call's only credential), so keep it out of access logs. For those paths allow an
unbounded request body (nginx `client_max_body_size 0;`, since the default 1m
cuts the upload after about 22 s at 24 kHz), turn off request and response
buffering (`proxy_request_buffering off;`, `proxy_buffering off;`), use
`proxy_http_version 1.1;`, and set read and send timeouts at least as long as
your longest call. On ingress-nginx: `proxy-body-size: "0"`,
`proxy-request-buffering: "off"`, `proxy-buffering: "off"`, `proxy-read-timeout`
and `proxy-send-timeout`, all under `nginx.ingress.kubernetes.io/`. Details in
the [browser audio guide](../guides/browser-audio.md#reverse-proxy-settings).

### Multiple replicas

A browser session is process-local, so a user's browser traffic has to reach the
one replica that owns their Chromium. The server makes that routable: `POST
<base>/cdp/attach` mints a per-user key and starts nothing, and the portal then
sends it as **`X-Browser-Session`** on every call that touches a browser
session. Hash that header to a pod and the design works; ignore it and cookie
capture and the live view fail intermittently.

nginx-ingress, on the browser-session paths:

```yaml
nginx.ingress.kubernetes.io/upstream-hash-by: "$http_x_browser_session"
```

Istio/Envoy:

```yaml
trafficPolicy:
  loadBalancer:
    consistentHash:
      httpHeaderName: x-browser-session
```

Three things to get right, each of which silently breaks stickiness:

- **Hash to pod endpoints, not to a `Service`.** A ClusterIP behind the hashing
  hop re-round-robins and the hash is wasted. Use the controller's native
  endpoint routing (nginx-ingress and Istio both target pod IPs by default) or
  a headless service.
- **Consistent hashing, not modulo.** `hash % N` remaps nearly every key when a
  pod is added or removed, so one rollout breaks every live session at once.
  Ring hash or maglev moves only the keys it must.
- **`CLUSTER_ENABLED=false` wherever the browser feature is used.** It forks one
  worker per core, each with its own session map, and no ingress can route
  inside a worker pool.

Agent traffic to `/mcp` is **not covered by this** — an MCP client sends no such
header, and `Authorization` is not a usable substitute: `/mcp` accepts identity
as an api key (no `Authorization` header at all, so every such agent hashes
alike) or as an OAuth Bearer (which rotates at its TTL, moving the hash under a
live session). So if you run `browser_*` tools with more than one replica, pin
them — and that means pinning all `POST /mcp` traffic, since tool calls are not
separable by path. Full reasoning:
[browser session pod affinity](../field-notes/2026-09-10-browser-session-pod-affinity.md).

Spaces and jots keep their files on disk (`SPACES_DIR`, `JOTS_DIR`). With more
than one replica, put both on a volume every replica mounts, or a page uploaded
through one replica is a 404 on the others. The Spaces call rate limit is
counted per process, so it is approximate across replicas. See
[Spaces](../integrations/spaces.md).

### Rolling deploys and scaling

The browser profiles volume is shared, and the consistent hash that pins a
user's browser to a pod moves whenever a pod is added or removed: on a
`RollingUpdate` and on every HPA scale event. A user's request can then land on
a pod while their Chromium is still running on another one.

Every server process keeps a lease file under `<profiles>/.hosts/`, refreshed
every few seconds and removed on graceful shutdown. A spawn that finds another
host's profile lock checks that host's lease: if it lapsed (older than
`BROWSER_HOST_LEASE_TTL_MS`, default 20 s) or is gone, the owner is dead and the
lock is cleared at once. If it is live, the lock is never deleted: the spawn
leaves a release request under `<profiles>/.release/`, the owner closes that
Chromium (usually within a second or two) and the spawn proceeds. If the owner
does not let go within `BROWSER_LOCK_WAIT_MS` (default 10 s; it keeps a browser
that is in use: a live view attached, a tool call, download, audio session or
reconnect running), the request fails with the retryable
`BROWSER_BUSY_ELSEWHERE`: the portal retries on its own, and `browser_*` tools
return `{ error, retryable: true }` for the agent to call again.

On `SIGTERM` (and `SIGINT`) the server stops taking requests, ends long-lived
streams (live view, browser audio) so their clients reconnect elsewhere and
flushes the audit copy, closes every Chromium it owns so each one removes its
own profile lock, removes its lease, then flushes audit again and closes the
database, all within `SHUTDOWN_TIMEOUT_MS` (default 25 s). Under
`CLUSTER_ENABLED` the primary forwards the signal to each worker and waits for
them. A second signal more than a second after the first exits at once.

There is no readiness route: once shutdown starts the server stops listening,
so a TCP probe fails, and a `preStop` sleep gives the endpoint controller time
to take the pod out of rotation before the signal arrives. Recommended
settings:

```yaml
spec:
  strategy:
    type: RollingUpdate
    rollingUpdate: { maxSurge: 1, maxUnavailable: 0 }
  template:
    spec:
      # > preStop sleep + SHUTDOWN_TIMEOUT_MS, with slack: 10 + 25 + 5
      terminationGracePeriodSeconds: 40
      containers:
        - name: workbench
          lifecycle:
            preStop:
              exec: { command: ["sleep", "10"] }
```

With Docker Compose, give the service `stop_grace_period: 30s` (`docker run
--stop-timeout 30`): Docker's default of 10 s SIGKILLs the server before it has
closed its browsers, and the previous container's lease then looks alive for up
to `BROWSER_HOST_LEASE_TTL_MS` after a recreate.

Route every request for a user through one consistent-hash ring: the portal
host and the internal forward URL the pods use between themselves must go
through the same balancer. Two rings (say an ingress controller for one and a
service mesh for the other) map the same user to different pods, and the
browser is handed back and forth between them.

The first rollout onto a version with leases is not covered: the old pods write
none, so their locks look abandoned to the new pods. Keep that one rollout short
or quiet; every later one is covered.

A lease that fails to refresh three times in a row is logged at error level and
shows as `workbench_browser_host_lease_refresh_failures` in `/metrics`.

Full reasoning:
[graceful shutdown on rolling deploys](../field-notes/2026-12-04-graceful-shutdown-rolling-deploy.md).

Run TLS at the proxy. The server speaks plain HTTP.
