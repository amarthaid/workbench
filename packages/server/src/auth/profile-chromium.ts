import { chromium } from "playwright";
import { spawn, ChildProcess } from "node:child_process";
import { mkdirSync, chmodSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { readlink } from "node:fs/promises";
import { hostname } from "node:os";
import { join, dirname } from "node:path";
import { createServer } from "node:net";
import WebSocket from "ws";
import { config } from "../config";
import { CDP_ORIGIN } from "./cdp-origin";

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
// A lock is not always stale, though. During a rolling deploy the old pod is
// still running (and still owns its chromium) while the new pod already takes
// requests, and under CLUSTER_ENABLED another worker in this same pod may own
// one. Deleting a live lock starts a second chromium on the same profile. So:
//   - no lock: nothing to do, return at once;
//   - this host, pid alive: a live chromium here owns it, keep it;
//   - this host, pid gone: stale, clear it;
//   - another host: possibly a pod that is shutting down (it now closes its
//     chromium on SIGTERM, which removes the lock). Poll for the lock to go,
//     up to BROWSER_LOCK_WAIT_MS; if it is still there, clear it as stale so a
//     crashed pod's lock never blocks the profile forever.
// See docs/findings/2026-06-09-chromium-singleton-lock-stale.md and
// docs/findings/2026-12-04-graceful-shutdown-rolling-deploy.md.
const SINGLETON_FILES = ["SingletonLock", "SingletonSocket", "SingletonCookie"] as const;

export type LockOutcome = "none" | "kept-live-local" | "cleared" | "released";

export interface ClearLockOpts {
  /** Defaults to os.hostname(). */
  hostname?: string;
  /** Defaults to a signal-0 probe. */
  isAlive?: (pid: number) => boolean;
  /** How long to wait for another host's lock to be released. Defaults to config.BROWSER_LOCK_WAIT_MS. */
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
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

/** The lock's "<hostname>-<pid>" target, or null when there is no lock. A lock that is not a symlink, or names no pid, reads as an unknown owner. */
async function readLockOwner(userDataDir: string): Promise<{ host: string; pid: number } | "unknown" | null> {
  let target: string;
  try {
    target = await readlink(join(userDataDir, "SingletonLock"));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    return "unknown";
  }
  const cut = target.lastIndexOf("-");
  const pid = cut > 0 ? Number(target.slice(cut + 1)) : NaN;
  if (!Number.isInteger(pid) || pid <= 0) return "unknown";
  return { host: target.slice(0, cut), pid };
}

function removeSingletonFiles(userDataDir: string): void {
  for (const name of SINGLETON_FILES) rmSync(join(userDataDir, name), { force: true });
}

export async function clearStaleSingletonLocks(userDataDir: string, opts: ClearLockOpts = {}): Promise<LockOutcome> {
  const owner = await readLockOwner(userDataDir);
  if (owner === null) return "none";
  const host = opts.hostname ?? hostname();
  const isAlive = opts.isAlive ?? pidAlive;
  if (owner !== "unknown" && owner.host === host) {
    if (isAlive(owner.pid)) return "kept-live-local";
    removeSingletonFiles(userDataDir);
    return "cleared";
  }
  if (owner !== "unknown") {
    const waitMs = opts.waitMs ?? config.BROWSER_LOCK_WAIT_MS;
    const pollMs = opts.pollMs ?? 250;
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    if (waitMs > 0) {
      console.warn(`[chromium-lock] profile locked by another host; waiting up to ${waitMs}ms for it to be released`);
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
        if ((await readLockOwner(userDataDir)) === null) return "released";
      }
    }
    console.warn(`[chromium-lock] lock from another host still held after ${waitMs}ms; clearing it as stale`);
  }
  removeSingletonFiles(userDataDir);
  return "cleared";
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
  opts: { startUrl?: string; env?: NodeJS.ProcessEnv; extraArgs?: string[] } = {}
): Promise<SpawnedChromium> {
  const t0 = Date.now();
  const remotePort = await pickDebugPort();
  const userDataDir = userProfileDir(userId);
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  chmodSync(userDataDir, 0o700);
  await clearStaleSingletonLocks(userDataDir);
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
  ];
  if (opts.extraArgs) args.push(...opts.extraArgs);
  if (opts.startUrl) args.push(opts.startUrl);
  // Capture stderr so a launch failure (missing lib, crashed renderer, unwritable
  // profile dir, OOM) surfaces as a real reason instead of an opaque CDP timeout.
  const tSpawn = Date.now();
  const proc = spawn(execPath, args, { stdio: ["ignore", "ignore", "pipe"], detached: false, env: opts.env ?? process.env });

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

  try {
    const versionUrl = `http://127.0.0.1:${remotePort}/json/version`;
    await pollJson(versionUrl, { deadlineMs: config.BROWSER_LAUNCH_TIMEOUT_MS, abort: launchFailure });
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
    // Don't leak a half-alive chromium when startup fails. Prefer the concrete
    // launch failure (exit code + stderr) over the generic poll-timeout error.
    try { proc.kill("SIGKILL"); } catch { /* already gone */ }
    throw launchFailure() ?? e;
  }
}
