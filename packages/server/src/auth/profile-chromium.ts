import { chromium } from "playwright";
import { spawn, execFile, execFileSync, ChildProcess } from "node:child_process";
import { mkdirSync, chmodSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { readlink } from "node:fs/promises";
import { hostname } from "node:os";
import { join, dirname, basename } from "node:path";
import cluster from "node:cluster";
import { createServer } from "node:net";
import WebSocket from "ws";
import { config } from "../config";
import { CDP_ORIGIN } from "./cdp-origin";
import { browserIdentityArgs, type ExecFileFn } from "./browser-identity";
import { leaseName, leaseState, requestRelease, withdrawRelease, volumeNow, type LeaseState } from "./profile-lease";

// Userdata dirs can't be shared by two Chromium processes — one active session
// (capture OR warm browser) per user at a time. Shared by cookie.ts and
// browser-session.ts so the two are mutually exclusive.
export const activeProfiles = new Set<string>();


export function profilesBaseDir(): string {
  return config.BROWSER_PROFILES_DIR || join(dirname(config.DATABASE_URL), "browser-profiles");
}

// A userId is not a safe path segment on its own — sanitize before it ever
// becomes one (see the path-traversal test).
export function profileDirName(userId: string): string {
  return userId.replace(/[^a-zA-Z0-9_-]/g, "_");
}

export function userProfileDir(userId: string): string {
  return join(profilesBaseDir(), profileDirName(userId));
}

// Chromium writes SingletonLock/Socket/Cookie into the profile to stop two
// processes sharing one user-data-dir. The lock is a symlink encoding
// "<hostname>-<pid>". On a persistent/shared volume (e.g. a k8s PVC) a pod that
// dies uncleanly (OOM, SIGKILL) leaves these behind. The next pod sees a lock
// naming a host that no longer exists and refuses to start ("profile appears
// to be in use by another Chromium process ... on another computer"), exiting
// code 21 before DevTools ever comes up.
//
// A lock is not always stale, though: the hash ring that pins a user to a pod
// moves on deploys and on HPA scale events, so a user's request can land here
// while their chromium is alive on another pod that is going nowhere.
// Deleting a live lock starts a second chromium on the same profile. Whether
// the owner is alive is decided by liveness, never by a timer:
//   - no lock: nothing to do, return at once;
//   - another host: its lease on the shared volume (auth/profile-lease.ts) is
//     stale or missing, so it is dead: clear at once. Live: ask it to release
//     the profile (a marker it watches for), poll for the lock to go, and fail
//     with the retryable BROWSER_BUSY_ELSEWHERE if it does not;
//   - this host, pid gone: stale, clear;
//   - this host, pid is a chromium this process tracks for the profile: keep;
//   - this host, live pid that is not a chromium on this profile (a container
//     restart reuses the hostname and the pid numbers): stale, clear;
//   - this host, a chromium on this profile we do not track: another worker's
//     (CLUSTER_ENABLED) or another server on this machine: ask it to release
//     like another host; an orphan whose server is gone: stop it, clear;
//   - a lock that is not a symlink or names no pid: clear;
//   - a lock that cannot be read (ESTALE, EIO, EACCES): keep polling, then
//     fail retryable, never delete.
// See docs/findings/2026-06-09-chromium-singleton-lock-stale.md and
// docs/findings/2026-12-04-graceful-shutdown-rolling-deploy.md.
const SINGLETON_FILES = ["SingletonLock", "SingletonSocket", "SingletonCookie"] as const;

export type LockOutcome = "none" | "kept-live-local" | "cleared" | "released";

/** Retryable: the profile is in use by a live browser elsewhere that did not let go in time. */
export class BrowserBusyElsewhereError extends Error {
  readonly code = "BROWSER_BUSY_ELSEWHERE";
  constructor(detail: string) {
    super(`BROWSER_BUSY_ELSEWHERE: ${detail}; try again in a few seconds`);
  }
}

export function isBrowserBusyElsewhere(e: unknown): boolean {
  return e instanceof Error && e.message.startsWith("BROWSER_BUSY_ELSEWHERE");
}

export interface ProcInfo {
  /** The full command line, arguments separated by NUL (from /proc) or spaces (from ps). */
  cmdline: string;
  ppid: number;
}

export interface ClearLockOpts {
  /** Defaults to os.hostname(). */
  hostname?: string;
  /** Defaults to a signal-0 probe. */
  isAlive?: (pid: number) => boolean;
  /** How long to wait for a live owner to release the lock. Defaults to config.BROWSER_LOCK_WAIT_MS. */
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Another host's lease. Defaults to the lease files on the profiles volume. */
  leaseState?: (host: string) => Promise<LeaseState>;
  /** Ask the owner to close its browser. Defaults to a marker under <profiles>/.release/. */
  requestRelease?: () => Promise<void>;
  /** Take the request back. Defaults to removing that marker. */
  withdrawRelease?: () => Promise<void>;
  /** Whether pid is a chromium this process spawned on this profile and still tracks. */
  ownsPid?: (pid: number) => boolean;
  /** Command line and parent of a local pid, or null when it cannot be read. */
  procInfo?: (pid: number) => ProcInfo | null;
  /** Stop an orphaned local chromium on this profile. */
  stopOrphan?: (pid: number) => Promise<void>;
  /** Checked on every poll: a returned Error ends the wait with it (shutdown). */
  aborted?: () => Error | null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists, it just is not ours to signal.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** /proc on Linux, `ps` elsewhere (macOS dev), null when neither answers. */
export function readProcInfo(pid: number): ProcInfo | null {
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // "<pid> (<comm>) <state> <ppid> ...": comm may hold spaces and parens.
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return { cmdline, ppid };
  } catch { /* no /proc, or the pid is gone */ }
  if (existsSync("/proc/self")) return null;
  try {
    const out = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).trim();
    const m = /^(\d+)\s+(.*)$/s.exec(out);
    return m ? { ppid: Number(m[1]), cmdline: m[2] } : null;
  } catch {
    return null;
  }
}

