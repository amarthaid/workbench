import { describe, it, expect, beforeEach } from "vitest";
import { db } from "../../src/db";
import { config } from "../../src/config";
import { buildJobs } from "../../src/scheduler/jobs";

const now = () => Math.floor(Date.now() / 1000);
const job = (name: string) => {
  const j = buildJobs().find((x) => x.name === name);
  if (!j) throw new Error(`no job ${name}`);
  return j;
};

beforeEach(async () => {
  await db.run("DELETE FROM pending_auth");
  await db.run("DELETE FROM oauth_auth_codes");
  await db.run("DELETE FROM oauth_refresh_tokens");
});

describe("scheduler jobs", () => {
  it("pending-auth drops every expired handshake row, whatever flow wrote it, and keeps live ones", async () => {
    const ins = (state: string, integration: string, expires: number) =>
      db.run("INSERT INTO pending_auth (state, user_id, integration, expires_at) VALUES (?, ?, ?, ?)", [state, "u1", integration, expires]);
    await ins("dead-oauth", "slack", now() - 5);
    await ins("dead-jot", "__jot_upload__", now() - 5);
    await ins("dead-otl", "__vault_otl__", now() - 5);
    await ins("live", "slack", now() + 600);
    await job("pending-auth").run();
    const left = await db.all<{ state: string }>("SELECT state FROM pending_auth");
    expect(left.map((r) => r.state)).toEqual(["live"]);
  });

  it("oauth-auth-codes and oauth-refresh-tokens drop only what has expired", async () => {
    const code = (c: string, expires: number) =>
      db.run(
        "INSERT INTO oauth_auth_codes (code, client_id, user_id, redirect_uri, code_challenge, scope, resource, expires_at) VALUES (?, 'c', 'u1', 'https://example.com/cb', 'x', 'mcp', 'r', ?)",
        [c, expires]
      );
    const tok = (h: string, expires: number) =>
      db.run("INSERT INTO oauth_refresh_tokens (token_hash, client_id, user_id, scope, expires_at, created_at) VALUES (?, 'c', 'u1', 'mcp', ?, ?)", [h, expires, now()]);
    await code("old", now() - 1);
    await code("new", now() + 60);
    await tok("old", now() - 1);
    await tok("new", now() + 60);
    await job("oauth-auth-codes").run();
    await job("oauth-refresh-tokens").run();
    expect((await db.all<{ code: string }>("SELECT code FROM oauth_auth_codes")).map((r) => r.code)).toEqual(["new"]);
    expect((await db.all<{ token_hash: string }>("SELECT token_hash FROM oauth_refresh_tokens")).map((r) => r.token_hash)).toEqual(["new"]);
  });

  it("disk sweeps are only scheduled when asked for", () => {
    const flag = config as unknown as { SCHEDULER_DISK_SWEEPS: boolean };
    const names = () => buildJobs().map((j) => j.name);
    expect(names()).toEqual(["pending-auth", "oauth-auth-codes", "oauth-refresh-tokens"]);
    flag.SCHEDULER_DISK_SWEEPS = true;
    try {
      expect(names()).toEqual(expect.arrayContaining(["workspace-files", "browser-profiles"]));
    } finally {
      flag.SCHEDULER_DISK_SWEEPS = false;
    }
  });
});
