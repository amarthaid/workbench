import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, utimesSync, mkdirSync, writeFileSync, statSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  HOSTS_DIR,
  RELEASE_DIR,
  leaseName,
  leaseState,
  touchLease,
  startHostLease,
  requestRelease,
  withdrawRelease,
  listReleaseRequests,
  volumeNow,
  clockProbeName,
  reapStaleLeases,
} from "../src/auth/profile-lease";

let base: string;
beforeEach(() => { base = mkdtempSync(join(tmpdir(), "lease-")); });
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

const age = (name: string, ms: number) => {
  const t = (Date.now() - ms) / 1000;
  utimesSync(join(base, HOSTS_DIR, name), t, t);
};

describe("leaseState", () => {
  it("is dead when there is no leases directory or no lease for the host", async () => {
    await expect(leaseState(base, "pod-b", 20_000)).resolves.toBe("dead");
    await touchLease(base, "pod-a");
    await expect(leaseState(base, "pod-b", 20_000)).resolves.toBe("dead");
  });

  it("is live while the lease was touched inside the TTL, dead after", async () => {
    await touchLease(base, "pod-b");
    await expect(leaseState(base, "pod-b", 20_000)).resolves.toBe("live");
    age("pod-b", 25_000);
    await expect(leaseState(base, "pod-b", 20_000)).resolves.toBe("dead");
  });

  it("counts a future mtime (clock skew) as live", async () => {
    await touchLease(base, "pod-b");
    age("pod-b", -60_000);
    await expect(leaseState(base, "pod-b", 20_000)).resolves.toBe("live");
  });

  it("is live while any worker of a host holds a fresh lease", async () => {
    await touchLease(base, leaseName("pod-b", 11));
    await touchLease(base, leaseName("pod-b", 12));
    age("pod-b@11", 60_000);
    await expect(leaseState(base, "pod-b", 20_000)).resolves.toBe("live");
    age("pod-b@12", 60_000);
    await expect(leaseState(base, "pod-b", 20_000)).resolves.toBe("dead");
  });

  it("does not take one host's lease for a host whose name it prefixes", async () => {
    await touchLease(base, "pod-b-2");
    await expect(leaseState(base, "pod-b", 20_000)).resolves.toBe("dead");
  });
});

describe("leaseState on the volume's clock", () => {
  // Every mtime here is what the file server stamped. volumeNow() reads the
  // same clock back from a probe file, so node skew never enters the answer.
  const setMtime = (name: string, ms: number) => utimesSync(join(base, HOSTS_DIR, name), ms / 1000, ms / 1000);

  it("reads the probe's mtime back as now", async () => {
    const first = await volumeNow(base, "pod-a");
    expect(Math.abs(first - Date.now())).toBeLessThan(5_000);
    expect(existsSync(join(base, HOSTS_DIR, clockProbeName("pod-a")))).toBe(true);
  });

  it("server clock an hour behind this node: a fresh lease is live, though Date.now() would call it dead", async () => {
    const server = Date.now() - 3_600_000;
    await touchLease(base, "pod-b");
    setMtime("pod-b", server - 5_000);
    await volumeNow(base, "pod-a");
    setMtime(clockProbeName("pod-a"), server); // what the server stamps on our probe write
    const { mtimeMs: now } = statSync(join(base, HOSTS_DIR, clockProbeName("pod-a")));
    await expect(leaseState(base, "pod-b", 20_000, now)).resolves.toBe("live");
    await expect(leaseState(base, "pod-b", 20_000, Date.now())).resolves.toBe("dead");
  });

  it("server clock an hour ahead of this node: a lapsed lease is dead, though Date.now() would call it live", async () => {
    const server = Date.now() + 3_600_000;
    await touchLease(base, "pod-b");
    setMtime("pod-b", server - 25_000);
    await expect(leaseState(base, "pod-b", 20_000, server)).resolves.toBe("dead");
    await expect(leaseState(base, "pod-b", 20_000, Date.now())).resolves.toBe("live");
  });

  it("finds worker leases by listing only when the plain lease is not fresh", async () => {
    await touchLease(base, "pod-b");
    await touchLease(base, leaseName("pod-b", 7));
    const now = Date.now();
    setMtime("pod-b", now - 60_000);
    await expect(leaseState(base, "pod-b", 20_000, now)).resolves.toBe("live");
    setMtime("pod-b@7", now - 60_000);
    await expect(leaseState(base, "pod-b", 20_000, now)).resolves.toBe("dead");
  });

  it("never reads a clock probe as a lease", async () => {
    await volumeNow(base, "pod-b");
    await expect(leaseState(base, "pod-b", 20_000)).resolves.toBe("dead");
  });
});

