import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync, rmSync, lstatSync, chmodSync, utimesSync } from "node:fs";
import { startHostLease, touchLease } from "../src/auth/profile-lease";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  userProfileDir,
  profilesBaseDir,
  activeProfiles,
  clearStaleSingletonLocks,
  clearOwnDeadLock,
  stopChromiumGracefully,
  readProcInfo,
  BrowserBusyElsewhereError,
  isBrowserBusyElsewhere,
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
  afterEach(() => {
    try { chmodSync(dir, 0o700); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  });

  const lock = (target: string) => symlinkSync(target, join(dir, "SingletonLock"));
  const relock = (target: string) => { rmSync(join(dir, "SingletonLock"), { force: true }); lock(target); };
  const siblings = () => {
    writeFileSync(join(dir, "SingletonCookie"), "x");
    writeFileSync(join(dir, "SingletonSocket"), "x");
  };
  const present = (name: string) => {
    try { lstatSync(join(dir, name)); return true; } catch { return false; }
  };
  const allGone = () => {
    for (const n of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) expect(present(n)).toBe(false);
  };
  // Release-request seams, so no test writes under the real profiles dir.
  const releaseSeams = () => ({
    requestRelease: vi.fn(async () => undefined),
    withdrawRelease: vi.fn(async () => undefined),
  });
  const chromiumOn = (d: string, ppid: number) => () => ({ cmdline: `chromium\0--headless=new\0--user-data-dir=${d}\0`, ppid });

  it("returns at once on a clean profile, without waiting or touching data", async () => {
    mkdirSync(join(dir, "Default"), { recursive: true });
    const sleep = vi.fn(async () => undefined);
    const t0 = Date.now();
    await expect(clearStaleSingletonLocks(dir, { sleep, waitMs: 15_000 })).resolves.toBe("none");
    expect(Date.now() - t0).toBeLessThan(200);
    expect(sleep).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "Default"))).toBe(true);
  });

  describe("a lock from this host", () => {
    it("keeps a lock held by a chromium this process tracks for the profile", async () => {
      lock("pod-a-4242");
      siblings();
      const procInfo = vi.fn(() => null);
      await expect(
        clearStaleSingletonLocks(dir, { hostname: "pod-a", isAlive: () => true, ownsPid: (pid) => pid === 4242, procInfo })
      ).resolves.toBe("kept-live-local");
      expect(procInfo).not.toHaveBeenCalled();
      expect(present("SingletonLock")).toBe(true);
      expect(present("SingletonSocket")).toBe(true);
    });

    it("clears a lock whose pid is gone, at once", async () => {
      lock("pod-a-4242");
      siblings();
      const sleep = vi.fn(async () => undefined);
      await expect(clearStaleSingletonLocks(dir, { hostname: "pod-a", isAlive: () => false, sleep })).resolves.toBe("cleared");
      expect(sleep).not.toHaveBeenCalled();
      allGone();
    });

    it("clears a lock whose live pid is not a chromium on this profile (a restart reused the pid)", async () => {
      // This test process is alive and is not a chromium: the real /proc or ps probe says so.
      lock(`pod-a-${process.pid}`);
      siblings();
      await expect(clearStaleSingletonLocks(dir, { hostname: "pod-a" })).resolves.toBe("cleared");
      allGone();
    });

    it("clears a lock whose pid is a chromium on another profile", async () => {
      lock("pod-a-4242");
      await expect(
        clearStaleSingletonLocks(dir, { hostname: "pod-a", isAlive: () => true, ownsPid: () => false, procInfo: chromiumOn("/elsewhere", 77) })
      ).resolves.toBe("cleared");
      allGone();
    });

    it("keeps the lock when the process cannot be inspected", async () => {
      lock("pod-a-4242");
      await expect(
        clearStaleSingletonLocks(dir, { hostname: "pod-a", isAlive: () => true, ownsPid: () => false, procInfo: () => null })
      ).resolves.toBe("kept-live-local");
      expect(present("SingletonLock")).toBe(true);
    });

    it("asks another worker on this host to release its chromium, and spawns once it has", async () => {
      // CLUSTER_ENABLED: workers share the hostname. The chromium's parent
      // (another worker) is alive, so it is a live owner, not an orphan.
      lock("pod-a-4242");
      const seams = releaseSeams();
      let polls = 0;
      const sleep = vi.fn(async () => { if (++polls === 3) rmSync(join(dir, "SingletonLock"), { force: true }); });
      await expect(
        clearStaleSingletonLocks(dir, {
          hostname: "pod-a", isAlive: () => true, ownsPid: () => false, procInfo: chromiumOn(dir, 9001),
          waitMs: 10_000, pollMs: 1, sleep, ...seams,
        })
      ).resolves.toBe("released");
      expect(seams.requestRelease).toHaveBeenCalledOnce();
      expect(seams.withdrawRelease).toHaveBeenCalledOnce();
    });

    it("stops an orphaned chromium on this profile (its server is gone) and clears the lock", async () => {
      lock("pod-a-4242");
      siblings();
      const stopOrphan = vi.fn(async () => undefined);
      const seams = releaseSeams();
      await expect(
        clearStaleSingletonLocks(dir, {
          hostname: "pod-a", isAlive: (pid) => pid === 4242, ownsPid: () => false, procInfo: chromiumOn(dir, 9001),
          stopOrphan, ...seams,
        })
      ).resolves.toBe("cleared");
      expect(stopOrphan).toHaveBeenCalledWith(4242);
      expect(seams.requestRelease).not.toHaveBeenCalled();
      allGone();
    });

    it("treats a chromium reparented to pid 1 as an orphan", async () => {
      lock("pod-a-4242");
      const stopOrphan = vi.fn(async () => undefined);
      await expect(
        clearStaleSingletonLocks(dir, { hostname: "pod-a", isAlive: () => true, ownsPid: () => false, procInfo: chromiumOn(dir, 1), stopOrphan })
      ).resolves.toBe("cleared");
      expect(stopOrphan).toHaveBeenCalledWith(4242);
    });
  });

  describe("a lock from another host", () => {
    it("clears it at once when that host's lease is stale or missing, without asking or waiting", async () => {
      lock("dead-pod-k8f84-424");
      siblings();
      const sleep = vi.fn(async () => undefined);
      const seams = releaseSeams();
      const leaseState = vi.fn(async () => "dead" as const);
      await expect(
        clearStaleSingletonLocks(dir, { hostname: "pod-a", waitMs: 10_000, sleep, leaseState, ...seams })
      ).resolves.toBe("cleared");
      expect(leaseState).toHaveBeenCalledWith("dead-pod-k8f84");
      expect(sleep).not.toHaveBeenCalled();
      expect(seams.requestRelease).not.toHaveBeenCalled();
      allGone();
    });

    it("asks a live owner to release it, waits, and deletes nothing once it is released", async () => {
      lock("old-pod-7c9-31");
      const seams = releaseSeams();
      let polls = 0;
      const sleep = vi.fn(async () => {
        polls++;
        // The owner closes its chromium cleanly on the second poll.
        if (polls === 2) rmSync(join(dir, "SingletonLock"), { force: true });
      });
      // A file chromium leaves for itself; the released path must not touch it.
      writeFileSync(join(dir, "SingletonCookie"), "x");
      await expect(
        clearStaleSingletonLocks(dir, { hostname: "pod-a", waitMs: 10_000, pollMs: 1, sleep, leaseState: async () => "live", ...seams })
      ).resolves.toBe("released");
      expect(polls).toBe(2);
      expect(seams.requestRelease).toHaveBeenCalledOnce();
      expect(seams.withdrawRelease).toHaveBeenCalledOnce();
      expect(present("SingletonCookie")).toBe(true);
    });

    it("never deletes a live owner's lock: fails retryable at the deadline and keeps it", async () => {
      lock("busy-pod-7c9-31");
      siblings();
      const seams = releaseSeams();
      const sleep = vi.fn(() => new Promise<void>((r) => setTimeout(r, 5)));
      const t0 = Date.now();
      const err = await clearStaleSingletonLocks(dir, {
        hostname: "pod-a", waitMs: 60, pollMs: 10, sleep, leaseState: async () => "live", ...seams,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BrowserBusyElsewhereError);
      expect(isBrowserBusyElsewhere(err)).toBe(true);
      expect((err as Error).message).toMatch(/^BROWSER_BUSY_ELSEWHERE: .*busy-pod-7c9.*try again in a few seconds$/);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
      expect(seams.requestRelease).toHaveBeenCalledOnce();
      // The request is taken back; the lock and its siblings stay.
      expect(seams.withdrawRelease).toHaveBeenCalledOnce();
      expect(present("SingletonLock")).toBe(true);
      expect(present("SingletonSocket")).toBe(true);
    });

    it("treats a lease it cannot read as live", async () => {
      lock("nfs-pod-1-31");
      const seams = releaseSeams();
      await expect(
        clearStaleSingletonLocks(dir, {
          hostname: "pod-a", waitMs: 20, pollMs: 5, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          leaseState: async () => "unknown", ...seams,
        })
      ).rejects.toThrow(/BROWSER_BUSY_ELSEWHERE/);
      expect(present("SingletonLock")).toBe(true);
    });

    it("re-evaluates the owner on every poll: a lock taken over by a dead host is cleared", async () => {
      lock("live-pod-1-31");
      const seams = releaseSeams();
      const leaseState = vi.fn(async (h: string) => (h === "live-pod-1" ? "live" as const : "dead" as const));
      let polls = 0;
      const sleep = vi.fn(async () => { if (++polls === 2) relock("gone-pod-2-77"); });
      await expect(
        clearStaleSingletonLocks(dir, { hostname: "pod-a", waitMs: 10_000, pollMs: 1, sleep, leaseState, ...seams })
      ).resolves.toBe("cleared");
      expect(leaseState).toHaveBeenCalledWith("gone-pod-2");
      expect(present("SingletonLock")).toBe(false);
    });

    it("stops waiting when the process starts shutting down", async () => {
      lock("live-pod-1-31");
      const seams = releaseSeams();
      let draining = false;
      const sleep = vi.fn(async () => { draining = true; });
      await expect(
        clearStaleSingletonLocks(dir, {
          hostname: "pod-a", waitMs: 10_000, pollMs: 1, sleep, leaseState: async () => "live", ...seams,
          aborted: () => (draining ? new Error("BROWSER_SHUTTING_DOWN: test") : null),
        })
      ).rejects.toThrow(/BROWSER_SHUTTING_DOWN/);
      expect(sleep).toHaveBeenCalledOnce();
      expect(seams.withdrawRelease).toHaveBeenCalledOnce();
      expect(present("SingletonLock")).toBe(true);
    });
  });

  describe("a lock that cannot be read as <host>-<pid>", () => {
    it("clears a regular file (readlink EINVAL) without waiting", async () => {
      writeFileSync(join(dir, "SingletonLock"), "not a symlink");
      const sleep = vi.fn(async () => undefined);
      await expect(clearStaleSingletonLocks(dir, { hostname: "pod-a", sleep })).resolves.toBe("cleared");
      expect(sleep).not.toHaveBeenCalled();
      expect(present("SingletonLock")).toBe(false);
    });

    it("clears a symlink that names no pid", async () => {
      lock("no-pid-here");
      await expect(clearStaleSingletonLocks(dir, { hostname: "pod-a" })).resolves.toBe("cleared");
      expect(present("SingletonLock")).toBe(false);
    });

    it.skipIf(process.getuid?.() === 0)("treats any other read error as held: polls, then fails retryable and deletes nothing", async () => {
      lock("pod-b-31");
      // A directory without search permission: readlink fails with EACCES,
      // the way an NFS mount can fail with ESTALE or EIO.
      chmodSync(dir, 0o600);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const seams = releaseSeams();
      const sleep = vi.fn(() => new Promise<void>((r) => setTimeout(r, 5)));
      await expect(
        clearStaleSingletonLocks(dir, { hostname: "pod-a", waitMs: 30, pollMs: 5, sleep, leaseState: async () => "dead", ...seams })
      ).rejects.toThrow(/BROWSER_BUSY_ELSEWHERE: the profile lock could not be read/);
      expect(sleep.mock.calls.length).toBeGreaterThan(1);
      // No owner known, so nobody to ask.
      expect(seams.requestRelease).not.toHaveBeenCalled();
      // Nothing heals this by itself: logged once at error level with the path,
      // not again on the next failed wait.
      await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1));
      await expect(
        clearStaleSingletonLocks(dir, { hostname: "pod-a", waitMs: 10, pollMs: 5, sleep, leaseState: async () => "dead", ...seams })
      ).rejects.toThrow(/BROWSER_BUSY_ELSEWHERE/);
      await new Promise((r) => setTimeout(r, 20));
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(String(errorSpy.mock.calls[0][0])).toContain(join(dir, "SingletonLock"));
      expect(String(errorSpy.mock.calls[0][0])).toContain("EACCES");
      errorSpy.mockRestore();
      chmodSync(dir, 0o700);
      expect(present("SingletonLock")).toBe(true);
    });
  });
});

