// Graceful shutdown. Dependency-free on purpose: route modules import
// trackLongLived from here, and index.ts wires the real steps in.
//
// Why it matters: per-user chromium profiles live on a shared volume. During
// a rolling deploy the old pod is still running while the new one takes
// requests, and a chromium killed without a clean exit leaves its
// SingletonLock behind. So on SIGTERM the process stops taking requests,
// closes every chromium it owns (chromium removes its own lock), then runs
// the old teardown, all inside one deadline.
// See docs/findings/2026-12-04-graceful-shutdown-rolling-deploy.md.
import type { ServerResponse } from "node:http";

let draining = false;

/** True once shutdown has started. There is no readiness route; see the findings note. */
export function isDraining(): boolean {
  return draining;
}

/** Test seam. */
export function resetDrainingForTests(): void {
  draining = false;
  longLived.clear();
}

// Hijacked responses that live as long as the client wants (live-view SSE,
// audio SSE, audio uplink, the audio forward hop). They would hold
// server.close() open forever, so shutdown ends them first and the client
// reconnects, to another pod.
const longLived = new Map<ServerResponse, () => void>();

export function trackLongLived(res: ServerResponse, end?: () => void): void {
  const stop = end ?? (() => { try { res.end(); } catch { /* gone */ } });
  // A stream that opens after shutdown started (it was already routed here)
  // would never be ended by endLongLived: end it now so the client
  // reconnects to a live server.
  if (draining) {
    try { stop(); } catch { /* noop */ }
    return;
  }
  longLived.set(res, stop);
  res.once("close", () => longLived.delete(res));
}

export function longLivedCount(): number {
  return longLived.size;
}

export function endLongLived(): number {
  const all = [...longLived.values()];
  longLived.clear();
  for (const stop of all) {
    try { stop(); } catch { /* noop */ }
  }
  return all.length;
}

export interface ClosableApp {
  close(): Promise<unknown>;
  server: { closeAllConnections(): void };
}

/**
 * Stop accepting connections and let in-flight requests finish. Fastify's
 * close() stops listening, closes idle keep-alive sockets and answers 503 to
 * anything new on a busy one. Long-lived streams are ended right away; a
 * request still running after drainMs has its socket closed.
 */
export async function closeHttp(app: ClosableApp, drainMs: number): Promise<void> {
  const closing = app.close();
  endLongLived();
  let timer: NodeJS.Timeout | undefined;
  const drained = await Promise.race([
    closing.then(() => true, () => true),
    new Promise<boolean>((r) => { timer = setTimeout(() => r(false), drainMs); }),
  ]);
  clearTimeout(timer);
  if (drained) return;
  console.warn(`[shutdown] requests still open after ${drainMs}ms; closing their connections`);
  app.server.closeAllConnections();
  await closing.catch(() => undefined);
}

export interface ShutdownStep {
  name: string;
  run: () => Promise<unknown>;
  /** Cap for this step; it also never runs past the overall deadline. */
  timeoutMs?: number;
}

export interface ShutdownOpts {
  deadlineMs: number;
  exit: (code: number) => void;
  log?: (msg: string) => void;
}

/**
 * Run the steps in order, each bounded by its own cap and by what is left of
 * the deadline. A step that throws or hangs is logged and skipped; the next
 * one still runs. Always calls exit: 0 when every step finished, 1 otherwise.
 * A hard timer also calls exit(1) at the deadline, in case a step's timeout
 * cannot fire (for example the event loop is blocked between steps).
 */
export async function runShutdown(steps: ShutdownStep[], opts: ShutdownOpts): Promise<void> {
  draining = true;
  const log = opts.log ?? ((m: string) => console.log(m));
  const start = Date.now();
  let exited = false;
  const exitOnce = (code: number) => {
    if (exited) return;
    exited = true;
    clearTimeout(hard);
    opts.exit(code);
  };
  const hard = setTimeout(() => {
    log(`[shutdown] deadline of ${opts.deadlineMs}ms reached; exiting`);
    exitOnce(1);
  }, opts.deadlineMs);

  let clean = true;
  for (const step of steps) {
    if (exited) return;
    const left = opts.deadlineMs - (Date.now() - start);
    if (left <= 0) { clean = false; log(`[shutdown] skipped ${step.name}: out of time`); continue; }
    const cap = Math.min(step.timeoutMs ?? left, left);
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      Promise.resolve().then(step.run).then(() => "ok" as const, (e: unknown) => e),
      new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), cap); }),
    ]);
    clearTimeout(timer);
    if (outcome === "ok") log(`[shutdown] ${step.name} done (${Date.now() - start}ms)`);
    else if (outcome === "timeout") { clean = false; log(`[shutdown] ${step.name} timed out after ${cap}ms`); }
    else { clean = false; log(`[shutdown] ${step.name} failed: ${outcome instanceof Error ? outcome.message : String(outcome)}`); }
  }
  exitOnce(clean ? 0 : 1);
}

export interface ShutdownDeps {
  /** Null when the signal came before the app was listening. */
  app: () => ClosableApp | null;
  closeBrowsers: (budgetMs: number) => Promise<unknown>;
  /** Remove this process's host lease, after its browsers are closed. */
  stopLease?: () => Promise<unknown>;
  stopPulse: () => Promise<unknown>;
  /** `final: false` for the early flush that keeps the copy running. */
  flushAudit: (timeoutMs: number, opts: { final: boolean }) => Promise<unknown>;
  closeDb: () => Promise<unknown>;
}

