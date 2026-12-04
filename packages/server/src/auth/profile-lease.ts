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

/**
 * Whether `host` has a fresh lease. "dead" only on positive evidence: the
 * leases directory or every lease of that host is missing or older than
 * ttlMs. A stat that fails for any other reason (ESTALE, EIO, EACCES) is
 * "unknown", which callers treat as alive: deleting a live lock is the one
 * outcome that must not happen.
 */
export async function leaseState(baseDir: string, host: string, ttlMs: number, now = Date.now()): Promise<LeaseState> {
  const dir = join(baseDir, HOSTS_DIR);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "dead" : "unknown";
  }
  const mine = names.filter((n) => n === host || n.startsWith(`${host}@`));
  let unknown = false;
  for (const n of mine) {
    try {
      const { mtimeMs } = await stat(join(dir, n));
      // A future mtime (clock skew between nodes) counts as fresh.
      if (now - mtimeMs <= ttlMs) return "live";
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") unknown = true;
    }
  }
  return unknown ? "unknown" : "dead";
}

export interface HostLease {
  stop(): Promise<void>;
}

/**
 * Keep this process's lease fresh until stop(), which removes it so another
 * host can take over this host's leftover locks at once. Write errors are
 * logged, not thrown: a lease that lapses only makes other hosts treat our
 * locks as stale, which the release watcher and chromium's own lock then
 * have to live with, and stopping the server for it would be worse.
 */
export function startHostLease(opts: { baseDir: string; name: string; intervalMs: number; log?: (m: string) => void }): HostLease {
  const log = opts.log ?? ((m: string) => console.warn(m));
  let failing = false;
  const touch = () =>
    touchLease(opts.baseDir, opts.name).then(
      () => { failing = false; },
      (e: unknown) => {
        if (!failing) log(`[profile-lease] could not refresh the host lease: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
        failing = true;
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
    },
  };
}

export interface ReleaseRequest {
  dirName: string;
  host: string;
  at: number;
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
    try {
      const raw = JSON.parse(await readFile(join(dir, dirName), "utf8")) as { host?: unknown; at?: unknown };
      out.push({
        dirName,
        host: typeof raw.host === "string" ? raw.host : "",
        at: typeof raw.at === "number" ? raw.at : 0,
      });
    } catch {
      // Half-written or unreadable: the requester rewrites or withdraws it.
      try {
        out.push({ dirName, host: "", at: (await stat(join(dir, dirName))).mtimeMs });
      } catch { /* gone */ }
    }
  }
  return out;
}
