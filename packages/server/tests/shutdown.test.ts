import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import {
  runShutdown,
  buildShutdownSteps,
  closeHttp,
  drainWorkers,
  isDraining,
  trackLongLived,
  longLivedCount,
  resetDrainingForTests,
  shutdownCaps,
  createSignalHandler,
  primaryExitCode,
  type WorkerLike,
} from "../src/shutdown";

beforeEach(() => resetDrainingForTests());

const never = () => new Promise<never>(() => undefined);

describe("runShutdown", () => {
  it("runs the steps in order (http, browsers, then db) and exits 0", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    const step = (name: string) => ({ name, run: async () => { order.push(name); } });
    await runShutdown([step("http"), step("browsers"), step("pulse"), step("audit"), step("db")], {
      deadlineMs: 1000, exit, log: () => undefined,
    });
    expect(order).toEqual(["http", "browsers", "pulse", "audit", "db"]);
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("marks the process as draining before the first step runs", async () => {
    let seen: boolean | null = null;
    await runShutdown([{ name: "http", run: async () => { seen = isDraining(); } }], {
      deadlineMs: 1000, exit: () => undefined, log: () => undefined,
    });
    expect(seen).toBe(true);
  });

  it("moves on past a step that hangs, still closes the db, and exits 1", async () => {
    const exit = vi.fn();
    const db = vi.fn(async () => undefined);
    const t0 = Date.now();
    await runShutdown(
      [
        { name: "browsers", run: never, timeoutMs: 30 },
        { name: "db", run: db },
      ],
      { deadlineMs: 1000, exit, log: () => undefined }
    );
    expect(Date.now() - t0).toBeLessThan(500);
    expect(db).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("moves on past a step that throws", async () => {
    const exit = vi.fn();
    const db = vi.fn(async () => undefined);
    await runShutdown(
      [
        { name: "pulse", run: async () => { throw new Error("boom"); } },
        { name: "db", run: db },
      ],
      { deadlineMs: 1000, exit, log: () => undefined }
    );
    expect(db).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("respects the overall deadline even when no step has its own cap", async () => {
    const exit = vi.fn();
    const later = vi.fn(async () => undefined);
    const t0 = Date.now();
    await runShutdown(
      [
        { name: "http", run: never },
        { name: "db", run: later },
      ],
      { deadlineMs: 60, exit, log: () => undefined }
    );
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(55);
    expect(took).toBeLessThan(500);
    // Out of time: later steps are skipped, and the process still exits, once.
    expect(later).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe("buildShutdownSteps + runShutdown", () => {
  function deps(order: string[], over: Partial<Parameters<typeof buildShutdownSteps>[0]> = {}) {
    return {
      app: () => ({
        close: async () => { order.push("app.close"); },
        server: { closeAllConnections: () => { order.push("closeAll"); } },
      }),
      closeBrowsers: vi.fn(async () => { order.push("browsers"); }),
      stopLease: async () => { order.push("lease"); },
      stopPulse: async () => { order.push("pulse"); },
      flushAudit: vi.fn(async (_ms: number, o: { final: boolean }) => { order.push(o.final ? "audit" : "audit-early"); }),
      closeDb: async () => { order.push("db"); },
      ...over,
    };
  }

  it("closes the app and every owned browser before the db, then exits 0", async () => {
    const order: string[] = [];
    const exit = vi.fn(() => { order.push("exit"); });
    const d = deps(order);
    await runShutdown(buildShutdownSteps(d, 25_000), { deadlineMs: 25_000, exit, log: () => undefined });
    // The audit copy is flushed while HTTP drains (a SIGKILL at Docker's
    // default 10 s may come before the end), and once more at the end.
    expect(order).toEqual(["app.close", "audit-early", "browsers", "lease", "pulse", "audit", "db", "exit"]);
    expect(exit).toHaveBeenCalledWith(0);
    // The browser budget is sized from the overall one: 20%, capped at 5 s.
    expect(d.closeBrowsers).toHaveBeenCalledWith(5_000);
    expect(d.flushAudit).toHaveBeenNthCalledWith(1, 2_000, { final: false });
    expect(d.flushAudit).toHaveBeenNthCalledWith(2, 3_000, { final: true });
  });

  it("skips HTTP when the app never started listening", async () => {
    const order: string[] = [];
    await runShutdown(buildShutdownSteps(deps(order, { app: () => null }), 1000), {
      deadlineMs: 1000, exit: () => undefined, log: () => undefined,
    });
    expect(order).toEqual(["audit-early", "browsers", "lease", "pulse", "audit", "db"]);
  });

  it("caps every step so that together they fit the budget", () => {
    for (const budget of [300, 5_000, 10_000, 25_000, 60_000]) {
      const steps = buildShutdownSteps(deps([]), budget);
      const total = steps.reduce((sum, st) => sum + (st.timeoutMs ?? Infinity), 0);
      expect(total).toBeLessThanOrEqual(budget);
      const caps = shutdownCaps(budget);
      // The inner budgets stay inside their step's cap.
      expect(caps.httpDrain).toBeLessThan(caps.http);
      expect(caps.browsersBudget).toBeLessThan(caps.browsers);
      expect(caps.auditFlush).toBeLessThan(caps.audit);
    }
  });

  it("still closes the db, inside the deadline, when browser close hangs", async () => {
    const order: string[] = [];
    const exit = vi.fn(() => { order.push("exit"); });
    const t0 = Date.now();
    // 300 ms budget: the hung browser step is cut at its own cap, so the
    // steps after it still get their slices.
    await runShutdown(
      buildShutdownSteps(deps(order, { closeBrowsers: () => never() }), 300),
      { deadlineMs: 300, exit, log: () => undefined }
    );
    expect(Date.now() - t0).toBeLessThan(300 + 100);
    expect(order).toEqual(["app.close", "audit-early", "lease", "pulse", "audit", "db", "exit"]);
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("a hung pulse stop does not keep the db open", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    await runShutdown(
      buildShutdownSteps(deps(order, { stopPulse: () => never() }), 25_000),
      { deadlineMs: 25_000, exit, log: () => undefined }
    );
    // pulse is capped at 2 s, then audit and db still run.
    expect(order).toEqual(["app.close", "audit-early", "browsers", "lease", "audit", "db"]);
    expect(exit).toHaveBeenCalledWith(1);
  }, 10_000);
});

describe("createSignalHandler", () => {
  it("starts once, ignores a duplicate within the grace, forces on a later repeat", () => {
    let t = 1000;
    const onFirst = vi.fn();
    const onForce = vi.fn();
    const handle = createSignalHandler({ onFirst, onForce, graceMs: 1000, now: () => t });
    handle("SIGINT");
    expect(onFirst).toHaveBeenCalledWith("SIGINT");
    // The same Ctrl-C forwarded by the cluster primary a moment later.
    t += 20;
    handle("SIGINT");
    expect(onFirst).toHaveBeenCalledOnce();
    expect(onForce).not.toHaveBeenCalled();
    // A person pressing it again.
    t += 1500;
    handle("SIGTERM");
    expect(onForce).toHaveBeenCalledWith("SIGTERM");
    expect(onFirst).toHaveBeenCalledOnce();
  });
});

describe("trackLongLived", () => {
  it("ends a stream opened after shutdown started instead of tracking it", async () => {
    await runShutdown([], { deadlineMs: 100, exit: () => undefined, log: () => undefined });
    const res = new EventEmitter() as EventEmitter & { end: () => void };
    res.end = vi.fn();
    trackLongLived(res as unknown as http.ServerResponse);
    expect(res.end).toHaveBeenCalledOnce();
    expect(longLivedCount()).toBe(0);
  });
});

describe("closeHttp", () => {
  it("lets an in-flight request finish and ends a long-lived stream", async () => {
    const app = Fastify();
    let release!: () => void;
    app.get("/slow", async () => {
      await new Promise<void>((r) => { release = r; });
      return { ok: true };
    });
    app.get("/stream", async (_req, reply) => {
      reply.hijack();
      reply.raw.writeHead(200, { "Content-Type": "text/event-stream" });
      reply.raw.write(": open\n\n");
      trackLongLived(reply.raw);
      return reply;
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as AddressInfo).port;

    // The stream is open and tracked.
    const streamEnded = new Promise<void>((resolve) => {
      http.get(`http://127.0.0.1:${port}/stream`, (res) => {
        res.on("data", () => undefined);
        res.on("end", () => resolve());
      });
    });
    await vi.waitFor(() => expect(longLivedCount()).toBe(1));

    const slow = fetch(`http://127.0.0.1:${port}/slow`).then((r) => r.json());
    await vi.waitFor(() => expect(typeof release).toBe("function"));

    const closing = closeHttp(app, 2000);
    await streamEnded; // ended by shutdown, not by the client
    expect(longLivedCount()).toBe(0);
    // Not listening any more.
    await expect(fetch(`http://127.0.0.1:${port}/slow`)).rejects.toThrow();
    release();
    await expect(slow).resolves.toEqual({ ok: true });
    await closing;
  });

  it("closes connections still open after the drain window", async () => {
    const closeAllConnections = vi.fn();
    let resolveClose!: () => void;
    const app = {
      close: () => new Promise<void>((r) => { resolveClose = r; }),
      server: { closeAllConnections: vi.fn(() => { closeAllConnections(); resolveClose(); }) },
    };
    const t0 = Date.now();
    await closeHttp(app, 40);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(35);
    expect(closeAllConnections).toHaveBeenCalledOnce();
  });

  it("does not force-close when the app drains in time", async () => {
    const app = { close: async () => undefined, server: { closeAllConnections: vi.fn() } };
    await closeHttp(app, 1000);
    expect(app.server.closeAllConnections).not.toHaveBeenCalled();
  });
});

describe("drainWorkers", () => {
  function fakeWorker(exitsOn: "SIGTERM" | "never") {
    const w = new EventEmitter() as EventEmitter & WorkerLike;
    const proc = {
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: vi.fn((sig?: NodeJS.Signals | number) => {
        if (sig === "SIGKILL" || (exitsOn === "SIGTERM" && sig === "SIGTERM")) {
          setTimeout(() => { proc.exitCode = 0; w.emit("exit"); }, 5);
        }
        return true;
      }),
    };
    (w as unknown as { process: typeof proc }).process = proc;
    return w;
  }

  it("forwards the signal and waits for every worker", async () => {
    const ws = [fakeWorker("SIGTERM"), fakeWorker("SIGTERM")];
    await expect(drainWorkers(ws, "SIGTERM", 1000)).resolves.toEqual({ killed: 0, failed: 0 });
    for (const w of ws) expect(w.process.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("SIGKILLs a worker still running at the deadline", async () => {
    const good = fakeWorker("SIGTERM");
    const stuck = fakeWorker("never");
    const r = await drainWorkers([good, stuck], "SIGTERM", 50);
    expect(r).toEqual({ killed: 1, failed: 0 });
    // A primary that had to kill a worker exits 1, like a single process whose shutdown timed out.
    expect(primaryExitCode(r)).toBe(1);
    expect(stuck.process.kill).toHaveBeenLastCalledWith("SIGKILL");
    expect(good.process.kill).not.toHaveBeenCalledWith("SIGKILL");
  });

  it("counts a worker whose own shutdown exited non-zero, and the primary exits 1", async () => {
    const w = fakeWorker("SIGTERM");
    w.process.kill = vi.fn(() => {
      setTimeout(() => { (w.process as { exitCode: number | null }).exitCode = 1; w.emit("exit"); }, 5);
      return true;
    });
    const r = await drainWorkers([w], "SIGTERM", 1000);
    expect(r).toEqual({ killed: 0, failed: 1 });
    expect(primaryExitCode(r)).toBe(1);
    expect(primaryExitCode({ killed: 0, failed: 0 })).toBe(0);
  });
});
