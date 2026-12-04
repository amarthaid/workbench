/**
 * Profile locks against a REAL chromium: what the lease and release-request
 * logic relies on, checked against the browser rather than a fake.
 *
 *  - a chromium stopped gracefully (SIGTERM, or CDP Browser.close) removes its
 *    own SingletonLock; a SIGKILLed one leaves it;
 *  - a lock held by a live owner on "another host" (this test's own hostname,
 *    seen from a requester that claims to be pod-c) is never deleted: the
 *    requester drops a release marker, the owner's watcher closes its
 *    chromium, and the requester then spawns on the profile.
 *
 * Runs only when `TEST_CHROMIUM=1` and playwright's chromium is installed;
 * skipped loudly otherwise.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { lstatSync, readlinkSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  spawnProfileChromium,
  stopChromiumGracefully,
  clearStaleSingletonLocks,
  profilesBaseDir,
  profileDirName,
  userProfileDir,
  cdpCall,
} from "../src/auth/profile-chromium";
import { ensureSession, closeBrowserSession, getWarmSession, handleReleaseRequests } from "../src/auth/browser-session";
import { startHostLease, listReleaseRequests, type HostLease } from "../src/auth/profile-lease";

const ENABLED = process.env.TEST_CHROMIUM === "1";
if (!ENABLED) {
  console.warn(
    "[profile-lock.chromium] TEST_CHROMIUM not set: real-browser lock test SKIPPED. " +
      "Run TEST_CHROMIUM=1 NODE_ENV=test npx vitest run tests/profile-lock.chromium.test.ts to cover it."
  );
}

const lockPath = (userId: string) => join(userProfileDir(userId), "SingletonLock");
const hasLock = (userId: string) => {
  try { lstatSync(lockPath(userId)); return true; } catch { return false; }
};

describe.skipIf(!ENABLED)("profile locks with a real chromium", () => {
  const users = ["lock-sigterm", "lock-cdp", "lock-sigkill", "lock-handover"];
  afterEach(async () => { for (const u of users) await closeBrowserSession(u).catch(() => undefined); });
  afterAll(() => { for (const u of users) rmSync(userProfileDir(u), { recursive: true, force: true }); });

  it("SIGTERM: chromium removes its own lock", async () => {
    const c = await spawnProfileChromium("lock-sigterm");
    expect(readlinkSync(lockPath("lock-sigterm"))).toBe(`${hostname()}-${c.proc.pid}`);
    await expect(stopChromiumGracefully(c.proc, { graceMs: 10_000 })).resolves.toBe("exited");
    expect(hasLock("lock-sigterm")).toBe(false);
  }, 60_000);

  it("CDP Browser.close: chromium removes its own lock", async () => {
    const c = await spawnProfileChromium("lock-cdp");
    expect(hasLock("lock-cdp")).toBe(true);
    await expect(
      stopChromiumGracefully(c.proc, { graceMs: 10_000, browserClose: () => cdpCall(c.cdpBrowserWsUrl, "Browser.close") })
    ).resolves.toBe("exited");
    expect(c.proc.signalCode).toBeNull(); // it exited by itself, nobody signalled it
    expect(hasLock("lock-cdp")).toBe(false);
  }, 60_000);

  it("SIGKILL leaves the lock behind (why every stop is graceful)", async () => {
    const c = await spawnProfileChromium("lock-sigkill");
    const exited = new Promise((r) => c.proc.once("exit", r));
    c.proc.kill("SIGKILL");
    await exited;
    expect(hasLock("lock-sigkill")).toBe(true);
    // Same host, pid gone: the next spawn here clears it at once.
    await expect(clearStaleSingletonLocks(userProfileDir("lock-sigkill"))).resolves.toBe("cleared");
  }, 60_000);

  describe("a live owner on another host", () => {
    let lease: HostLease;
    beforeAll(() => {
      // The owner's lease, under this machine's real hostname: the name
      // chromium writes into the lock it holds.
      lease = startHostLease({ baseDir: profilesBaseDir(), name: hostname(), intervalMs: 1000 });
    });
    afterAll(async () => { await lease.stop(); });

    it("closes on a release request and the requester then spawns on the profile", async () => {
      const user = "lock-handover";
      // Owner: a warm session, as the browser tools would start it.
      await ensureSession(user);
      expect(hasLock(user)).toBe(true);

      // Owner's watcher, as startReleaseWatcher runs it.
      let watching = true;
      const watcher = (async () => {
        while (watching) {
          await handleReleaseRequests({ log: () => undefined });
          await new Promise((r) => setTimeout(r, 200));
        }
      })();

      // Requester on "pod-c": the lock names a host with a live lease, so it
      // must ask and wait, never delete.
      const t0 = Date.now();
      try {
        await expect(clearStaleSingletonLocks(userProfileDir(user), { hostname: "pod-c", waitMs: 10_000 })).resolves.toBe(
          "released"
        );
      } finally {
        watching = false;
        await watcher;
      }
      const tookMs = Date.now() - t0;
      expect(tookMs).toBeLessThan(5_000);
      expect(getWarmSession(user)).toBeUndefined();
      expect(hasLock(user)).toBe(false);
      await expect(listReleaseRequests(profilesBaseDir())).resolves.not.toContainEqual(
        expect.objectContaining({ dirName: profileDirName(user) })
      );

      // The requester's spawn now finds a free profile.
      const c = await spawnProfileChromium(user);
      expect(readlinkSync(lockPath(user))).toBe(`${hostname()}-${c.proc.pid}`);
      await stopChromiumGracefully(c.proc, { graceMs: 10_000 });
      expect(hasLock(user)).toBe(false);
    }, 60_000);

    it("without an answer, fails retryable and leaves the live lock alone", async () => {
      const user = "lock-handover";
      await ensureSession(user);
      await expect(
        clearStaleSingletonLocks(userProfileDir(user), { hostname: "pod-c", waitMs: 1_000 })
      ).rejects.toThrow(/BROWSER_BUSY_ELSEWHERE/);
      expect(hasLock(user)).toBe(true);
      expect(getWarmSession(user)).toBeDefined();
    }, 60_000);
  });
});