/** Per-step caps for a budget. Every cap is also bounded by what is left of the deadline. */
export function shutdownCaps(budgetMs: number) {
  const part = (max: number, share: number) => Math.min(max, Math.floor(budgetMs * share));
  return {
    httpDrain: part(10_000, 0.36),
    http: part(10_500, 0.4),
    earlyAudit: part(2_000, 0.08),
    browsersBudget: part(5_000, 0.2),
    browsers: part(6_000, 0.24),
    lease: part(1_000, 0.04),
    pulse: part(2_000, 0.08),
    auditFlush: part(3_000, 0.12),
    audit: part(3_500, 0.14),
    db: part(2_000, 0.08),
  };
}

/**
 * The shutdown sequence, in order, sized from the overall budget so that the
 * step caps add up to no more than it (at the default 25 s: 10.5 + 6 + 1 + 2
 * + 3.5 + 2): a step that hangs uses its own slice, never the next one's, so
 * the DB is closed even when the browser close hangs.
 * (a) stop taking requests: long-lived streams end at once so their clients
 *     reconnect to another pod, other requests get a drain window; the audit
 *     queue is flushed at the same time, because under Docker's default 10 s
 *     stop timeout the process can be SIGKILLed before the end of the drain;
 * (b) close every chromium this process owns, so each removes its own
 *     SingletonLock from the shared profile volume, then remove the host
 *     lease (other hosts may now clear whatever lock is left at once);
 * (c) PulseAudio, the audit flush again (what the drained requests wrote),
 *     the DB.
 */
export function buildShutdownSteps(deps: ShutdownDeps, budgetMs: number): ShutdownStep[] {
  const caps = shutdownCaps(budgetMs);
  return [
    {
      name: "http",
      timeoutMs: caps.http,
      run: async () => {
        const app = deps.app();
        await Promise.all([
          app ? closeHttp(app, caps.httpDrain) : Promise.resolve(),
          deps.flushAudit(caps.earlyAudit, { final: false }).catch(() => undefined),
        ]);
      },
    },
    { name: "browsers", timeoutMs: caps.browsers, run: () => deps.closeBrowsers(caps.browsersBudget) },
    ...(deps.stopLease ? [{ name: "lease", timeoutMs: caps.lease, run: deps.stopLease }] : []),
    { name: "pulse", run: deps.stopPulse, timeoutMs: caps.pulse },
    { name: "audit", run: () => deps.flushAudit(caps.auditFlush, { final: true }), timeoutMs: caps.audit },
    { name: "db", run: deps.closeDb, timeoutMs: caps.db },
  ];
}

/**
 * Signal handling for one process. The first signal starts `onFirst`. A
 * repeat within `graceMs` is ignored: a terminal Ctrl-C reaches the cluster
 * primary and its workers, and the primary then forwards it, so one key
 * press can arrive twice in a few milliseconds. A repeat after that is a
 * person asking again, and gets `onForce` (exit now).
 */
export function createSignalHandler(opts: {
  onFirst: (signal: NodeJS.Signals) => void;
  onForce: (signal: NodeJS.Signals) => void;
  graceMs?: number;
  now?: () => number;
}): (signal: NodeJS.Signals) => void {
  const graceMs = opts.graceMs ?? 1000;
  const now = opts.now ?? Date.now;
  let firstAt: number | null = null;
  return (signal) => {
    if (firstAt === null) {
      firstAt = now();
      opts.onFirst(signal);
      return;
    }
    if (now() - firstAt > graceMs) opts.onForce(signal);
  };
}

/** The shape of a cluster worker that drainWorkers needs. */
export interface WorkerLike {
  process: { kill(signal?: NodeJS.Signals | number): boolean; exitCode: number | null; signalCode: NodeJS.Signals | null };
  once(event: "exit", fn: () => void): unknown;
}

/**
 * Cluster primary: pass the signal on, so each worker runs its own graceful
 * shutdown (a worker whose primary exits first is just disconnected and dies
 * on the spot, chromium and all), wait for them, SIGKILL stragglers. `failed`
 * counts workers that exited non-zero (their own shutdown was not clean), so
 * the primary can exit 1 like a single process would.
 */
export async function drainWorkers(
  workers: WorkerLike[],
  signal: NodeJS.Signals,
  timeoutMs: number
): Promise<{ killed: number; failed: number }> {
  const alive = workers.filter((w) => w.process.exitCode === null && w.process.signalCode === null);
  const exits = alive.map((w) => new Promise<void>((r) => { w.once("exit", () => r()); }));
  for (const w of alive) {
    try { w.process.kill(signal); } catch { /* gone */ }
  }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(exits),
    new Promise<void>((r) => { timer = setTimeout(r, timeoutMs); }),
  ]);
  clearTimeout(timer);
  let killed = 0;
  let failed = 0;
  for (const w of alive) {
    if (w.process.exitCode === null && w.process.signalCode === null) {
      try { w.process.kill("SIGKILL"); killed++; } catch { /* gone */ }
    } else if (w.process.exitCode !== 0) {
      failed++;
    }
  }
  return { killed, failed };
}

/** The primary's exit code after drainWorkers: 1 when any worker was killed or did not shut down cleanly. */
export function primaryExitCode(r: { killed: number; failed: number }): number {
  return r.killed > 0 || r.failed > 0 ? 1 : 0;
}