function cmdlineHasProfile(cmdline: string, userDataDir: string): boolean {
  const arg = `--user-data-dir=${userDataDir}`;
  if (cmdline.includes("\0")) return cmdline.split("\0").includes(arg);
  return ` ${cmdline} `.includes(` ${arg} `);
}

// Chromium processes this process spawned, by user-data-dir, until they exit.
const ownedChromium = new Map<string, number>();

export function ownsChromiumPid(userDataDir: string, pid: number): boolean {
  return ownedChromium.get(userDataDir) === pid;
}

type LockRead = { host: string; pid: number } | "invalid" | "unreadable" | null;

/**
 * The lock's "<hostname>-<pid>" target. null: no lock. "invalid": a regular
 * file (EINVAL) or a target that names no pid. "unreadable": any other error
 * (ESTALE, EIO, EACCES on a network volume), which says nothing about the
 * owner and so must not be treated as stale.
 */
async function readLockOwner(userDataDir: string): Promise<LockRead> {
  let target: string;
  try {
    target = await readlink(join(userDataDir, "SingletonLock"));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "EINVAL") return "invalid";
    return "unreadable";
  }
  const cut = target.lastIndexOf("-");
  const pid = cut > 0 ? Number(target.slice(cut + 1)) : NaN;
  if (!Number.isInteger(pid) || pid <= 0) return "invalid";
  return { host: target.slice(0, cut), pid };
}

function removeSingletonFiles(userDataDir: string): void {
  for (const name of SINGLETON_FILES) rmSync(join(userDataDir, name), { force: true });
}

/**
 * For the release watcher: a lock that names this host and a pid that is
 * gone (a chromium that crashed or was SIGKILLed here). Other hosts see our
 * live lease and will not touch it, so this host clears it. True when cleared.
 */
