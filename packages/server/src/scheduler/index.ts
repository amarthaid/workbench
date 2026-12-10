import os from "node:os";
import { db } from "../db";
import { schedulerJobRuns } from "../telemetry/metrics";
import { buildJobs } from "./jobs";
import { secondsSinceLastRun, startScheduler, type Scheduler } from "./runner";

/** Start the scheduler in this process, with the real jobs and metrics. */
export function startAppScheduler(): Scheduler {
  return startScheduler({
    db,
    jobs: buildJobs(),
    owner: `${os.hostname()}:${process.pid}`,
    onRun: (job, result) => schedulerJobRuns.inc({ job, result }),
  });
}

const STALE_AFTER_SECONDS = 600;

/**
 * For a web process that does not run the scheduler itself (SCHEDULER_MODE=
 * worker): say so, loudly and repeatedly, when no worker is doing it either.
 * Nothing breaks at once without sweeps, which is exactly why a missing worker
 * would otherwise go unnoticed until a table is large.
 */
export function startSchedulerWatch(opts: { everyMs?: number; warn?: (m: string) => void } = {}): { stop(): void } {
  const warn = opts.warn ?? ((m: string) => console.warn(`[scheduler] ${m}`));
  const check = async () => {
    try {
      const age = await secondsSinceLastRun(db);
      if (age === null || age > STALE_AFTER_SECONDS) {
        warn(
          `no job has run ${age === null ? "yet" : `for ${Math.round(age / 60)} min`}: ` +
            "start the worker (`npm run worker`), or set SCHEDULER_MODE=inline to sweep from the web processes"
        );
      }
    } catch {
      /* the database being down is reported elsewhere */
    }
  };
  // Give a worker starting alongside this process time to make its first claim.
  const first = setTimeout(() => void check(), Math.min(opts.everyMs ?? 3_600_000, 5 * 60_000));
  first.unref?.();
  const timer = setInterval(() => void check(), opts.everyMs ?? 3_600_000);
  timer.unref?.();
  return {
    stop() {
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
