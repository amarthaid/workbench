import { describe, it, expect, vi } from "vitest";
import {
  browserIdentityArgs,
  headedUserAgent,
  isValidUserAgent,
  parseChromiumMajor,
  resetChromiumVersionCache,
  type ExecFileFn,
} from "../src/auth/browser-identity";
import { configSchema } from "../src/config";

describe("headedUserAgent", () => {
  it("builds the Linux user agent chromium reports headed", () => {
    expect(headedUserAgent(148, "linux")).toBe(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36"
    );
  });
  it("builds the macOS user agent chromium reports headed", () => {
    expect(headedUserAgent(148, "darwin")).toBe(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36"
    );
  });
  it("builds the Windows user agent and falls back to Linux elsewhere", () => {
    expect(headedUserAgent(150, "win32")).toContain("(Windows NT 10.0; Win64; x64)");
    expect(headedUserAgent(150, "freebsd")).toContain("(X11; Linux x86_64)");
  });
});

describe("parseChromiumMajor", () => {
  it("reads the major from the version line", () => {
    expect(parseChromiumMajor("Chromium 148.0.7778.5\n")).toBe(148);
    expect(parseChromiumMajor("Google Chrome for Testing 153.0.8010.12 ")).toBe(153);
  });
  it("returns null for output without a version", () => {
    expect(parseChromiumMajor("")).toBeNull();
    expect(parseChromiumMajor("Chromium")).toBeNull();
    expect(parseChromiumMajor("Chromium 148")).toBeNull();
  });
});

describe("browserIdentityArgs", () => {
  const version = (out: string): ExecFileFn => (_f, _a, _o, cb) => setImmediate(() => cb(null, out, ""));
  const failing: ExecFileFn = (_f, _a, _o, cb) => setImmediate(() => cb(new Error("spawn ENOENT"), "", ""));

  it("derives the user agent from a stubbed version per platform", async () => {
    for (const platform of ["linux", "darwin"] as const) {
      resetChromiumVersionCache();
      const args = await browserIdentityArgs("/stub/chromium", { platform, execFile: version("Chromium 148.0.7778.5\n") });
      expect(args).toEqual([
        "--disable-blink-features=AutomationControlled",
        `--user-agent=${headedUserAgent(148, platform)}`,
      ]);
      expect(args[1]).not.toContain("Headless");
    }
  });
  it("omits the user agent when the version lookup fails", async () => {
    resetChromiumVersionCache();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await browserIdentityArgs("/stub/chromium", { platform: "linux", execFile: failing })).toEqual([
      "--disable-blink-features=AutomationControlled",
    ]);
    warn.mockRestore();
  });
  it("honours hideAutomation false and a verbatim user agent", async () => {
    expect(await browserIdentityArgs("/unused", { hideAutomation: false, userAgent: "Test UA/1.0" })).toEqual([
      "--user-agent=Test UA/1.0",
    ]);
  });
  it("adds nothing for the user agent when it is off", async () => {
    expect(await browserIdentityArgs("/unused", { userAgent: "off" })).toEqual([
      "--disable-blink-features=AutomationControlled",
    ]);
  });
});

describe("config BROWSER_HIDE_AUTOMATION", () => {
  const schema = configSchema.shape.BROWSER_HIDE_AUTOMATION;
  it("defaults to true", () => {
    expect(schema.parse(undefined)).toBe(true);
  });
  it("accepts false and 0", () => {
    expect(schema.parse("false")).toBe(false);
    expect(schema.parse("0")).toBe(false);
  });
  it("rejects other values", () => {
    expect(schema.safeParse("no").success).toBe(false);
  });
});

describe("config BROWSER_USER_AGENT", () => {
  const schema = configSchema.shape.BROWSER_USER_AGENT;
  it("is unset by default and when empty or blank", () => {
    expect(schema.parse(undefined)).toBeUndefined();
    expect(schema.parse("")).toBeUndefined();
    expect(schema.parse("   ")).toBeUndefined();
  });
  it("keeps a value verbatim, trimming surrounding whitespace", () => {
    const ua = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
    expect(schema.parse(ua)).toBe(ua);
    expect(schema.parse(` ${ua}\n`)).toBe(ua);
  });
  it("normalises off in any case", () => {
    expect(schema.parse("off")).toBe("off");
    expect(schema.parse("OFF")).toBe("off");
  });
  it("rejects a newline, control characters, non-ASCII and overlong values", () => {
    for (const bad of ["Test UA\nX-Injected: 1", "Test\tUA", "Test UA é", "Test\u0000UA", "A".repeat(513)]) {
      const r = schema.safeParse(bad);
      expect(r.success, JSON.stringify(bad)).toBe(false);
      if (!r.success) expect(r.error.issues[0].message).toMatch(/BROWSER_USER_AGENT must be printable ASCII/);
    }
    expect(schema.safeParse("A".repeat(512)).success).toBe(true);
  });
  it("isValidUserAgent agrees", () => {
    expect(isValidUserAgent("Test UA/1.0")).toBe(true);
    expect(isValidUserAgent("")).toBe(false);
  });
});
