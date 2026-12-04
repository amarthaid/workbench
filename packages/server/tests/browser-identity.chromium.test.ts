/**
 * The identity flags against a REAL chromium: with the defaults, pages see an
 * ordinary browser (navigator.webdriver false, no "Headless" in the user
 * agent), in the default tab and in a tab opened later. Google's sign-in
 * refuses the capture browser otherwise (src/auth/browser-identity.ts).
 *
 * The two contrast cases (identity flags off) need playwright's own chromium
 * binary: a wrapper script that adds these flags itself makes them fail, which
 * is the point of moving the flags here.
 *
 * Runs only when `TEST_CHROMIUM=1` and playwright's chromium is installed;
 * skipped loudly otherwise.
 */
import { describe, it, expect, afterAll, afterEach } from "vitest";
import { rmSync } from "node:fs";
import { spawnProfileChromium, stopChromiumGracefully, cdpCall, userProfileDir, type SpawnedChromium } from "../src/auth/profile-chromium";
import { config } from "../src/config";

const ENABLED = process.env.TEST_CHROMIUM === "1";
if (!ENABLED) {
  console.warn(
    "[browser-identity.chromium] TEST_CHROMIUM not set: real-browser identity test SKIPPED. " +
      "Run TEST_CHROMIUM=1 NODE_ENV=test npx vitest run tests/browser-identity.chromium.test.ts to cover it."
  );
}

const PAGE = "data:text/html,<title>identity</title>";

async function evalIn(wsUrl: string, expression: string): Promise<unknown> {
  const r = (await cdpCall(wsUrl, "Runtime.evaluate", { expression, returnByValue: true })) as {
    result?: { value?: unknown };
  };
  return r.result?.value;
}

async function identity(wsUrl: string) {
  return (await evalIn(
    wsUrl,
    "JSON.stringify({ webdriver: navigator.webdriver, ua: navigator.userAgent })"
  ).then((v) => JSON.parse(String(v)))) as { webdriver: boolean; ua: string };
}

describe.skipIf(!ENABLED)("browser identity with a real chromium", () => {
  const users = ["identity-default", "identity-shown"];
  const saved = { hide: config.BROWSER_HIDE_AUTOMATION, ua: config.BROWSER_USER_AGENT };
  let running: SpawnedChromium | undefined;
  afterEach(async () => {
    config.BROWSER_HIDE_AUTOMATION = saved.hide;
    config.BROWSER_USER_AGENT = saved.ua;
    if (running) await stopChromiumGracefully(running.proc, { graceMs: 10_000 });
    running = undefined;
  });
  afterAll(() => { for (const u of users) rmSync(userProfileDir(u), { recursive: true, force: true }); });

  it("defaults: navigator.webdriver is false and the user agent is not headless, in every tab", async () => {
    running = await spawnProfileChromium("identity-default", { startUrl: PAGE });
    const first = await identity(running.cdpPageWsUrl);
    expect(first.webdriver).toBe(false);
    expect(first.ua).not.toMatch(/Headless/i);
    expect(first.ua).toMatch(/ Chrome\/\d+\.0\.0\.0 /);

    // A tab opened later (as agent tabs and reconnect tabs are) gets the same flags.
    const { targetId } = (await cdpCall(running.cdpBrowserWsUrl, "Target.createTarget", { url: PAGE })) as { targetId: string };
    const list = (await (await fetch(`http://127.0.0.1:${running.remotePort}/json`)).json()) as Array<{ id: string; webSocketDebuggerUrl: string }>;
    const tab = list.find((t) => t.id === targetId);
    expect(tab).toBeDefined();
    const second = await identity(tab!.webSocketDebuggerUrl);
    expect(second).toEqual(first);
  }, 60_000);

  it("BROWSER_USER_AGENT=off: chromium's own headless user agent comes back", async () => {
    config.BROWSER_USER_AGENT = "off";
    running = await spawnProfileChromium("identity-shown", { startUrl: PAGE });
    expect((await identity(running.cdpPageWsUrl)).ua).toMatch(/HeadlessChrome\//);
  }, 60_000);

  // We do not pass --enable-automation, so navigator.webdriver is already
  // false here without the switch (checked on chromium 153). Anything that
  // adds it (an extra arg, a wrapper, a future chromium default) turns it on;
  // the switch keeps it off regardless.
  it("the AutomationControlled switch keeps navigator.webdriver false even under --enable-automation", async () => {
    running = await spawnProfileChromium("identity-shown", { startUrl: PAGE, extraArgs: ["--enable-automation"] });
    expect((await identity(running.cdpPageWsUrl)).webdriver).toBe(false);
    await stopChromiumGracefully(running.proc, { graceMs: 10_000 });

    config.BROWSER_HIDE_AUTOMATION = false;
    running = await spawnProfileChromium("identity-shown", { startUrl: PAGE, extraArgs: ["--enable-automation"] });
    expect((await identity(running.cdpPageWsUrl)).webdriver).toBe(true);
  }, 60_000);
});
