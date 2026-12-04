import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, utimesSync, mkdirSync, writeFileSync } from "node:fs";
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

describe("startHostLease", () => {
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
