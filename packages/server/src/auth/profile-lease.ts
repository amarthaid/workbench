// Host liveness leases and release requests on the shared profiles volume.
//
// Chromium's SingletonLock names a "<hostname>-<pid>" but says nothing about
// whether that host is still alive. On a shared volume (several pods, one
// profiles directory) a spawn that finds another host's lock has to tell a
// live owner (never delete its lock: two browsers on one profile corrupt it)
// from a dead one (clear the lock at once, or the profile is blocked). A
// timer cannot tell them apart: the hash ring moves on HPA scale events as
// well as deploys, so a user's requests can land on pod C while their
// chromium still runs on pod B, which is not going anywhere.
//
// So every server process keeps a lease file fresh:
//   <profilesBaseDir>/.hosts/<hostname>         (single process)
//   <profilesBaseDir>/.hosts/<hostname>@<pid>   (one per CLUSTER_ENABLED worker)
// touched every few seconds and removed on graceful shutdown. A host is alive
// while any of its lease files has an mtime inside the TTL.
//
// A live owner is asked to let go instead: the requester drops
//   <profilesBaseDir>/.release/<profileDirName>
// and each process watches that directory for profiles it owns, closes that
// chromium gracefully (which removes the lock) and deletes the marker.
//
// Leaf module: node builtins only, so tests and the reaper can use it without
// Playwright. See docs/findings/2026-12-04-graceful-shutdown-rolling-deploy.md.
import { mkdir, readdir, rm, stat, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";

export const HOSTS_DIR = ".hosts";
export const RELEASE_DIR = ".release";

export type LeaseState = "live" | "dead" | "unknown";

/** The lease file name for this process: `<host>`, or `<host>@<pid>` when several processes share a hostname. */
export function leaseName(host: string, pid?: number): string {
  return pid === undefined ? host : `${host}@${pid}`;
}

export async function touchLease(baseDir: string, name: string): Promise<void> {
  const dir = join(baseDir, HOSTS_DIR);
  await mkdir(dir, { recursive: true });
  // Rewriting the content (rather than utimes) lets an NFS server stamp the
  // mtime itself.
  await writeFile(join(dir, name), `${Date.now()}\n`);
}

/** The clock probe of one process: a dot file, so it is never read as a lease. */
export function clockProbeName(self: string): string {
  return `.now-${self}`;
}

/**
 * The current time on the volume's server clock, in ms. Lease and marker
 * mtimes are stamped by the file server (NFS) rather than by the node that
 * wrote them, so comparing them with this node's Date.now() would mix two
 * clocks and let node skew decide liveness. Instead this rewrites a probe
 * file of our own next to the leases and reads its mtime back: both sides of
 * every age comparison are then the server's clock. The write is a close-
 * to-open round trip, so the attribute read after it is fresh even on NFS.
 * Falls back to Date.now() when the probe cannot be written or read (the old
 * behaviour, logged by the caller's lease refresh failing the same way).
 */
export async function volumeNow(baseDir: string, self: string): Promise<number> {
  const dir = join(baseDir, HOSTS_DIR);
  const file = join(dir, clockProbeName(self));
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(file, `${Date.now()}\n`);
    return (await stat(file)).mtimeMs;
  } catch {
    return Date.now();
  }
}

/**
 * Whether `host` has a fresh lease. "dead" only on positive evidence: the
 * leases directory or every lease of that host is missing or older than
 * ttlMs. A stat that fails for any other reason (ESTALE, EIO, EACCES) is
 * "unknown", which callers treat as alive: deleting a live lock is the one
 * outcome that must not happen.
 *
 * `now` is the reference time and should come from volumeNow() (the file
 * server's clock, the same clock that stamped the lease). It defaults to
 * Date.now() only for callers with nothing better.
 *
 * `.hosts/<host>` is stat'ed directly first, the common case (one process per
 * host); the directory is listed only when that lease is not fresh, to find
 * `<host>@<pid>` worker leases.
 */
export async function leaseState(baseDir: string, host: string, ttlMs: number, now = Date.now()): Promise<LeaseState> {
  const dir = join(baseDir, HOSTS_DIR);
  let unknown = false;
  const fresh = async (n: string): Promise<boolean> => {
    try {
      const { mtimeMs } = await stat(join(dir, n));
      // An mtime slightly ahead of `now` (attribute cache) counts as fresh.
      return now - mtimeMs <= ttlMs;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") unknown = true;
      return false;
    }
  };
  if (await fresh(host)) return "live";
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "dead" : "unknown";
  }
  for (const n of names) {
    if (n.startsWith(`${host}@`) && (await fresh(n))) return "live";
  }
  return unknown ? "unknown" : "dead";
}

