# A worker process and a scheduler that fires once

**Date:** 2026-12-10

## What was wrong

Expiry cleanup was spread over three mechanisms:

- **Five `setInterval` reapers** (connect links, jot uploads, Space uploads,
  vault one-time links, plus the vault recent-values ring) started in every
  server process. With `CLUSTER_ENABLED` and several pods that is one DELETE
  per worker per pod per minute, all for the same rows.
- **Three DELETEs on the request path.** Minting an OAuth state, an
  authorization code or a refresh token ended with
  `DELETE FROM <table> WHERE expires_at < now`: a table-wide sweep paid for by
  whoever happened to sign in.
- **One sweep with no caller.** `reapExpiredPresigns` was exported and tested
  and never started. Presigned-URL rows were only ever removed because the
  OAuth-state DELETE above is not scoped to a flow.

None of it was a correctness bug: every lookup filters on `expires_at > now`,
so an unswept row is dead, only not gone.

## What it is now

One scheduler (`src/scheduler`), run by a worker process (`src/worker/cli.ts`),
with the jobs listed in one file (`src/scheduler/jobs.ts`). The in-process
timers and the request-path DELETEs are gone. The vault recent-values ring
keeps its own timer: it is memory in one process, not a row.

## Firing once without a lock

The obvious tool, `pg_try_advisory_lock`, has two problems here. A session lock
lives on a connection, and the pool hands out a different one per statement. A
transaction lock means holding a transaction, and a pooled connection, for as
long as the job runs. And either only stops two runs overlapping: the second
process runs the job right after the first, so N processes still run it N
times.

A claim row does all of it in one statement:

```sql
INSERT INTO scheduler_jobs (job, last_started_at, owner) VALUES (?, <now>, ?)
ON CONFLICT (job) DO UPDATE SET last_started_at = EXCLUDED.last_started_at, owner = EXCLUDED.owner
  WHERE scheduler_jobs.last_started_at <= <now> - <interval>
```

`changes === 1` means this process runs the job. PostgreSQL arbitrates, nothing
is held while the job runs, and a process that dies mid-job leaves nothing to
clean up: the row simply becomes claimable again an interval later. `<now>` is
the database clock, so the processes do not need to agree on the time. The row
is also the record: when each job last ran, whether it failed and with what.

The loop ticks every 15 s and asks for each job, which is cheaper than it
sounds (one indexed upsert that changes nothing) and avoids a job being skipped
because a timer fired a few milliseconds short of its interval.

## The failure mode worth designing for

Moving cleanup out of the server means a deployment that forgets the worker
loses it silently, and nothing fails until a table is large. So:

- A server that does not run the scheduler itself warns, and keeps warning
  hourly, when no job has started for ten minutes.
- The admin Instance card shows where the scheduler runs and whether it is.
- `SCHEDULER_MODE=inline` runs it in the server processes for a deployment
  that does not want a second process. The claim makes that safe under
  `CLUSTER_ENABLED` too.

## Kept out of the worker

`auth/profile-chromium.ts` has the default for the profiles directory and
imports Playwright. The job list repeats the one-line default instead of
importing it, for the reason `reap/profiles.ts` is a leaf module: a sweep needs
a path.