export async function clearOwnDeadLock(
  userDataDir: string,
  host = hostname(),
  isAlive: (pid: number) => boolean = pidAlive,
  procInfo: (pid: number) => ProcInfo | null = readProcInfo
): Promise<boolean> {
  const owner = await readLockOwner(userDataDir);
  if (owner === null || typeof owner === "string" || owner.host !== host) return false;
  if (isAlive(owner.pid)) {
    // A recycled pid is not an owner either; anything we cannot see is.
    const info = procInfo(owner.pid);
    if (info === null || cmdlineHasProfile(info.cmdline, userDataDir)) return false;
  }
  removeSingletonFiles(userDataDir);
  return true;
}

/** The lease file name for this process (one per worker when workers share a hostname). */
export function thisLeaseName(host = hostname()): string {
  return config.CLUSTER_ENABLED && cluster.isWorker ? leaseName(host, process.pid) : leaseName(host);
}

/** Interval at which this process refreshes its lease. */
export function leaseIntervalMs(): number {
  return Math.max(1000, Math.min(5000, Math.floor(config.BROWSER_HOST_LEASE_TTL_MS / 4)));
}

async function stopLocalOrphan(pid: number, isAlive: (pid: number) => boolean, sleep: (ms: number) => Promise<void>): Promise<void> {
  try { process.kill(pid, "SIGTERM"); } catch { return; }
  for (let i = 0; i < 30 && isAlive(pid); i++) await sleep(100);
  if (isAlive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
}

// Profiles whose lock stayed unreadable through a whole wait, reported once
// until the lock reads again.
const unreadableReported = new Set<string>();

/**
 * A lock that stays unreadable (EACCES, ESTALE, EIO) is never deleted, so
 * every spawn on that profile ends retryable and nothing heals by itself: an
 * operator has to look. Logged once at error level with the path.
 */
function reportUnreadableLock(userDataDir: string): void {
  if (unreadableReported.has(userDataDir)) return;
  unreadableReported.add(userDataDir);
  const path = join(userDataDir, "SingletonLock");
  readlink(path).then(
    () => undefined,
    (e: unknown) => {
      console.error(
        `[chromium-lock] the profile lock ${path} could not be read for the whole wait (${(e as NodeJS.ErrnoException).code ?? String(e)}); ` +
          `it is kept, and every browser start on this profile will answer BROWSER_BUSY_ELSEWHERE until it can be read or is removed by hand`
      );
    }
  );
}

export async function clearStaleSingletonLocks(userDataDir: string, opts: ClearLockOpts = {}): Promise<LockOutcome> {
  const host = opts.hostname ?? hostname();
  const isAlive = opts.isAlive ?? pidAlive;
  const waitMs = opts.waitMs ?? config.BROWSER_LOCK_WAIT_MS;
  const pollMs = opts.pollMs ?? 250;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = profilesBaseDir();
  const dirName = basename(userDataDir);
  // Judged on the volume's clock (a probe file we touch), never this node's:
  // the lease's mtime was stamped by the file server.
  const getLease =
    opts.leaseState ??
    (async (h: string) => leaseState(base, h, config.BROWSER_HOST_LEASE_TTL_MS, await volumeNow(base, thisLeaseName(host))));
  const request = opts.requestRelease ?? (() => requestRelease(base, dirName, thisLeaseName(host)));
  const withdraw = opts.withdrawRelease ?? (() => withdrawRelease(base, dirName));
  const ownsPid = opts.ownsPid ?? ((pid: number) => ownsChromiumPid(userDataDir, pid));
  const procInfo = opts.procInfo ?? readProcInfo;
  const stopOrphan = opts.stopOrphan ?? ((pid: number) => stopLocalOrphan(pid, isAlive, sleep));

  const deadline = Date.now() + waitMs;
  let requested = false;
  let waitingOn = "";
  const clear = (why: string): LockOutcome => {
    console.warn(`[chromium-lock] clearing a stale profile lock: ${why}`);
    removeSingletonFiles(userDataDir);
    return "cleared";
  };
  try {
    for (;;) {
      const stop = opts.aborted?.();
      if (stop) throw stop;
      const owner = await readLockOwner(userDataDir);
      if (owner !== "unreadable") unreadableReported.delete(userDataDir);
      if (owner === null) return requested || waitingOn ? "released" : "none";
      if (owner === "invalid") return clear("not a <host>-<pid> symlink");

      let live: string | null = null;
      if (owner === "unreadable") {
        live = "the profile lock could not be read";
      } else if (owner.host !== host) {
        const lease = await getLease(owner.host);
        if (lease === "dead") return clear(`host ${owner.host} has no live lease`);
        live = `the browser is open on another server (${owner.host})`;
      } else if (!isAlive(owner.pid)) {
        return clear(`pid ${owner.pid} on this host is gone`);
      } else if (ownsPid(owner.pid)) {
        return "kept-live-local";
      } else {
        const info = procInfo(owner.pid);
        if (info === null) {
          // Cannot see the process: keep the old, conservative answer and let
          // chromium's own singleton check decide.
          return "kept-live-local";
        }
        if (!cmdlineHasProfile(info.cmdline, userDataDir)) {
          return clear(`pid ${owner.pid} on this host is not a chromium on this profile`);
        }
        // A chromium on this profile that this process does not track. Its
        // server is gone when it was reparented (ppid 1, or us when we are
        // PID 1) or its parent is dead: an orphan nobody will close.
        if (info.ppid === 1 || info.ppid === process.pid || !isAlive(info.ppid)) {
          console.warn(`[chromium-lock] stopping orphaned chromium ${owner.pid} on this profile`);
          await stopOrphan(owner.pid);
          return clear(`orphaned chromium ${owner.pid} stopped`);
        }
        live = `the browser is open in another server process on this host (${info.ppid})`;
      }

      // A live owner: never delete its lock. Ask it to let go, then wait.
      if (!requested && owner !== "unreadable") {
        requested = true;
        await request().catch((e: unknown) => {
          console.warn(`[chromium-lock] could not write the release request: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
        });
      }
      if (waitingOn !== live) {
        waitingOn = live;
        console.warn(`[chromium-lock] ${live}; waiting up to ${waitMs}ms for it to be released`);
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        if (owner === "unreadable") reportUnreadableLock(userDataDir);
        throw new BrowserBusyElsewhereError(live);
      }
      await sleep(Math.min(pollMs, left));
    }
  } finally {
    if (requested) await withdraw().catch(() => undefined);
  }
}

/**
 * Stop a chromium so that it cleans up after itself. A SIGKILLed chromium
 * leaves its SingletonLock behind, which a pod on another host then has to
 * wait out. Ask nicely first (CDP Browser.close when a socket is at hand,
 * otherwise SIGTERM, which chromium also treats as a clean shutdown), then
 * SIGKILL whatever is left after graceMs.
 */
export async function stopChromiumGracefully(
  proc: Pick<ChildProcess, "kill" | "once" | "exitCode" | "signalCode">,
  opts: { graceMs: number; browserClose?: () => Promise<unknown> }
): Promise<"exited" | "killed"> {
  const gone = () => proc.exitCode !== null || proc.signalCode !== null;
  if (gone()) return "exited";
  let timer: NodeJS.Timeout | undefined;
  const exited = new Promise<boolean>((resolve) => {
    proc.once("exit", () => resolve(true));
    timer = setTimeout(() => resolve(false), opts.graceMs);
  });
  let asked = false;
  if (opts.browserClose) {
    // Bounded: a hung socket must not eat the grace period.
    asked = await Promise.race([
      opts.browserClose().then(() => true, () => false),
      new Promise<boolean>((r) => setTimeout(() => r(false), Math.min(1000, opts.graceMs)).unref?.()),
    ]);
  }
  if (!asked && !gone()) {
    try { proc.kill("SIGTERM"); } catch { /* already gone */ }
  }
  const ok = gone() || (await exited);
  clearTimeout(timer);
  if (ok) return "exited";
  try { proc.kill("SIGKILL"); } catch { /* already gone */ }
  return "killed";
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (typeof addr !== "object" || !addr) {
        srv.close();
        reject(new Error("getFreePort: no address"));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * The chromium debug port. Never one of BROWSER_LOOPBACK_ALLOW_PORTS: those
 * are reachable from agent tabs, and every worker reads the same list, so no
 * process's chromium can sit on one.
 */
export async function pickDebugPort(probe: () => Promise<number> = getFreePort): Promise<number> {
  const allowed = config.BROWSER_LOOPBACK_ALLOW_PORTS ?? [];
  for (let i = 0; i < 20; i++) {
    const port = await probe();
    if (!allowed.includes(port)) return port;
  }
  throw new Error("pickDebugPort: every free port offered was allow-listed");
}

export interface PollOpts {
  /** Give up this long after the first attempt. Budget in time, not attempts:
   *  an attempt count silently shrinks the budget when each fetch is slow. */
  deadlineMs: number;
  intervalMs?: number;
  /** Called before each attempt; a returned Error ends the poll with it. */
  abort?: () => Error | null;
  /** Test seam. */
  fetchImpl?: typeof fetch;
}

export async function pollJson(url: string, opts: PollOpts): Promise<unknown> {
  const intervalMs = opts.intervalMs ?? 100;
  const doFetch = opts.fetchImpl ?? fetch;
  const deadline = Date.now() + opts.deadlineMs;
  let lastErr: unknown = null;
  for (;;) {
    const stop = opts.abort?.();
    if (stop) throw stop;
    try {
      const res = await doFetch(url);
      if (res.ok) return await res.json();
    } catch (e) {
      lastErr = e;
    }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Failed to reach ${url}: ${String(lastErr)}`);
}

interface TargetInfo {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl: string;
}
interface VersionInfo {
  webSocketDebuggerUrl: string;
}

// One-shot CDP request/response over a fresh socket.
export async function cdpCall(
  wsUrl: string,
  method: string,
  params: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false, origin: CDP_ORIGIN });
    const timeout = setTimeout(() => {
      try { ws.close(); } catch { /* noop */ }
      reject(new Error(`cdpCall ${method} timed out`));
    }, 10000);
    ws.on("open", () => ws.send(JSON.stringify({ id: 1, method, params })));
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.id === 1) {
          clearTimeout(timeout);
          ws.close();
          if (msg.error) reject(new Error(`cdp ${method}: ${msg.error.message}`));
          else resolve(msg.result ?? {});
        }
      } catch (e) {
        clearTimeout(timeout);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
    ws.on("error", (e) => { clearTimeout(timeout); reject(e); });
  });
}

export interface SpawnStageTimings {
  /** free-port lookup + mkdir + stale-lock clear (including any wait for another host's lock), before exec */
  prepareMs: number;
  /** exec → DevTools /json/version answers. Dominated by chromium's own startup. */
  devtoolsMs: number;
  /** DevTools up → a usable page target exists */
  targetMs: number;
  totalMs: number;
}

export interface SpawnedChromium {
  proc: ChildProcess;
  remotePort: number;
  cdpBrowserWsUrl: string;
  cdpPageWsUrl: string;
  /** targetId of the page chromium opened at spawn; the session's default tab. */
  cdpPageTargetId: string;
  timings: SpawnStageTimings;
}

/**
 * Turn chromium's password manager off in the profile before it starts. A
 * reconnect recipe fills a vault password into a login form, and chromium
 * would otherwise offer to save it, or save it, into the profile's Login
 * Data. There is no stable command-line switch for this, so it is the
 * profile prefs. Other prefs are kept. A Preferences file that does not parse
 * is left alone rather than clobbered (chromium resets it itself).
 */
function disablePasswordManager(userDataDir: string): void {
  const dir = join(userDataDir, "Default");
  const file = join(dir, "Preferences");
  let prefs: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      prefs = parsed as Record<string, unknown>;
    } catch {
      return;
    }
  }
  const profile = prefs.profile && typeof prefs.profile === "object" ? (prefs.profile as Record<string, unknown>) : {};
  prefs.credentials_enable_service = false;
  prefs.profile = { ...profile, password_manager_enabled: false };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(prefs), { mode: 0o600 });
  } catch (e) {
    console.warn(`[browser] could not disable the password manager: ${(e as NodeJS.ErrnoException).code ?? "ERROR"}`);
  }
}

