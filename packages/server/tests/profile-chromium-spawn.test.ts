import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

const { spawnMock, execFileMock } = vi.hoisted(() => ({ spawnMock: vi.fn(), execFileMock: vi.fn() }));
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  spawn: spawnMock,
  execFile: execFileMock,
}));

import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnProfileChromium, userProfileDir } from "../src/auth/profile-chromium";
import { resetChromiumVersionCache, headedUserAgent } from "../src/auth/browser-identity";
import { config } from "../src/config";

type ExecCb = (err: Error | null, stdout: string, stderr: string) => void;
// `chromium --version`, answered without a real binary.
function versionReply(out: string | Error) {
  return (_file: string, _args: string[], _opts: unknown, cb: ExecCb) => {
    setImmediate(() => (out instanceof Error ? cb(out, "", "") : cb(null, out, "")));
  };
}

// A chromium that dies at once: spawnProfileChromium rejects fast, and the
// only thing under test is what it handed to spawn().
function deadProc() {
  const proc = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: vi.fn() });
  setImmediate(() => proc.emit("exit", 1, null));
  return proc;
}

describe("spawnProfileChromium spawn options", () => {
  beforeEach(() => {
    spawnMock.mockReset().mockImplementation(deadProc);
    execFileMock.mockReset().mockImplementation(versionReply("Chromium 148.0.7778.5\n"));
    resetChromiumVersionCache();
  });

  it("appends extraArgs and passes env through to spawn", async () => {
    const env = { PULSE_SERVER: "unix:/x/native" };
    await expect(
      spawnProfileChromium("spawn-opts-user", { env, extraArgs: ["--autoplay-policy=no-user-gesture-required"] })
    ).rejects.toThrow(/exited/);
    const [, args, options] = spawnMock.mock.calls[0];
    expect(args).toContain("--autoplay-policy=no-user-gesture-required");
    expect(args).toContain("--use-mock-keychain");
    expect(args).toContain("--password-store=basic");
    // DevTools sockets only from an origin no page can have (src/auth/cdp-origin.ts).
    expect(args).toContain("--remote-allow-origins=http://workbench-cdp.invalid");
    expect(args.join(" ")).not.toContain("remote-allow-origins=http://127.0.0.1");
    expect(options.env).toBe(env);
  });

  it("does not exec chromium once the caller is shutting down", async () => {
    // A spawn in flight when SIGTERM arrives must not start a browser on a
    // draining process: it is checked after the lock wait, right before exec.
    const stop = new Error("BROWSER_SHUTTING_DOWN: test");
    await expect(spawnProfileChromium("spawn-abort-user", { aborted: () => stop })).rejects.toBe(stop);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("stops a chromium whose DevTools is not up yet when shutdown starts, and rethrows the shutdown error", async () => {
    // exec happened, DevTools never answers (nothing listens on the port):
    // without the abort the wait would run the full launch timeout.
    const proc = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
      exitCode: null as number | null,
      signalCode: null as string | null,
      kill: vi.fn((sig: string) => {
        setImmediate(() => { proc.signalCode = sig; proc.emit("exit", null, sig); });
        return true;
      }),
    });
    spawnMock.mockReset().mockImplementation(() => proc);
    const stop = new Error("BROWSER_SHUTTING_DOWN: test");
    const t0 = Date.now();
    await expect(
      spawnProfileChromium("spawn-abort-mid-user", { aborted: () => (spawnMock.mock.calls.length ? stop : null) })
    ).rejects.toBe(stop);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
    expect(proc.kill).not.toHaveBeenCalledWith("SIGKILL");
  });

  it("turns the password manager off in the profile before spawn, keeping other prefs", async () => {
    // A recipe fills a vault password into the page; chromium must not offer
    // to save it, or save it, into the profile's Login Data.
    const dir = join(userProfileDir("spawn-pm-user"), "Default");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Preferences"), JSON.stringify({ profile: { name: "Test User", password_manager_enabled: true }, other: 1 }));
    await expect(spawnProfileChromium("spawn-pm-user")).rejects.toThrow(/exited/);
    const prefs = JSON.parse(readFileSync(join(dir, "Preferences"), "utf8"));
    expect(prefs.credentials_enable_service).toBe(false);
    expect(prefs.profile.password_manager_enabled).toBe(false);
    expect(prefs.profile.name).toBe("Test User");
    expect(prefs.other).toBe(1);
  });

  it("writes the password-manager prefs into a fresh profile too", async () => {
    const dir = join(userProfileDir("spawn-pm-fresh"), "Default");
    rmSync(userProfileDir("spawn-pm-fresh"), { recursive: true, force: true });
    await expect(spawnProfileChromium("spawn-pm-fresh")).rejects.toThrow(/exited/);
    const prefs = JSON.parse(readFileSync(join(dir, "Preferences"), "utf8"));
    expect(prefs).toEqual({ credentials_enable_service: false, profile: { password_manager_enabled: false } });
  });

  it("defaults env to process.env", async () => {
    await expect(spawnProfileChromium("spawn-opts-user")).rejects.toThrow(/exited/);
    expect(spawnMock.mock.calls[0][2].env).toBe(process.env);
  });
});

