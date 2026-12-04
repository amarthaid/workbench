import { execFile as nodeExecFile } from "node:child_process";

/** The slice of execFile used here; callers may hand in their own. */
export type ExecFileFn = (
  file: string,
  args: string[],
  opts: { timeout: number; windowsHide: boolean },
  cb: (err: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void
) => unknown;

// How the server's chromium presents itself to the sites it visits.
//
// Headless chromium tells every site it is headless and automated: its
// user agent says "HeadlessChrome/<version>" and navigator.webdriver is true.
// Google's sign-in refuses such a browser ("This browser or app may not be
// secure"), which made a Google login in the capture browser impossible. Two
// launch flags fix both, and being flags they apply to every target chromium
// opens (the default tab, agent tabs, popups, reconnect private tabs), with no
// per-target CDP override to forget.

/** Longest BROWSER_USER_AGENT accepted. Real user agents are well under 200 characters. */
export const USER_AGENT_MAX_LENGTH = 512;

/** BROWSER_USER_AGENT value that keeps chromium's own user agent. */
export const USER_AGENT_OFF = "off";

/** Printable ASCII only: no control characters, so no newline can reach a header or the command line. */
export function isValidUserAgent(v: string): boolean {
  return v.length > 0 && v.length <= USER_AGENT_MAX_LENGTH && /^[\x20-\x7E]+$/.test(v);
}

/**
 * The user agent chromium itself reports in headed mode on this OS: the
 * headless one with "Headless" removed. Chromium's reduced user agent freezes
 * the platform token and the minor version, so only the major varies:
 * "X11; Linux x86_64" on every Linux (arm64 included) and "Intel Mac OS X
 * 10_15_7" on every Mac.
 */
export function headedUserAgent(major: number, platform: NodeJS.Platform = process.platform): string {
  const os =
    platform === "darwin"
      ? "Macintosh; Intel Mac OS X 10_15_7"
      : platform === "win32"
        ? "Windows NT 10.0; Win64; x64"
        : "X11; Linux x86_64";
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/** Major version out of `chromium --version` ("Chromium 148.0.7778.5", "Google Chrome for Testing 153.0.8010.12"). */
export function parseChromiumMajor(out: string): number | null {
  const m = /(\d+)\.\d+\.\d+\.\d+/.exec(out);
  if (!m) return null;
  const major = Number(m[1]);
  return Number.isSafeInteger(major) && major > 0 ? major : null;
}

const VERSION_TIMEOUT_MS = 5_000;
const versionCache = new Map<string, Promise<number | null>>();

/**
 * The binary's major version, asked once per executable path and cached for
 * the life of the process, failures included: the binary does not change
 * under a running server, and a binary that cannot print its version would
 * otherwise cost the timeout on every launch. Never rejects; null means
 * unknown, and the caller then leaves the user agent alone.
 */
export function chromiumMajorVersion(execPath: string, run: ExecFileFn = nodeExecFile as ExecFileFn): Promise<number | null> {
  let p = versionCache.get(execPath);
  if (!p) {
    p = new Promise<number | null>((resolve) => {
      try {
        run(execPath, ["--version"], { timeout: VERSION_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
          const major = err ? null : parseChromiumMajor(String(stdout));
          if (major === null) {
            console.warn(
              `[browser] could not read chromium's version (${err ? (err as NodeJS.ErrnoException).code ?? err.message : "unrecognised output"}); ` +
                "launching without a --user-agent override. Set BROWSER_USER_AGENT to pin one."
            );
          }
          resolve(major);
        });
      } catch {
        resolve(null);
      }
    });
    versionCache.set(execPath, p);
  }
  return p;
}

/** Test hook: forget cached versions. */
export function resetChromiumVersionCache(): void {
  versionCache.clear();
}

export interface IdentityOpts {
  /** BROWSER_HIDE_AUTOMATION. Anything but false counts as on. */
  hideAutomation?: boolean;
  /** BROWSER_USER_AGENT as parsed: undefined = derive from the binary, "off" = chromium's own, else verbatim. */
  userAgent?: string;
  platform?: NodeJS.Platform;
  /** How to run `<chromium> --version`; node's execFile unless given. */
  execFile?: ExecFileFn;
}

/** The launch flags that make the headless chromium present as an ordinary one. */
export async function browserIdentityArgs(execPath: string, opts: IdentityOpts): Promise<string[]> {
  const args: string[] = [];
  // navigator.webdriver false, and no "controlled by automated software" signal.
  if (opts.hideAutomation !== false) args.push("--disable-blink-features=AutomationControlled");
  const ua = opts.userAgent;
  if (ua === USER_AGENT_OFF) return args;
  if (ua !== undefined && ua !== "") {
    args.push(`--user-agent=${ua}`);
    return args;
  }
  const major = await chromiumMajorVersion(execPath, opts.execFile);
  if (major !== null) args.push(`--user-agent=${headedUserAgent(major, opts.platform)}`);
  return args;
}