// Launch a headless Chromium on the user's persistent profile and resolve once
// its DevTools endpoint and a non-blank page target are up. Caller owns the
// activeProfiles lock (acquire before calling, release on failure/teardown).
export async function spawnProfileChromium(
  userId: string,
  opts: {
    startUrl?: string;
    env?: NodeJS.ProcessEnv;
    extraArgs?: string[];
    /** Checked during the lock wait and right before exec: a returned Error stops the spawn (shutdown). */
    aborted?: () => Error | null;
  } = {}
): Promise<SpawnedChromium> {
  const t0 = Date.now();
  const remotePort = await pickDebugPort();
  const userDataDir = userProfileDir(userId);
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  chmodSync(userDataDir, 0o700);
  await clearStaleSingletonLocks(userDataDir, { aborted: opts.aborted });
  disablePasswordManager(userDataDir);
  const execPath = chromium.executablePath();
  const args = [
    "--headless=new",
    `--remote-debugging-port=${remotePort}`,
    `--user-data-dir=${userDataDir}`,
    `--remote-allow-origins=${CDP_ORIGIN}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=TranslateUI",
    "--window-size=1280,800",
    // Disk discipline. These profiles are persistent and per-user, so anything
    // chromium downloads into one is paid for 1× per user, forever. A headless
    // driving session needs none of it:
    //   background networking — pulls the Safe Browsing blocklist (tens of MB
    //     per profile) plus component/field-trial updates. Nobody is being
    //     protected from phishing here; the operator drives the browser.
    //   component update / phishing detection / sync — same class, no consumer.
    //   disk-cache-size — caps the HTTP cache, which otherwise grows to
    //     hundreds of MB per profile and is regenerable by definition.
    // See docs/findings/2026-08-06-browser-profile-disk-growth.md.
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-client-side-phishing-detection",
    "--disable-sync",
    "--disable-breakpad",
    `--disk-cache-size=${config.BROWSER_DISK_CACHE_MB * 1024 * 1024}`,
    ...(process.env.CAPTURE_PROXY ? [`--proxy-server=${process.env.CAPTURE_PROXY}`] : []),
    "--no-sandbox",
    "--disable-dev-shm-usage",
    // No OS keychain for cookie encryption (macOS "Chromium Safe Storage" prompt); no-op on Linux. Playwright passes the same.
    "--use-mock-keychain",
    "--password-store=basic",
    // Present as an ordinary chromium: no automation flag, no "HeadlessChrome"
    // user agent (src/auth/browser-identity.ts). Flags, not a CDP override, so
    // every target chromium opens gets them.
    ...(await browserIdentityArgs(execPath, {
      hideAutomation: config.BROWSER_HIDE_AUTOMATION,
      userAgent: config.BROWSER_USER_AGENT,
      // This module's execFile, not one bound when config loaded browser-identity.
      execFile: execFile as ExecFileFn,
    })),
  ];
  if (opts.extraArgs) args.push(...opts.extraArgs);
  if (opts.startUrl) args.push(opts.startUrl);
  // Capture stderr so a launch failure (missing lib, crashed renderer, unwritable
  // profile dir, OOM) surfaces as a real reason instead of an opaque CDP timeout.
  // The lock wait can take seconds; a shutdown that began meanwhile must not
  // get a fresh chromium on a draining process.
  const stop = opts.aborted?.();
  if (stop) throw stop;
  const tSpawn = Date.now();
  const proc = spawn(execPath, args, { stdio: ["ignore", "ignore", "pipe"], detached: false, env: opts.env ?? process.env });
  const pid = proc.pid;
  if (pid !== undefined) {
    ownedChromium.set(userDataDir, pid);
    proc.once("exit", () => { if (ownedChromium.get(userDataDir) === pid) ownedChromium.delete(userDataDir); });
  }

  let stderrTail = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-4000);
  });
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  let spawnErr: Error | null = null;
  proc.on("error", (e) => { spawnErr = e; });
  proc.on("exit", (code, signal) => { exit = { code, signal }; });

  // If chromium died before/while we poll, fail fast with the captured reason
  // rather than burning the full poll budget on a process that's already gone.
  const launchFailure = (): Error | null => {
    if (spawnErr) return new Error(`chromium failed to spawn (${execPath}): ${spawnErr.message}`);
    if (exit) {
      const how = exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`;
      return new Error(`chromium exited (${how}) before DevTools came up. stderr: ${stderrTail.trim() || "(empty)"}`);
    }
    return null;
  };

  // Shutdown that starts between exec and DevTools coming up stops the wait
  // too: the catch below then closes this chromium gracefully (its lock goes
  // with it) and rethrows the shutdown error rather than a launch failure.
  let abortedBy: Error | null = null;
  const abortWait = (): Error | null => {
    const failed = launchFailure();
    if (failed) return failed;
    abortedBy = opts.aborted?.() ?? null;
    return abortedBy;
  };

  try {
    const versionUrl = `http://127.0.0.1:${remotePort}/json/version`;
    await pollJson(versionUrl, { deadlineMs: config.BROWSER_LAUNCH_TIMEOUT_MS, abort: abortWait });
    const versionInfo = (await pollJson(versionUrl, { deadlineMs: 2_000 })) as VersionInfo;
    const tDevtools = Date.now();
    let target: TargetInfo | undefined;
    for (let i = 0; i < 30; i++) {
      const targets = (await pollJson(`http://127.0.0.1:${remotePort}/json`, { deadlineMs: 2_000 })) as TargetInfo[];
      target = targets.find((t) => t.type === "page");
      if (target && target.url && (opts.startUrl ? target.url !== "about:blank" : true)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!target) throw new Error("CDP: no page target found");

    // Per-stage timings, not one opaque total: "connect is slow" is unactionable,
    // "devtoolsMs is 9s and targetMs is 200ms" points straight at chromium
    // startup rather than at our polling or the page load.
    const tDone = Date.now();
    const timings: SpawnStageTimings = {
      prepareMs: tSpawn - t0,
      devtoolsMs: tDevtools - tSpawn,
      targetMs: tDone - tDevtools,
      totalMs: tDone - t0,
    };
    console.log(
      `[chromium-spawn] prepare=${timings.prepareMs}ms devtools=${timings.devtoolsMs}ms ` +
        `target=${timings.targetMs}ms total=${timings.totalMs}ms`
    );

    return {
      proc,
      remotePort,
      cdpBrowserWsUrl: versionInfo.webSocketDebuggerUrl,
      cdpPageWsUrl: target.webSocketDebuggerUrl,
      cdpPageTargetId: target.id,
      timings,
    };
  } catch (e) {
    // Don't leak a half-alive chromium when startup fails, and stop it so it
    // removes its lock: a SIGKILLed one leaves a lock naming this (live) host,
    // which another host must not delete. Prefer the concrete launch failure
    // (exit code + stderr) over the generic poll-timeout error.
    await stopChromiumGracefully(proc, { graceMs: 3000 });
    if (abortedBy) throw abortedBy;
    throw launchFailure() ?? e;
  }
}
