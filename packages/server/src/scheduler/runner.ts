// The scheduler: periodic housekeeping, each job fired once per interval for
// the whole deployment, however many processes run this loop.
//
// A job is claimed in `scheduler_jobs` with one statement: insert the row, or
// update it only if the last start is at least one interval old. PostgreSQL
// arbitrates, so of N processes ticking at once exactly one sees `changes: 1`
// and runs the job. No connection is held while the job runs (an advisory lock
// would pin one), and the row doubles as the record of when each job last ran
// and how it went. Time comes from the database, so the processes need not
// agree on a clock.
//
// A process that dies mid-job leaves no lock behind: the next interval, anyone
// may claim it again. Jobs must therefore be idempotent, which expiry sweeps
// are.
import type { DbExecutor } from "../db-adapter";

export interface Job {
  /** Stable key in `scheduler_jobs`. */
  name: string;
  intervalSeconds: number;
  run(): Promise<unknown>;
}

export interface SchedulerOptions {
  db: DbExecutor;
  jobs: Job[];
  /** Who claimed a job, for the record (host and pid). */
  owner: string;
  /** How often to look for due jobs. Shorter than the shortest interval. */
  tickMs?: number;
  onRun?: (job: string, result: "ok" | "failed", durationMs: number) => void;
  warn?: (msg: string) => void;
}

export interface Scheduler {
  /** One pass over the jobs. Exposed for tests; the loop calls it. */
  tick(): Promise<void>;
  /** Stop ticking and wait for the job in flight, if any. */
  stop(): Promise<void>;
}

const NOW = "FLOOR(EXTRACT(EPOCH FROM NOW()))::BIGINT";

/** True when this caller may run `job` now. One statement; safe under any concurrency. */
export async function claimJob(db: DbExecutor, job: string, intervalSeconds: number, owner: string): Promise<boolean> {
  const { changes } = await db.run(
    `INSERT INTO scheduler_jobs (job, last_started_at, owner) VALUES (?, ${NOW}, ?)
     ON CONFLICT (job) DO UPDATE SET last_started_at = EXCLUDED.last_started_at, owner = EXCLUDED.owner
       WHERE scheduler_jobs.last_started_at <= ${NOW} - ?`,
    [job, owner, intervalSeconds]
  );
  return changes === 1;
}

async function recordFinish(db: DbExecutor, job: string, owner: string, ok: boolean, error: string | null, durationMs: number) {
  // Only the claimer writes the outcome: a later claim by someone else owns the row.
  await db.run(
    `UPDATE scheduler_jobs SET last_finished_at = ${NOW}, last_ok = ?, last_error = ?, last_duration_ms = ?
      WHERE job = ? AND owner = ?`,
    [ok, error, Math.round(durationMs), job, owner]
  );
}

export function startScheduler(opts: SchedulerOptions): Scheduler {
  const warn = opts.warn ?? ((m: string) => console.warn(`[scheduler] ${m}`));
  const tickMs = opts.tickMs ?? 15_000;
  let stopped = false;
  let running: Promise<void> | null = null;

  async function pass(): Promise<void> {
    for (const job of opts.jobs) {
      if (stopped) return;
      let mine = false;
      try {
        mine = await claimJob(opts.db, job.name, job.intervalSeconds, opts.owner);
      } catch (e) {
        warn(`could not claim ${job.name}: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      if (!mine) continue;
      const started = Date.now();
      let ok = true;
      let error: string | null = null;
      try {
        await job.run();
      } catch (e) {
        ok = false;
        error = (e instanceof Error ? e.message : String(e)).slice(0, 500);
        warn(`${job.name} failed: ${error}`);
      }
      const ms = Date.now() - started;
      try {
        opts.onRun?.(job.name, ok ? "ok" : "failed", ms);
      } catch {
        /* metrics must not stop the loop */
      }
      try {
        await recordFinish(opts.db, job.name, opts.owner, ok, error, ms);
      } catch (e) {
        warn(`could not record ${job.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // One pass at a time: a slow job delays the next look, it never overlaps it.
  function tick(): Promise<void> {
    if (running) return running;
    running = pass().finally(() => {
      running = null;
    });
    return running;
  }

  const timer = setInterval(() => void tick(), tickMs);
  timer.unref?.();
  // Do not wait a full tick after boot.
  void tick();

  return {
    tick,
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (running) await running.catch(() => undefined);
    },
  };
}

export interface JobStatus {
  job: string;
  last_started_at: number;
  last_finished_at: number | null;
  last_ok: boolean | null;
  last_error: string | null;
  last_duration_ms: number | null;
}

export async function listJobStatus(db: DbExecutor): Promise<JobStatus[]> {
  const rows = await db.all<Record<string, unknown>>(
    "SELECT job, last_started_at, last_finished_at, last_ok, last_error, last_duration_ms FROM scheduler_jobs ORDER BY job"
  );
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return rows.map((r) => ({
    job: String(r.job),
    last_started_at: Number(r.last_started_at),
    last_finished_at: num(r.last_finished_at),
    last_ok: r.last_ok === null || r.last_ok === undefined ? null : !!r.last_ok,
    last_error: (r.last_error as string | null) ?? null,
    last_duration_ms: num(r.last_duration_ms),
  }));
}

/** Seconds since any job last started, by the database's clock. null: none ever ran. */
export async function secondsSinceLastRun(db: DbExecutor): Promise<number | null> {
  const row = await db.get<{ age: number | string | null }>(
    `SELECT ${NOW} - MAX(last_started_at) AS age FROM scheduler_jobs`
  );
  return row?.age === null || row?.age === undefined ? null : Number(row.age);
}