describe("reapStaleLeases", () => {
  it("removes leases and probes older than the cutoff, keeps fresh ones and our own, and is bounded", async () => {
    const now = Date.now();
    for (const n of ["old-1", "old-2", "old-3", "fresh", "mine", clockProbeName("old-1")]) await touchLease(base, n);
    for (const n of ["old-1", "old-2", "old-3", "mine", clockProbeName("old-1")]) age(n, 300_000);
    await expect(reapStaleLeases(base, { maxAgeMs: 200_000, now, keep: ["mine"], limit: 2 })).resolves.toBe(2);
    await expect(reapStaleLeases(base, { maxAgeMs: 200_000, now, keep: ["mine"] })).resolves.toBe(2);
    const left = readdirSync(join(base, HOSTS_DIR)).sort();
    expect(left).toEqual(["fresh", "mine"]);
  });

  it("does nothing without a leases directory", async () => {
    await expect(reapStaleLeases(base, { maxAgeMs: 1, now: Date.now() })).resolves.toBe(0);
  });
});

describe("startHostLease", () => {
  it("logs a refresh failure streak once at error level, reports it, and recovers", async () => {
    const blocked = join(base, "not-a-dir");
    writeFileSync(blocked, "x"); // mkdir under a regular file fails (ENOTDIR)
    const warn: string[] = [];
    const errors: string[] = [];
    const streak: number[] = [];
    const lease = startHostLease({
      baseDir: blocked,
      name: "pod-a",
      intervalMs: 5,
      log: (m) => warn.push(m),
      error: (m) => errors.push(m),
      onFailures: (n) => streak.push(n),
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(Math.max(...streak)).toBeGreaterThanOrEqual(5);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("3 times in a row");
    expect(warn.filter((m) => m.includes("could not refresh"))).toHaveLength(1);
    rmSync(blocked);
    mkdirSync(blocked);
    await new Promise((r) => setTimeout(r, 40));
    expect(streak[streak.length - 1]).toBe(0);
    expect(warn.some((m) => m.includes("refreshed again"))).toBe(true);
    await lease.stop();
  });


  it("writes the lease at once, keeps it fresh, and removes it on stop", async () => {
    const lease = startHostLease({ baseDir: base, name: "pod-a", intervalMs: 20 });
    const file = join(base, HOSTS_DIR, "pod-a");
    await new Promise((r) => setTimeout(r, 10));
    expect(existsSync(file)).toBe(true);
    age("pod-a", 60_000);
    await new Promise((r) => setTimeout(r, 60));
    await expect(leaseState(base, "pod-a", 20_000)).resolves.toBe("live");
    await lease.stop();
    expect(existsSync(file)).toBe(false);
    await expect(leaseState(base, "pod-a", 20_000)).resolves.toBe("dead");
  });
});

describe("release requests", () => {
  it("round-trips a request and withdraws it", async () => {
    await requestRelease(base, "user_1", "pod-c");
    const [req] = await listReleaseRequests(base);
    expect(req.dirName).toBe("user_1");
    expect(req.host).toBe("pod-c");
    expect(Date.now() - req.at).toBeLessThan(5_000);
    expect(Math.abs(req.mtimeMs - Date.now())).toBeLessThan(5_000);
    await withdrawRelease(base, "user_1");
    await expect(listReleaseRequests(base)).resolves.toEqual([]);
  });

  it("lists nothing when the directory does not exist, and survives a garbled marker", async () => {
    await expect(listReleaseRequests(base)).resolves.toEqual([]);
    mkdirSync(join(base, RELEASE_DIR), { recursive: true });
    writeFileSync(join(base, RELEASE_DIR, "user_2"), "{not json");
    const [req] = await listReleaseRequests(base);
    expect(req.dirName).toBe("user_2");
    expect(req.host).toBe("");
  });
});