/**
 * Remove lease files (and clock probes) whose mtime is older than maxAgeMs on
 * the volume's clock: hosts that died without a graceful stop and never came
 * back (every pod of a Deployment gets a new name). Bounded per call so one
 * pass stays cheap on a volume that collected many. `keep` is never removed.
 */
export async function reapStaleLeases(
  baseDir: string,
  opts: { maxAgeMs: number; now: number; keep?: string[]; limit?: number }
): Promise<number> {
  const dir = join(baseDir, HOSTS_DIR);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  const keep = new Set(opts.keep ?? []);
  const limit = opts.limit ?? 50;
  let removed = 0;
  for (const n of names) {
    if (removed >= limit) break;
    if (keep.has(n)) continue;
    try {
      const { mtimeMs } = await stat(join(dir, n));
      if (opts.now - mtimeMs <= opts.maxAgeMs) continue;
      await rm(join(dir, n), { force: true });
      removed++;
    } catch { /* gone, or unreadable: leave it */ }
  }
  return removed;
}

export interface HostLease {
  stop(): Promise<void>;
}

/** Consecutive refresh failures before the lease counts as failing loudly. */
export const LEASE_FAILURE_STREAK = 3;

/**
 * Keep this process's lease fresh until stop(), which removes it (and our
 * clock probe) so another host can take over this host's leftover locks at
 * once. Write errors are logged, not thrown: a lease that lapses only makes
 * other hosts treat our locks as stale, which the release watcher and
 * chromium's own lock then have to live with, and stopping the server for it
 * would be worse. A first failure is a warning; LEASE_FAILURE_STREAK in a row
 * is an error, logged once per streak, because other hosts will soon read
 * this one as dead. onFailures reports the current streak (0 after a success)
 * for a metric.
 */
export function startHostLease(opts: {
  baseDir: string;
  name: string;
  intervalMs: number;
  log?: (m: string) => void;
  error?: (m: string) => void;
  onFailures?: (consecutive: number) => void;
}): HostLease {
  const log = opts.log ?? ((m: string) => console.warn(m));
  const error = opts.error ?? ((m: string) => console.error(m));
  let failures = 0;
  const touch = () =>
    touchLease(opts.baseDir, opts.name).then(
      () => {
        if (failures >= LEASE_FAILURE_STREAK) log(`[profile-lease] host lease refreshed again after ${failures} failures`);
        failures = 0;
        opts.onFailures?.(0);
      },
      (e: unknown) => {
        failures++;
        const code = (e as NodeJS.ErrnoException).code ?? String(e);
        if (failures === 1) log(`[profile-lease] could not refresh the host lease: ${code}`);
        if (failures === LEASE_FAILURE_STREAK) {
          error(
            `[profile-lease] the host lease ${join(opts.baseDir, HOSTS_DIR, opts.name)} failed to refresh ${failures} times in a row (${code}); ` +
              `other servers will treat this one's browser profile locks as stale once it is older than the lease TTL`
          );
        }
        opts.onFailures?.(failures);
      }
    );
  void touch();
  const timer = setInterval(() => void touch(), opts.intervalMs);
  timer.unref?.();
  let stopped = false;
  return {
    async stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      await rm(join(opts.baseDir, HOSTS_DIR, opts.name), { force: true }).catch(() => undefined);
      await rm(join(opts.baseDir, HOSTS_DIR, clockProbeName(opts.name)), { force: true }).catch(() => undefined);
    },
  };
}

export interface ReleaseRequest {
  dirName: string;
  host: string;
  /** Written by the requester from its own clock: informational only. */
  at: number;
  /** The marker's mtime, stamped on the volume's clock: compare it with volumeNow(). */
  mtimeMs: number;
}

export async function requestRelease(baseDir: string, dirName: string, requester: string): Promise<void> {
  const dir = join(baseDir, RELEASE_DIR);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, dirName), JSON.stringify({ host: requester, at: Date.now() }));
}

export async function withdrawRelease(baseDir: string, dirName: string): Promise<void> {
  await rm(join(baseDir, RELEASE_DIR, dirName), { force: true }).catch(() => undefined);
}

export async function listReleaseRequests(baseDir: string): Promise<ReleaseRequest[]> {
  const dir = join(baseDir, RELEASE_DIR);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: ReleaseRequest[] = [];
  for (const dirName of names) {
    const file = join(dir, dirName);
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(file)).mtimeMs;
    } catch {
      continue; // gone
    }
    try {
      const raw = JSON.parse(await readFile(file, "utf8")) as { host?: unknown; at?: unknown };
      out.push({
        dirName,
        host: typeof raw.host === "string" ? raw.host : "",
        at: typeof raw.at === "number" ? raw.at : 0,
        mtimeMs,
      });
    } catch {
      // Half-written or unreadable: the requester rewrites or withdraws it.
      out.push({ dirName, host: "", at: 0, mtimeMs });
    }
  }
  return out;
}
