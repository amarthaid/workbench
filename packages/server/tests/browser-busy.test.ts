import { describe, it, expect, vi, beforeEach } from "vitest";

const flags = vi.hoisted(() => ({ view: false, here: false, audio: false, recipe: false }));

vi.mock("../src/auth/cdp-bridge", () => ({ isLiveViewAttached: () => flags.view }));
vi.mock("../src/auth/browser-session", () => ({ isBrowserInUseHere: () => flags.here }));
vi.mock("../src/audio/manager", () => ({ isAudioActive: () => flags.audio }));
vi.mock("../src/auth/reconnect/runner", () => ({ isReconnectRunning: () => flags.recipe }));

import { isBrowserBusy } from "../src/auth/browser-busy";

beforeEach(() => Object.assign(flags, { view: false, here: false, audio: false, recipe: false }));

describe("isBrowserBusy", () => {
  it("is false when nothing uses the browser", () => {
    expect(isBrowserBusy("u")).toBe(false);
  });

  it.each(["view", "here", "audio", "recipe"] as const)("is true when %s alone says so", (k) => {
    flags[k] = true;
    expect(isBrowserBusy("u")).toBe(true);
  });
});
