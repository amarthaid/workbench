/**
 * Spaces with multiple accounts per integration: the viewer's default, the
 * owner's pin for delegated Spaces, pausing, backfill, the gates and `runsAs`.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import type { DbAdapter } from "../../src/db-adapter";

let tmp: string;
vi.mock("../../src/spaces/dir", () => ({ spacesRoot: () => tmp }));
const target = vi.hoisted(() => ({ current: null as DbAdapter | null }));
vi.mock("../../src/db", async (orig) => {
  const real = await orig<typeof import("../../src/db")>();
  const db = new Proxy(real.db, {
    get(fallback, key) {
      const t = target.current ?? fallback;
      const v = Reflect.get(t, key) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  return { ...real, db };
});

import { applySchema, db } from "../../src/db";
import { freshSchemaDb } from "../helpers/pg";
import { config } from "../../src/config";
import { installAuditContext } from "../../src/audit/context";
import { signSession } from "../../src/auth/session";
import { registerSpaceApiRoutes } from "../../src/spaces/api";
import { getSpace, setShares, toolsHash, updateSpaceMeta, upsertSpace } from "../../src/spaces/store";
import { setPermission } from "../../src/permissions/store";
import { storeToken, listAccounts, setDefaultAccount, deleteToken, renameAccountLabel } from "../../src/auth/tokens";
import { registry } from "../../src/plugins/registry";
import { _resetRateLimitForTest } from "../../src/spaces/rate-limit";
import { backfillDelegationPins, pauseSpacesPinnedTo, wireAccountPauses } from "../../src/spaces/pins";
import { addAccount } from "../../src/auth/tokens";
import { onAccountTenantMismatch } from "../../src/auth/plugin-oauth";
import { resetSpacesDb, seedUser, writeSpaceFiles } from "./helpers";

const flag = config as unknown as { MULTI_ACCOUNT_ENABLED: boolean };
const echo = async (ctx: unknown, args: unknown) => ({ token: await (ctx as { getToken(): Promise<string> }).getToken(), args });
const tool = (name: string, effect: "read" | "write" | "destructive") => ({
  name,
  description: name,
  integration: "acmew",
  effect,
  inputSchema: z.object({ account: z.string().optional() }),
  handler: echo,
});
registry.register({
  integration: {
    name: "acmew",
    version: "1",
    displayName: "Acme Work",
    auth: { type: "oauth2", authorizationUrl: "https://a.example.com/a", tokenUrl: "https://a.example.com/t", scopes: [] },
  } as never,
  tools: [tool("acmew_read", "read"), tool("acmew_write", "write"), tool("acmew_delete", "destructive")],
  dir: "/x",
});
const TOOLS = ["acmew_read", "acmew_write", "acmew_delete"];

let dir: string;
let adapter: DbAdapter;
let app: FastifyInstance;
const tokens: Record<string, string> = {};
const as = (u: string) => ({ authorization: `Bearer ${tokens[u]}` });
const call = (u: string, body: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/api/spaces/s1/call", headers: as(u), payload: body });
const detail = async (u: string) => (await app.inject({ method: "GET", url: "/api/spaces/s1", headers: as(u) })).json();
const sharing = (u: string, payload: Record<string, unknown>) =>
  app.inject({ method: "PATCH", url: "/api/spaces/s1/sharing", headers: as(u), payload });
const enable = async () => sharing("u1", { delegate_access: true, tools_hash: toolsHash((await getSpace("s1"))!.tools) });
const add = (user: string, account: string, label: string, extra: { remoteId?: string; token?: string } = {}) =>
  storeToken(user, "acmew", { accessToken: extra.token ?? `tok-${user}-${account}`, scopes: "" }, { account, label, remoteId: extra.remoteId ?? `r-${user}-${account}` });
const setDefault = async (user: string, account: string) =>
  setDefaultAccount(user, "acmew", (await listAccounts(user, "acmew")).find((a) => a.account === account)!.id);
const clearDefaults = (user: string) => adapter.run("UPDATE connections SET is_default = ? WHERE user_id = ?", [false, user]);
async function consent(user: string) {
  const consent_hash = (await detail(user)).consent_hash;
  return app.inject({ method: "POST", url: "/api/spaces/s1/consent", headers: as(user), payload: { consent_hash } });
}
const pinsOf = async () => (await getSpace("s1"))!.delegateAccounts;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-spacc-"));
  adapter = await freshSchemaDb("spacc");
  target.current = adapter;
  await applySchema(adapter, { multiAccount: true });
  wireAccountPauses();
});
afterAll(async () => {
  target.current = null;
  await adapter.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spaces-acc-"));
  flag.MULTI_ACCOUNT_ENABLED = true;
  // These tests drive raw delegated calls; the default now requires actions.
  config.SPACES_DELEGATED_RAW_CALLS = true;
  await resetSpacesDb();
  _resetRateLimitForTest();
  for (const [id, email] of [["u1", "dev@example.com"], ["u2", "qa@example.com"]]) {
    await seedUser(id, email);
    tokens[id] = await signSession({ userId: id, email });
  }
  await setPermission({ userId: "u1", capability: "spaces.delegate_access", effect: "allow", grantedBy: "admin" });
  await upsertSpace({ name: "s1", ownerId: "u1", title: "T", tools: TOOLS, visibility: "users" });
  await setShares("s1", "u1", ["QA@example.com"]);
  writeSpaceFiles(tmp, "s1", { "index.html": "x" });
  app = Fastify();
  installAuditContext(app);
  await registerSpaceApiRoutes(app);
  await app.ready();
});
afterEach(async () => {
  flag.MULTI_ACCOUNT_ENABLED = false;
  config.SPACES_DELEGATED_RAW_CALLS = false;
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("viewer mode", () => {
  it("refuses a page-supplied top-level account; args.account is the tool's own argument", async () => {
    await add("u2", "work", "Work");
    await consent("u2");
    const refused = await call("u2", { tool: "acmew_read", account: "work" });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().code).toBe("ACCOUNT_NOT_ALLOWED");
    const own = await call("u2", { tool: "acmew_read", args: { account: "mine" } });
    expect(own.statusCode).toBe(200);
    expect(own.json().result.args).toEqual({ account: "mine" });
  });

  it("flag off: a top-level account is not refused and nothing changes", async () => {
    await add("u2", "work", "Work");
    await consent("u2");
    flag.MULTI_ACCOUNT_ENABLED = false;
    const r = await call("u2", { tool: "acmew_read", account: "work" });
    expect(r.statusCode).toBe(200);
  });

  it("runs reads and writes as the viewer's default account, and follows a change of default", async () => {
    await add("u2", "work", "Work");
    await add("u2", "home", "Home");
    await consent("u2");
    for (const t of ["acmew_read", "acmew_write"]) {
      expect((await call("u2", { tool: t })).json().result.token).toBe("tok-u2-work");
    }
    await setDefault("u2", "home");
    for (const t of ["acmew_read", "acmew_write"]) {
      expect((await call("u2", { tool: t })).json().result.token).toBe("tok-u2-home");
    }
  });

  it("two or more accounts and no default: held with a generic message, no aliases", async () => {
    await add("u2", "work", "Work");
    await add("u2", "home", "Home");
    await consent("u2");
    await clearDefaults("u2");
    const r = await call("u2", { tool: "acmew_read" });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: "ACCOUNT_REQUIRED", message: "Choose a default account in Settings." });
    expect(r.body).not.toMatch(/work|home|Work|Home/);
  });

  it("a connected account that is not the default does not count as connected", async () => {
    await add("u2", "work", "Work");
    await add("u2", "home", "Home");
    // Both accounts hold credentials, but with no default none of them is "the" connection.
    await clearDefaults("u2");
    const tools = (await detail("u2")).tools as Array<{ connected: boolean }>;
    expect(tools.every((t) => t.connected === false)).toBe(true);
    expect((await consent("u2")).statusCode).toBe(409);
  });
});

describe("delegated pin", () => {
  it("is created when delegation is enabled, from the owner's default, and refuses an ambiguous owner", async () => {
    await add("u1", "work", "Work");
    await add("u1", "home", "Home");
    await clearDefaults("u1");
    const refused = await enable();
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe("ACCOUNT_REQUIRED");
    expect((await getSpace("s1"))!.accessMode).toBe("viewer");
    await setDefault("u1", "home");
    expect((await enable()).statusCode).toBe(200);
    const home = (await listAccounts("u1", "acmew")).find((a) => a.account === "home")!;
    expect(await pinsOf()).toEqual({ acmew: { connectionId: home.id, remoteId: "r-u1-home" } });
  });

  it("an owner with one account is pinned to it", async () => {
    await add("u1", "only", "Only");
    expect((await enable()).statusCode).toBe(200);
    expect(Object.keys((await pinsOf())!)).toEqual(["acmew"]);
  });

  it("delegated calls use the pin even after the owner changes their default", async () => {
    await add("u1", "work", "Work");
    await add("u1", "home", "Home");
    await enable();
    expect((await consent("u2")).statusCode).toBe(200);
    expect((await call("u2", { tool: "acmew_write" })).json().result.token).toBe("tok-u1-work");
    await setDefault("u1", "home");
    expect((await call("u2", { tool: "acmew_write" })).json().result.token).toBe("tok-u1-work");
    expect(await pinsOf()).toMatchObject({ acmew: { remoteId: "r-u1-work" } });
  });

  it("the viewer's consent is not re-asked by the pin", async () => {
    await add("u1", "work", "Work");
    await enable();
    await consent("u2");
    const before = (await detail("u2")).consent_hash;
    await add("u1", "home", "Home");
    await setDefault("u1", "home");
    expect((await detail("u2")).consent_hash).toBe(before);
    expect((await detail("u2")).consented).toBe(true);
  });

  it("the pinned connection removed: paused for viewers and the owner, and a re-confirm re-pins", async () => {
    await add("u1", "work", "Work");
    await add("u1", "home", "Home");
    await enable();
    await consent("u2");
    const work = (await listAccounts("u1", "acmew")).find((a) => a.account === "work")!;
    await deleteToken("u1", "acmew", { connectionId: work.id });
    const r = await call("u2", { tool: "acmew_read" });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toMatchObject({ code: "DELEGATION_OFF", reason: "account_changed" });
    expect((await detail("u2")).delegation_suspended).toBe(true);
    expect((await detail("u1")).delegation_suspended).toBe(true);
    // The owner confirms again: the pin follows their (now only) account.
    expect((await enable()).statusCode).toBe(200);
    expect((await detail("u1")).delegation_suspended).toBe(false);
    expect((await call("u2", { tool: "acmew_read" })).json().result.token).toBe("tok-u1-home");
  });

  it("the pinned account coming back as another identity pauses the Space", async () => {
    await add("u1", "work", "Work");
    await enable();
    await consent("u2");
    await adapter.run("UPDATE connections SET remote_id = 'someone-else' WHERE user_id = 'u1'");
    expect((await call("u2", { tool: "acmew_read" })).json()).toMatchObject({ code: "DELEGATION_OFF", reason: "account_changed" });
  });

  it("a refused or unverifiable reconnect pauses every Space pinned to that connection, audited", async () => {
    await add("u1", "work", "Work");
    await enable();
    await consent("u2");
    const work = (await listAccounts("u1", "acmew"))[0];
    await onAccountTenantMismatch({ userId: "u1", integration: "acmew", connectionId: work.id, expected: "a", got: "b" });
    expect((await call("u2", { tool: "acmew_read" })).json()).toMatchObject({ code: "DELEGATION_OFF", reason: "account_changed" });
    const rows = await adapter.all<{ tool: string; action: string }>("SELECT tool, action FROM audit_log WHERE action = 'SPACE_DELEGATION_OFF'");
    expect(rows.some((r) => r.tool.includes("paused"))).toBe(true);
    // A second pause finds nothing pinned.
    expect(await pauseSpacesPinnedTo("u1", "acmew", work.id, "again")).toEqual([]);
  });

  it("a pause survives a restart: the backfill never re-pins a paused Space, and only the owner's confirm resumes it", async () => {
    await add("u1", "work", "Work");
    await enable();
    await consent("u2");
    const work = (await listAccounts("u1", "acmew"))[0];
    await pauseSpacesPinnedTo("u1", "acmew", work.id, "test");
    expect((await getSpace("s1"))!.delegateState).toBe("paused");
    // "Restart": the startup backfill runs again.
    expect(await backfillDelegationPins()).toEqual({ spaces: 0, pinned: 0 });
    expect((await getSpace("s1"))!.delegateState).toBe("paused");
    expect((await call("u2", { tool: "acmew_read" })).json()).toMatchObject({ code: "DELEGATION_OFF", reason: "account_changed" });
    // The owner confirms in the portal: re-pinned, resumed.
    expect((await enable()).statusCode).toBe(200);
    expect((await getSpace("s1"))!.delegateState).toBe("pinned");
    expect((await call("u2", { tool: "acmew_read" })).json().result.token).toBe("tok-u1-work");
  });

  it("a pin created without an identity pauses once an identity appears on the row", async () => {
    await storeToken("u1", "acmew", { accessToken: "tok-u1-work", scopes: "" }, { account: "work", label: "Work" });
    await enable();
    await consent("u2");
    expect((await call("u2", { tool: "acmew_read" })).statusCode).toBe(200);
    await adapter.run("UPDATE connections SET remote_id = 'learned-later' WHERE user_id = 'u1'");
    expect((await call("u2", { tool: "acmew_read" })).json()).toMatchObject({ code: "DELEGATION_OFF", reason: "account_changed" });
  });

  it("flag off: enabling stores no pin and calls behave as before", async () => {
    await add("u1", "work", "Work");
    flag.MULTI_ACCOUNT_ENABLED = false;
    expect((await enable()).statusCode).toBe(200);
    expect(await pinsOf()).toBeFalsy();
    await consent("u2");
    expect((await call("u2", { tool: "acmew_read" })).json().result.token).toBe("tok-u1-work");
  });
});

describe("backfill", () => {
  async function delegatedWithoutPin() {
    await add("u1", "work", "Work");
    const r = await updateSpaceMeta("s1", "u1", { accessMode: "owner", confirmDelegation: true, expectedToolsHash: toolsHash(TOOLS) });
    expect(r).toBeTruthy();
  }

  it("pins delegated Spaces that have no pin, once", async () => {
    await delegatedWithoutPin();
    expect(await pinsOf()).toBeFalsy();
    expect(await backfillDelegationPins()).toEqual({ spaces: 1, pinned: 1 });
    expect(await pinsOf()).toMatchObject({ acmew: { remoteId: "r-u1-work" } });
    expect(await backfillDelegationPins()).toEqual({ spaces: 0, pinned: 0 });
  });

  it("does nothing with the flag off", async () => {
    await delegatedWithoutPin();
    flag.MULTI_ACCOUNT_ENABLED = false;
    expect(await backfillDelegationPins()).toEqual({ spaces: 0, pinned: 0 });
    expect(await pinsOf()).toBeFalsy();
  });

  it("leaves an ambiguous owner unpinned, which pauses the Space", async () => {
    await delegatedWithoutPin();
    await add("u1", "home", "Home");
    await clearDefaults("u1");
    expect(await backfillDelegationPins()).toEqual({ spaces: 0, pinned: 0 });
    await consent("u2");
    expect((await call("u2", { tool: "acmew_read" })).json()).toMatchObject({ code: "DELEGATION_OFF", reason: "account_changed" });
  });
});

describe("gates evaluate the pinned row", () => {
  it("a delegated Space is connected through its pin, whatever the owner's default says", async () => {
    await add("u1", "work", "Work");
    await add("u1", "home", "Home");
    await enable();
    await consent("u2");
    // No default for the owner now: the default-row reading would say "not connected".
    await clearDefaults("u1");
    expect((await detail("u2")).delegation_off).toBeNull();
    expect((await detail("u2")).tools.every((t: { connected: boolean }) => t.connected)).toBe(true);
    expect((await call("u2", { tool: "acmew_read" })).json().result.token).toBe("tok-u1-work");
  });

  it("a Space with no owner account at all is held at the owner gate", async () => {
    await add("u1", "work", "Work");
    await enable();
    await consent("u2");
    await adapter.run("DELETE FROM connections WHERE user_id = 'u1'");
    // The pinned connection is gone: that is a pause, not a quiet fallback.
    expect((await call("u2", { tool: "acmew_read" })).json()).toMatchObject({ code: "DELEGATION_OFF" });
  });
});

describe("runsAs", () => {
  it("viewer mode: the viewer's default label, only with two or more accounts", async () => {
    await add("u2", "only", "Only");
    expect(await detail("u2")).not.toHaveProperty("runsAs");
    await add("u2", "home", "Home");
    expect((await detail("u2")).runsAs).toEqual([{ integration: "acmew", integrationName: "Acme Work", label: "Only" }]);
  });

  it("delegated: a label the owner never typed is withheld from viewers (null), a typed one is shown", async () => {
    await add("u1", "only", "owner@example.com", { remoteId: "secret-remote-id" });
    await enable();
    expect(await detail("u2")).not.toHaveProperty("runsAs");
    await add("u1", "home", "Home", { remoteId: "owner2@example.com" });
    const seen = await detail("u2");
    // Provider-derived label: a viewer never sees it.
    expect(seen.runsAs).toEqual([{ integration: "acmew", integrationName: "Acme Work", label: null }]);
    expect(JSON.stringify(seen)).not.toMatch(/owner@example\.com|owner2@example\.com|secret-remote-id|tok-u1/);
    // The owner sees what is pinned, with the label as stored.
    expect((await detail("u1")).delegatedAs).toEqual([{ integration: "acmew", integrationName: "Acme Work", label: "owner@example.com" }]);
    // Once the owner names it in the portal the name is shared.
    const only = (await listAccounts("u1", "acmew")).find((a) => a.account === "only")!;
    await renameAccountLabel("u1", "acmew", only.id, "Team workspace");
    expect((await detail("u2")).runsAs).toEqual([{ integration: "acmew", integrationName: "Acme Work", label: "Team workspace" }]);
    expect((await detail("u1")).delegatedAs).toEqual([{ integration: "acmew", integrationName: "Acme Work", label: "Team workspace" }]);
  });

  it("re-adding an account's identity never replaces a label the owner typed (no email reaches viewers)", async () => {
    await add("u1", "only", "Only", { remoteId: "r-stable" });
    await add("u1", "home", "Home");
    const only = (await listAccounts("u1", "acmew")).find((a) => a.account === "only")!;
    await renameAccountLabel("u1", "acmew", only.id, "Team workspace");
    await enable();
    const again = await addAccount("u1", "acmew", { accessToken: "tok-new", scopes: "" }, { remoteId: "r-stable", label: "owner@example.com" });
    expect(again.existing).toBe(true);
    const row = (await listAccounts("u1", "acmew")).find((a) => a.id === only.id)!;
    expect(row).toMatchObject({ label: "Team workspace", labelCustom: true });
    const seen = await detail("u2");
    expect(seen.runsAs).toEqual([{ integration: "acmew", integrationName: "Acme Work", label: "Team workspace" }]);
    expect(JSON.stringify(seen)).not.toContain("owner@example.com");
  });

  it("viewer mode: a person's own accounts show whatever their label is", async () => {
    await add("u2", "work", "me@example.com");
    await add("u2", "home", "Home");
    expect((await detail("u2")).runsAs).toEqual([{ integration: "acmew", integrationName: "Acme Work", label: "me@example.com" }]);
  });

  it("the Ask first prompt carries it for its integration", async () => {
    await add("u2", "work", "Work");
    await add("u2", "home", "Home");
    await consent("u2");
    const r = await call("u2", { tool: "acmew_delete" });
    expect(r.statusCode).toBe(428);
    expect(r.json().runsAs).toEqual([{ integration: "acmew", integrationName: "Acme Work", label: "Work" }]);
  });

  it("flag off: never present", async () => {
    await add("u2", "work", "Work");
    await add("u2", "home", "Home");
    flag.MULTI_ACCOUNT_ENABLED = false;
    expect(await detail("u2")).not.toHaveProperty("runsAs");
  });
});
