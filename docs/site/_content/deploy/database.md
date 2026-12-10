---
title: Database
description: PostgreSQL is the only backend. The connection string, where files live, coming from SQLite, cluster mode, and the dialect traps that reach operators.
---

PostgreSQL is the only database. `DATABASE_URL` is required and must start with
`postgres://` or `postgresql://`. There is no default and no other driver: with
the variable unset, or set to anything else (a file path included), the server
prints the reason and refuses to boot.

```bash
DATABASE_URL=postgres://workbench:change-me@db.example.com:5432/workbench
```

Starting against an empty database creates the schema, so a new deployment needs
only a database and a role that may create tables in it. The Compose file in the
repository brings its own `postgres:16` service: see
[Docker](docker.md#compose-services).

## Files that do not live in the database

The database holds users, credentials, sessions and the audit log. Four kinds of
files stay on disk. Three of them default to a subdirectory of `DATA_DIR`
(default `./data`), and each has its own override:

| Path | Default | Override | Holds |
|---|---|---|---|
| Browser profiles | `DATA_DIR/browser-profiles` | `BROWSER_PROFILES_DIR` | One persistent Chromium profile per user |
| Jots file store | `DATA_DIR/jots` | `JOTS_DIR` | Deployed jot files |
| Spaces file store | `DATA_DIR/spaces` | `SPACES_DIR` | Deployed Space files |
| Agent workspace | `./data/workspace` | `WORKSPACE_DIR` | Per-user agent files |

Nothing is derived from `DATABASE_URL` any more (these once defaulted to siblings
of the SQLite file). Put `DATA_DIR` on a persistent volume and make it absolute:
a relative path resolves against the process working directory, and `npm run dev`
starts the server with its cwd set to `packages/server`. The Compose file sets
`DATA_DIR=/data` and `WORKSPACE_DIR=/data/workspace`, which is where an older
SQLite deployment already kept these directories.

> [!WARNING] Already on PostgreSQL without the three overrides?
> Before `DATA_DIR` existed, the three directories defaulted to the "directory" of
> `DATABASE_URL`. With a PostgreSQL URL that was never a sensible path: the files
> ended up in a directory named after the URL's scheme and host, relative to the
> server's working directory. If your deployment relied on that implicit location,
> find where the `browser-profiles`, `jots` and `spaces` directories actually are
> and set `DATA_DIR` to their parent (or set the three overrides) before you
> upgrade. Otherwise the server starts with empty directories under `./data`:
> users are logged out of cookie integrations and deployed jots and Spaces are
> not found.

Chromium profiles grow (they filled a shared volume to 88% in production once), so
give them a disk budget of their own where you can. These are the knobs that bound
what the directories hold:

| Variable | Default | Bounds |
|---|---|---|
| `BROWSER_SESSION_TTL_SECONDS` | `300` | Idle cutoff before a warm browser session is killed, checked every 30 seconds |
| `BROWSER_PROFILE_TTL_DAYS` | `30` | Age at which an unused whole profile is **deleted** — logging that user out of every cookie-auth integration. `0` disables |
| `BROWSER_PROFILE_REAP_INTERVAL_SECONDS` | `3600` | How often the profile disk reaper runs. It also runs once at boot |
| `BROWSER_DISK_CACHE_MB` | `32` | Chromium's `--disk-cache-size` per profile |
| `BROWSER_TAB_LIMIT` | `8` | Maximum tabs one user's browser session may hold at once, including the default tab |
| `JOTS_MAX_BYTES` | `5242880` (5 MiB) | Per-file and total decompressed size cap on a jot upload |
| `JOTS_MAX_FILES` | `1000` | Maximum files in one jot archive |
| `JOTS_UPLOAD_TTL_SECONDS` | `300` | Lifetime of a single-use upload token |
| `SPACES_MAX_BYTES` | `52428800` (50 MiB) | Per-file and total decompressed size cap on a Space upload (and on a patch's merged tree) |
| `SPACES_MAX_FILES` | `1000` | Maximum files in one Space |

Full validation details are in [environment variables](../reference/environment.md).

## Schema

```mermaid
erDiagram
  users ||--o{ connections : owns
  users ||--o{ pending_auth : starts
  users ||--o{ audit_log : generates
  users ||--o{ oauth_auth_codes : authorizes
  users ||--o{ oauth_refresh_tokens : holds
  oauth_clients ||--o{ oauth_auth_codes : issued_for
  oauth_clients ||--o{ oauth_refresh_tokens : issued_for

  users {
    TEXT id PK
    TEXT email UK
    TEXT google_sub UK
    TEXT keycloak_sub UK
    TEXT api_key_hash
    TEXT api_key_sha
    BLOB api_key_enc
    BOOLEAN is_admin
    INTEGER created_at
  }
  connections {
    INTEGER id PK
    TEXT user_id FK
    TEXT integration
    BLOB access_token
    BLOB refresh_token
    INTEGER expires_at
    TEXT scopes
    BLOB cookies
    TEXT config
  }
  pending_auth {
    TEXT state PK
    TEXT user_id FK
    TEXT integration
    TEXT code_verifier
    TEXT session_data
    TEXT config
    INTEGER expires_at
  }
  audit_log {
    INTEGER id PK
    TEXT user_id FK
    TEXT integration
    TEXT tool
    TEXT action
    BOOLEAN success
    TEXT error
    INTEGER duration_ms
    INTEGER created_at
  }
  oauth_clients {
    TEXT client_id PK
    TEXT client_name
    TEXT redirect_uris
  }
  oauth_auth_codes {
    TEXT code PK
    TEXT client_id FK
    TEXT user_id FK
    TEXT code_challenge
    TEXT redirect_uri
    INTEGER expires_at
  }
  oauth_refresh_tokens {
    TEXT token_hash PK
    TEXT client_id FK
    TEXT user_id FK
    TEXT scope
    INTEGER expires_at
  }
```

Both `google_sub` and `keycloak_sub` are unique, but `keycloak_sub` gets its
uniqueness from a **partial** index — `WHERE keycloak_sub IS NOT NULL` — so any
number of users can have it unset while no two can share a value.

`connections` is unique on `(user_id, integration)` — one credential per user per
integration. `pending_auth` carries three different flows discriminated by its
`integration` column: a plugin name for plugin OAuth, `google-sso` / `keycloak-sso`
for portal login, and `__oauth_authorize__` for an MCP authorize ticket.

Column-level detail is in [database schema](../reference/database-schema.md).

## Schema initialization

There is no versioned migration table. `applySchema()` is idempotent: a
`CREATE TABLE IF NOT EXISTS` block followed by additive column adds in one
`ADD COLUMN IF NOT EXISTS` batch.

It runs from an explicit `initDb()` call at boot, before plugins load and before
routes register — not as an import side effect. There is nothing to run by hand.
Starting the server against an empty database creates the schema.

## Coming from SQLite

Releases up to v0.36.x could also run on a SQLite file. That backend is gone, and
so is the migration tool that moved a SQLite file into PostgreSQL: the last
release that ships it is v0.36.x. If your deployment still runs on SQLite, migrate
**before** you upgrade.

:::steps

### Stay on v0.36.x and migrate

On the v0.36.x release, with a PostgreSQL database ready, run the migration. It is
a dry run unless you pass `--apply`:

```bash
export SOURCE_SQLITE_PATH=/data/tokens.db
export TARGET_DATABASE_URL=postgres://workbench:change-me@db.example.com:5432/workbench

npm run migrate:sqlite-to-postgres -w @a-workbench/server              # dry run
npm run migrate:sqlite-to-postgres -w @a-workbench/server -- --apply
```

The v0.36.x documentation describes the options (skipping short-lived handshake
tables, a non-empty target) and how to run it inside the container.

### Cut over on v0.36.x

Still on v0.36.x, set `DATABASE_URL` to the PostgreSQL URL. On that release the
file directories default to siblings of the database file, so also set
`BROWSER_PROFILES_DIR`, `JOTS_DIR` and `SPACES_DIR` to the directories you already
use. Restart, and check that sign-in and a tool call work.

### Upgrade

Only now move to a release without SQLite. A newer release started with a file
path in `DATABASE_URL` does not read the file: it refuses to boot. Keep the three
directory variables, or replace them with `DATA_DIR` set to their common parent
(`/data` when the SQLite file was `/data/tokens.db`).

:::

> [!DANGER] `ENCRYPTION_KEY` must not change
> Stored credentials are ciphertext: access tokens, refresh tokens, cookie bundles,
> and the stored API-key copies are all AES-256-GCM blobs, and the migration copies
> them verbatim. The key is read once at module load, so there is no re-encryption
> path and no rotation story. Keep the same `ENCRYPTION_KEY` across the migration
> and across any later database move, and back it up as carefully as the database
> itself. Change it and every user must reconnect every integration.

## Cluster mode

`CLUSTER_ENABLED=true` forks one worker per `availableParallelism()`. Accepted
values are exactly `true`, `false`, `1`, `0` — anything else is a validation error
at boot, not a falsy value.

Connection budgeting is the thing to get right:

```
total connections = PG_POOL_MAX × worker count
```

`PG_POOL_MAX` defaults to 2 and is **per worker**. On a 16-core host that is 32
connections from one deployment. Keep the total well under the server's
`max_connections`. `PG_CONNECT_TIMEOUT_MS` (default 5000, `0` = unlimited) caps
how long a request waits for a free pool slot before being rejected.

Two caveats:

- The primary process reforks a dead worker with no backoff, so a worker
  crash-looping on bad configuration will spin.
- Graceful shutdown — `SIGTERM`/`SIGINT` → drain the pool → exit — is registered
  per worker, not on the primary. The primary dies on the default signal
  disposition.

Some state is still per-process and not shared across workers:

- The transient connect-flow records that `connect` / `wait_for_connection`
  poll — use sticky routing for those.
- **Browser sessions.** The per-user Chromium and its live-view channel live in
  module-level maps beside the process that spawned them, and the browser
  itself listens on loopback inside that container. Cookie capture, every
  `browser_*` tool, and the live view only work on the owning process. Across
  replicas the `X-Browser-Session` key makes that routable (see
  [the proxy setup](docker.md#multiple-replicas)), but **stickiness cannot
  route inside a worker pool** — so keep `CLUSTER_ENABLED` off wherever the
  browser feature is used. Otherwise a second worker answering for the same
  user spawns its own Chromium on the same profile directory and clears the
  singleton lock the first one is holding. See
  [browser session pod affinity](../field-notes/2026-09-10-browser-session-pod-affinity.md).

SSO nonces are stored in the `pending_auth` row beside their `state`, so they
follow the database and need no stickiness. Jot upload tokens are rows in that
same table (under a `__jot_upload__` sentinel `integration`), so they need none
either, and their single-use guarantee holds across every worker and replica —
see [the jots guide](../guides/jots.md#the-upload-token).

## PostgreSQL behaviours worth knowing

These are handled inside the adapter, but they explain what you'll see and why a
custom query written against the wrong assumption breaks.

| Behaviour | Consequence |
|---|---|
| PostgreSQL rejects `1`/`0` for a `BOOLEAN` column | `audit_log.success` and `users.is_admin` are bound as real booleans |
| `?` is not always a placeholder | The adapter's parameter rewriter is a hand-written SQL scanner that skips comments, string literals, quoted identifiers and dollar-quoted strings, and leaves the JSONB `?`, `?|`, `?&` operators alone |
| A transaction is pinned to one pooled client | Inside a `transaction()` callback you must use the executor handed to you — a stray call on the shared `db` silently takes a different connection and runs outside the transaction |
