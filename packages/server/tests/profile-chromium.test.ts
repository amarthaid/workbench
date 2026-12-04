import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync, rmSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  userProfileDir,
  profilesBaseDir,
  activeProfiles,
  clearStaleSingletonLocks,
  stopChromiumGracefully,
} from "../src/auth/profile-chromium";

describe("profile-chromium dirs", () => {
  it("derives a per-user dir under the base", () => {
    const dir = userProfileDir("user-abc");
    expect(dir.startsWith(profilesBaseDir())).toBe(true);
    expect(dir.endsWith("user-abc")).toBe(true);
  });
  it("sanitizes path-traversal characters in the userId", () => {
    const dir = userProfileDir("../../etc/passwd");
    expect(dir).not.toContain("..");
    expect(dir.startsWith(profilesBaseDir())).toBe(true);
  });
  it("exports a shared activeProfiles lock set", () => {
    expect(activeProfiles instanceof Set).toBe(true);
  });
});

describe("clearStaleSingletonLocks", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "prof-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const lock = (target: string) => symlinkSync(target, join(dir, "SingletonLock"));
  const siblings = () => {
    writeFileSync(join(dir, "SingletonCookie"), "x");
    writeFileSync(join(dir, "SingletonSocket"), "x");
  };
  const present = (name: string) => {
    try { lstatSync(join(dir, name)); return true; } catch { return false; }
  };

  it("returns at once on a clean profile, without waiting or touching data", async () => {
    mkdirSync(join(dir, "Default"), { recursive: true });
    const sleep = vi.fn(async () => undefined);
    const t0 = Date.now();
    await expect(clearStaleSingletonLocks(dir, { sleep, waitMs: 15_000 })).resolves.toBe("none");
    expect(Date.now() - t0).toBeLessThan(200);
    expect(sleep).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "Default"))).toBe(true);
  });

  it("keeps a lock held by a live chromium on this host", async () => {
    lock("pod-a-4242");
    siblings();
    const isAlive = vi.fn(() => true);
    await expect(clearStaleSingletonLocks(dir, { hostname: "pod-a", isAlive })).resolves.toBe("kept-live-local");
    expect(isAlive).toHaveBeenCalledWith(4242);
    expect(present("SingletonLock")).toBe(true);
    expect(present("SingletonSocket")).toBe(true);
  });

  it("clears a lock on this host whose pid is gone, at once", async () => {
    lock("pod-a-4242");
    siblings();
    const sleep = vi.fn(async () => undefined);
    await expect(clearStaleSingletonLocks(dir, { hostname: "pod-a", isAlive: () => false, sleep })).resolves.toBe("cleared");
    expect(sleep).not.toHaveBeenCalled();
    for (const n of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) expect(present(n)).toBe(false);
  });

  it("uses the real liveness probe for this process's own pid", async () => {
    lock(`pod-a-${process.pid}`);
    await expect(clearStaleSingletonLocks(dir, { hostname: "pod-a" })).resolves.toBe("kept-live-local");
  });

  it("waits for another host's lock, then clears it as stale", async () => {
    // chromium writes the lock as a symlink encoding <hostname>-<pid>; the
    // target need not exist (and here points at a pod that died).
    lock("dead-pod-k8f84-424");
    siblings();
    const sleep = vi.fn(() => new Promise<void>((r) => setTimeout(r, 5)));
    const t0 = Date.now();
    await expect(
      clearStaleSingletonLocks(dir, { hostname: "pod-a", isAlive: () => true, waitMs: 60, pollMs: 10, sleep })
    ).resolves.toBe("cleared");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
    expect(sleep).toHaveBeenCalled();
    for (const n of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) expect(present(n)).toBe(false);
  });

  it("stops waiting as soon as the other host releases the lock, and deletes nothing", async () => {
    lock("old-pod-7c9-31");
    let polls = 0;
    const sleep = vi.fn(async () => {
      polls++;
      // The old pod's chromium exits cleanly on the second poll.
      if (polls === 2) rmSync(join(dir, "SingletonLock"), { force: true });
    });
    // A file chromium leaves for itself; the released path must not touch it.
    writeFileSync(join(dir, "SingletonCookie"), "x");
    await expect(
      clearStaleSingletonLocks(dir, { hostname: "pod-a", waitMs: 10_000, pollMs: 1, sleep })
    ).resolves.toBe("released");
    expect(polls).toBe(2);
    expect(present("SingletonCookie")).toBe(true);
  });

  it("clears another host's lock at once when the wait is 0", async () => {
    lock("dead-pod-k8f84-424");
    const sleep = vi.fn(async () => undefined);
    await expect(clearStaleSingletonLocks(dir, { hostname: "pod-a", waitMs: 0, sleep })).resolves.toBe("cleared");
    expect(sleep).not.toHaveBeenCalled();
    expect(present("SingletonLock")).toBe(false);
  });

  it("clears a lock it cannot parse without waiting", async () => {
    writeFileSync(join(dir, "SingletonLock"), "not a symlink");
    const sleep = vi.fn(async () => undefined);
    await expect(clearStaleSingletonLocks(dir, { hostname: "pod-a", sleep })).resolves.toBe("cleared");
    expect(sleep).not.toHaveBeenCalled();
    expect(present("SingletonLock")).toBe(false);
  });
});

describe("stopChromiumGracefully", () => {
  function fakeProc(onSignal?: (sig: string, p: any) => void) {
    const p: any = new EventEmitter();
    p.exitCode = null;
    p.signalCode = null;
    p.kill = vi.fn((sig: string) => { onSignal?.(sig, p); return true; });
    return p;
  }
  const exit = (p: any, code: number | null, signal: string | null = null) => {
    p.exitCode = code;
    p.signalCode = signal;
    p.emit("exit", code, signal);
  };

  it("asks over CDP first and does not signal a browser that exits", async () => {
    const p = fakeProc();
    const browserClose = vi.fn(async () => { setTimeout(() => exit(p, 0), 5); return {}; });
    await expect(stopChromiumGracefully(p, { graceMs: 1000, browserClose })).resolves.toBe("exited");
    expect(browserClose).toHaveBeenCalledOnce();
    expect(p.kill).not.toHaveBeenCalled();
  });

  it("falls back to SIGTERM when CDP is unavailable", async () => {
    const p = fakeProc((sig, proc) => { if (sig === "SIGTERM") setTimeout(() => exit(proc, null, "SIGTERM"), 5); });
    const browserClose = vi.fn(async () => { throw new Error("socket closed"); });
    await expect(stopChromiumGracefully(p, { graceMs: 1000, browserClose })).resolves.toBe("exited");
    expect(p.kill).toHaveBeenCalledWith("SIGTERM");
    expect(p.kill).not.toHaveBeenCalledWith("SIGKILL");
  });

  it("SIGKILLs a browser still running after the grace period", async () => {
    const p = fakeProc();
    const t0 = Date.now();
    await expect(stopChromiumGracefully(p, { graceMs: 50 })).resolves.toBe("killed");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(45);
    expect(p.kill).toHaveBeenCalledWith("SIGTERM");
    expect(p.kill).toHaveBeenLastCalledWith("SIGKILL");
  });

  it("is a no-op for a process that already exited", async () => {
    const p = fakeProc();
    p.exitCode = 0;
    await expect(stopChromiumGracefully(p, { graceMs: 1000 })).resolves.toBe("exited");
    expect(p.kill).not.toHaveBeenCalled();
  });
});
