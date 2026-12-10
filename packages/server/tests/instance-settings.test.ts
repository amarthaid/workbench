import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { db } from "../src/db";
import { config } from "../src/config";
import {
  getSettings,
  isIntegrationDisabled,
  loadSettings,
  resetSettingsForTest,
  saveSetting,
  startSettingsPoll,
  stopSettingsPoll,
} from "../src/settings/instance-settings";

beforeEach(async () => {
  await db.exec("DELETE FROM instance_settings");
  resetSettingsForTest();
});

afterEach(() => {
  stopSettingsPoll();
  vi.useRealTimers();
});

import { realSleep } from "./helpers/pg";

describe("instance settings", () => {
  it("defaults to nothing disabled and no blocked domains", async () => {
    await loadSettings();
    expect(getSettings()).toEqual({
      disabled_integrations: [],
      browser_blocked_domains: [],
      browser_allowed_domains: [],
      space_origins: [],
      session_transfer_enabled: false,
    });
    expect(isIntegrationDisabled("acme")).toBe(false);
  });

  it("saves a setting and makes it visible immediately in this process", async () => {
    await saveSetting("disabled_integrations", ["acme"], "u-admin");
    expect(isIntegrationDisabled("acme")).toBe(true);
    expect(isIntegrationDisabled("demo-repo")).toBe(false);
  });

  it("upserts: saving the same key twice keeps one row and the latest actor", async () => {
    await saveSetting("disabled_integrations", ["acme"], "u-one");
    await saveSetting("disabled_integrations", ["acme", "demo-repo"], "u-two");
    const rows = await db.all<{ key: string; value: string; updated_by: string }>(
      "SELECT key, value, updated_by FROM instance_settings"
    );
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].value)).toEqual(["acme", "demo-repo"]);
    expect(rows[0].updated_by).toBe("u-two");
  });

  it("a corrupt stored value falls back to the default instead of throwing or disabling anything", async () => {
    await db.run("INSERT INTO instance_settings (key, value) VALUES (?, ?)", ["disabled_integrations", "not json"]);
    await loadSettings();
    expect(getSettings().disabled_integrations).toEqual([]);
  });

  it("session transfer is on only for a stored JSON true", async () => {
    for (const [raw, on] of [["true", true], ["false", false], ['"true"', false], ["1", false], ["not json", false]] as const) {
      await db.exec("DELETE FROM instance_settings");
      await db.run("INSERT INTO instance_settings (key, value) VALUES (?, ?)", ["session_transfer_enabled", raw]);
      await loadSettings();
      expect(getSettings().session_transfer_enabled).toBe(on);
    }
  });

  it("a wrongly shaped stored value falls back to the default", async () => {
    await db.run("INSERT INTO instance_settings (key, value) VALUES (?, ?)", ["disabled_integrations", '{"a":1}']);
    await loadSettings();
    expect(getSettings().disabled_integrations).toEqual([]);
  });

  it("drops non-string entries from a stored list", async () => {
    await db.run("INSERT INTO instance_settings (key, value) VALUES (?, ?)", [
      "disabled_integrations",
      JSON.stringify(["acme", 7, null, "demo-repo"]),
    ]);
    await loadSettings();
    expect(getSettings().disabled_integrations).toEqual(["acme", "demo-repo"]);
  });
});

describe("settings poll", () => {
  it("picks up a change written by another process after the poll interval", async () => {
    vi.useFakeTimers();
    startSettingsPoll();
    // Another worker writes straight to the table.
    await db.run("INSERT INTO instance_settings (key, value) VALUES (?, ?)", [
      "disabled_integrations",
      JSON.stringify(["acme"]),
    ]);
    expect(isIntegrationDisabled("acme")).toBe(false); // not yet
    await vi.advanceTimersByTimeAsync(config.INSTANCE_SETTINGS_POLL_SECONDS * 1000 + 50);
    // The poll's query is real I/O, which faked timers do not wait for.
    for (let i = 0; i < 50 && !isIntegrationDisabled("acme"); i++) await realSleep(20);
    expect(isIntegrationDisabled("acme")).toBe(true);
  });

  it("keeps the last good snapshot when a reload fails", async () => {
    vi.useFakeTimers();
    await saveSetting("disabled_integrations", ["acme"], "u-admin");
    startSettingsPoll();
    const spy = vi.spyOn(db, "all").mockRejectedValueOnce(new Error("db down"));
    await vi.advanceTimersByTimeAsync(config.INSTANCE_SETTINGS_POLL_SECONDS * 1000 + 50);
    expect(isIntegrationDisabled("acme")).toBe(true);
    spy.mockRestore();
  });
});