describe("spawnProfileChromium browser identity flags", () => {
  const saved = { hide: config.BROWSER_HIDE_AUTOMATION, ua: config.BROWSER_USER_AGENT };
  beforeEach(() => {
    spawnMock.mockReset().mockImplementation(deadProc);
    execFileMock.mockReset().mockImplementation(versionReply("Chromium 148.0.7778.5\n"));
    resetChromiumVersionCache();
    config.BROWSER_HIDE_AUTOMATION = saved.hide;
    config.BROWSER_USER_AGENT = saved.ua;
  });
  afterEach(() => {
    config.BROWSER_HIDE_AUTOMATION = saved.hide;
    config.BROWSER_USER_AGENT = saved.ua;
  });

  async function launchArgs(): Promise<string[]> {
    await expect(spawnProfileChromium("spawn-identity-user")).rejects.toThrow(/exited/);
    return spawnMock.mock.calls[0][1] as string[];
  }

  it("hides automation and sends the headed user agent by default", async () => {
    expect(config.BROWSER_HIDE_AUTOMATION).toBe(true);
    expect(config.BROWSER_USER_AGENT).toBeUndefined();
    const args = await launchArgs();
    expect(args).toContain("--disable-blink-features=AutomationControlled");
    expect(args).toContain(`--user-agent=${headedUserAgent(148)}`);
    expect(args.join(" ")).not.toContain("Headless");
    // Asked of the binary spawn is about to run, once.
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0][0]).toBe(spawnMock.mock.calls[0][0]);
    expect(execFileMock.mock.calls[0][1]).toEqual(["--version"]);
  });

  it("asks the binary for its version once per process", async () => {
    await launchArgs();
    spawnMock.mockClear();
    const args = await launchArgs();
    expect(args).toContain(`--user-agent=${headedUserAgent(148)}`);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("leaves the automation switch alone with BROWSER_HIDE_AUTOMATION=false", async () => {
    config.BROWSER_HIDE_AUTOMATION = false;
    const args = await launchArgs();
    expect(args.join(" ")).not.toContain("AutomationControlled");
    expect(args.some((a) => a.startsWith("--user-agent="))).toBe(true);
  });

  it("passes BROWSER_USER_AGENT verbatim without asking the binary", async () => {
    const ua = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
    config.BROWSER_USER_AGENT = ua;
    const args = await launchArgs();
    expect(args.filter((a) => a.startsWith("--user-agent="))).toEqual([`--user-agent=${ua}`]);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("keeps chromium's own user agent with BROWSER_USER_AGENT=off", async () => {
    config.BROWSER_USER_AGENT = "off";
    const args = await launchArgs();
    expect(args.some((a) => a.startsWith("--user-agent"))).toBe(false);
    expect(args).toContain("--disable-blink-features=AutomationControlled");
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("launches without --user-agent when the version cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    execFileMock.mockImplementation(versionReply(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
    const args = await launchArgs();
    expect(args.some((a) => a.startsWith("--user-agent"))).toBe(false);
    expect(args).toContain("--disable-blink-features=AutomationControlled");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not read chromium's version"));
    warn.mockRestore();
  });

  it("launches without --user-agent when the version output is not recognised", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    execFileMock.mockImplementation(versionReply("something else\n"));
    const args = await launchArgs();
    expect(args.some((a) => a.startsWith("--user-agent"))).toBe(false);
    warn.mockRestore();
  });

  it("launches without --user-agent when execFile throws synchronously", async () => {
    execFileMock.mockImplementation(() => { throw new Error("EAGAIN"); });
    const args = await launchArgs();
    expect(args.some((a) => a.startsWith("--user-agent"))).toBe(false);
  });
});
