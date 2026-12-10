#!/usr/bin/env node
// The worker: background work that does not belong to a request.
//
//   npm run worker -w @a-workbench/server
//   node --import tsx server/worker/cli.js        (in the image)
//
// Same image and same environment as the server, no HTTP port of its own.
// Today it runs the scheduler. It is safe to run more than one: each job is
// claimed in the database, so it still fires once per interval.
import { config } from "../config";
import { db, initDb } from "../db";
import { startAppScheduler } from "../scheduler";
import { startMetricsListener } from "../telemetry/metrics-route";

const STOP_TIMEOUT_MS = 20_000;

export async function runWorker(): Promise<() => Promise<void>> {
  // Idempotent, and it means a worker rolled out before the server still finds
  // its tables.
  await initDb();
  const scheduler = startAppScheduler();
  const metrics = await startMetricsListener();
  console.log(`[worker] started (pid ${process.pid}): scheduler${config.SCHEDULER_DISK_SWEEPS ? " with disk sweeps" : ""}`);
  return async () => {
    await scheduler.stop();
    await metrics?.close().catch(() => undefined);
    await db.close();
  };
}

async function main(): Promise<void> {
  const stop = await runWorker();
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[worker] ${signal}: stopping`);
    const force = setTimeout(() => process.exit(1), STOP_TIMEOUT_MS);
    force.unref();
    void stop()
      .catch((e) => console.error("[worker] stop failed:", e instanceof Error ? e.message : e))
      .finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

// Only when invoked as the CLI, so the module stays importable by tests.
if (process.argv[1] && /worker[/\\]cli\.(ts|js)$/.test(process.argv[1])) {
  main().catch((e) => {
    console.error("[worker] failed to start:", e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
