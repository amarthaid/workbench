# PostgreSQL only: what removing SQLite turned up

**Date:** 2026-12-10

SQLite support is gone. `DATABASE_URL` is required and must be a `postgres://`
or `postgresql://` URL. The workbench is run by teams, with several workers or
pods, and every feature that had to work on a file database either cost a
second code path or was already PostgreSQL-only (`CLUSTER_ENABLED`). Removing
the adapter was small. What it was holding up was not.

## Directories were derived from the database path

Browser profiles, jots and Spaces defaulted to `dirname(DATABASE_URL)`. With a
file database that is the data directory. With a URL it is not a directory at
all: `dirname("postgres://user:pw@db:5432/workbench")` is
`postgres://user:pw@db:5432`, and the server happily created
`./postgres:/user:pw@db:5432/browser-profiles` relative to its working
directory, credentials in the path included. Any PostgreSQL deployment that did
not set `BROWSER_PROFILES_DIR`, `JOTS_DIR` and `SPACES_DIR` was writing there.

Fix: a `DATA_DIR` setting (default `./data`), the parent of all three. A
PostgreSQL deployment that relied on the old implicit location has to set
`DATA_DIR` (or move the directories) when upgrading. The compose files set
`DATA_DIR=/data`, which is where the file database used to put them.

## The suite had only ever run on SQLite

176 test files ran against one SQLite file. Only the adapter integration suite
and three multi-account suites also ran on PostgreSQL. Pointing the whole suite
at PostgreSQL failed in four ways, all in tests, none in the server:

- **SQLite-only SQL in fixtures**: `PRAGMA table_info`, `INSERT OR IGNORE`,
  `sqlite_master`, and `1` bound to a BOOLEAN column.
- **Faked timers do not wait for sockets.** A test that starts work, calls
  `vi.advanceTimersByTimeAsync()` and asserts passed on SQLite because the
  driver is synchronous: the query finished inside the microtask queue. On
  PostgreSQL the query is network I/O, so the timer the test wants to fire has
  not been created yet, or the result has not arrived. Such tests now wait on
  the real clock for the I/O (`tests/helpers/pg.ts`, `realSleep`) around the
  faked advance.
- **A fresh database per run was implicit.** The SQLite file lived in a
  per-process temp dir. A PostgreSQL database outlives the run.
- **Suites that rebuild tables** (drop `connections`, swap its unique key) used
  a private SQLite file.

## Test database isolation

The 2026-09-16 incident (a run that emptied a live `users` table) is the reason
this is strict:

- `vitest.config.ts` refuses to start unless the database name in
  `TEST_POSTGRES_URL` contains `test`.
- Each run gets a schema of its own (`vitest_<pid>_<time>`), selected through
  the connection string (`options=-c search_path=...`), created and dropped by
  `tests/global-setup.ts`. Nothing a suite does reaches `public`.
- `TEST_POSTGRES_URL` as the tests see it points at a second schema
  (`..._iso`) for the suites that mutate the schema itself, and
  `freshSchemaDb(tag)` gives a file a schema to itself.
- `DATA_DIR` and `WORKSPACE_DIR` are pinned to a temp dir, and
  `tests/db-isolation.test.ts` asserts all of the above.

Locally: `docker compose -f docker-compose.test.yml up -d`, then `npm test`.

## Coming from SQLite

The migration tool (`npm run migrate:sqlite-to-postgres`) needed
`better-sqlite3`, so it left with it. Migrate on v0.36, then upgrade.
`AUDIT_LOG_DEST=sqlite` (the old name for `db`) is no longer accepted.

The image no longer installs a compiler toolchain: `better-sqlite3` was the
only native module.