describe("single-container restart (docker compose)", () => {
  // The real lease files under the configured profiles base, as the server
  // writes them. A recreated container gets a new hostname.
  let dir: string;
  beforeEach(() => {
    dir = join(profilesBaseDir(), `compose-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    symlinkSync("old-container-1234", join(dir, "SingletonLock"));
  });
  afterEach(async () => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(profilesBaseDir(), ".hosts", "old-container"), { force: true });
  });

  it("clears a lock left by a container that stopped gracefully (lease removed) at once", async () => {
    const lease = startHostLease({ baseDir: profilesBaseDir(), name: "old-container", intervalMs: 1000 });
    await new Promise((r) => setTimeout(r, 20));
    await lease.stop();
    const sleep = vi.fn(async () => undefined);
    const t0 = Date.now();
    await expect(clearStaleSingletonLocks(dir, { hostname: "new-container", sleep })).resolves.toBe("cleared");
    expect(Date.now() - t0).toBeLessThan(200);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("clears a lock left by a SIGKILLed container once its lease has lapsed, without waiting", async () => {
    // SIGKILL: the lease file stays behind, untouched from then on.
    await touchLease(profilesBaseDir(), "old-container");
    const stale = (Date.now() - 60_000) / 1000;
    utimesSync(join(profilesBaseDir(), ".hosts", "old-container"), stale, stale);
    const sleep = vi.fn(async () => undefined);
    await expect(clearStaleSingletonLocks(dir, { hostname: "new-container", sleep })).resolves.toBe("cleared");
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("clearOwnDeadLock (answering a release request for a dead local chromium)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "prof-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("clears this host's lock when its pid is gone", async () => {
    symlinkSync("pod-a-4242", join(dir, "SingletonLock"));
    await expect(clearOwnDeadLock(dir, "pod-a", () => false)).resolves.toBe(true);
    expect(existsSync(join(dir, "SingletonLock"))).toBe(false);
  });

  it("leaves another host's lock and a live chromium's lock alone", async () => {
    symlinkSync("pod-b-4242", join(dir, "SingletonLock"));
    await expect(clearOwnDeadLock(dir, "pod-a", () => false)).resolves.toBe(false);
    rmSync(join(dir, "SingletonLock"));
    symlinkSync("pod-a-4242", join(dir, "SingletonLock"));
    const info = () => ({ cmdline: `chromium\0--user-data-dir=${dir}\0`, ppid: 99 });
    await expect(clearOwnDeadLock(dir, "pod-a", () => true, info)).resolves.toBe(false);
    expect(lstatSync(join(dir, "SingletonLock")).isSymbolicLink()).toBe(true);
  });
});

describe("readProcInfo", () => {
  it("reads this process's command line and parent", () => {
    const info = readProcInfo(process.pid);
    expect(info).not.toBeNull();
    expect(info!.ppid).toBe(process.ppid);
    expect(info!.cmdline).toMatch(/node|vitest/);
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
