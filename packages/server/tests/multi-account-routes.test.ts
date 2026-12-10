/** Portal-only account routes, the intent-carrying start route, and the state-keyed callback cookie. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fs from "fs";
import os from "os";
import path from "path";
import type { DbAdapter } from "../src/db-adapter";

const target = vi.hoisted(() => ({ current: null as DbAdapter | null }));
vi.mock("../src/db", async (orig) => {
  const real = await orig<typeof import("../src/db")>();
  const db = new Proxy(real.db, {
    get(fallback, key) {
      const t = target.current ?? fallback;
      const v = Reflect.get(t, key) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  return { ...real, db };
});
vi.mock("../src/auth/session", () => ({
  signSession: vi.fn(() => "signed"),
  verifySession: vi.fn(async (token: string) => {
    if (token === "valid-jwt") return { userId: "user-ma", email: "dev@example.com" };
    throw new Error("Invalid token");
  }),
}));
vi.mock("../src/auth/users", async (orig) => ({
  ...(await orig<typeof import("../src/auth/users")>()),
  verifyApiKey: vi.fn(async (key: string) => (key === "valid-api-key" ? "user-ma" : null)),
}));
vi.mock("../src/auth/oauth", async (orig) => ({
  ...(await orig<typeof import("../src/auth/oauth")>()),
  exchangeCode: vi.fn(async () => ({ access_token: "at-x", refresh_token: "rt-x", expires_in: 3600 })),
}));

import { applySchema } from "../src/db";
import { freshSchemaDb } from "./helpers/pg";
import { config } from "../src/config";
import { registerApiRoutes } from "../src/api/routes";
import { registry } from "../src/plugins/registry";
import { stopReaper, createPending, getPending } from "../src/auth/connections";
import { storeToken, listAccounts, getToken } from "../src/auth/tokens";
import { upsertSpace, updateSpaceMeta, getSpace, toolsHash } from "../src/spaces/store";
import { signAccessToken } from "../src/auth/oauth-server/tokens";
import { resetSettingsForTest, setSettingsForTest } from "../src/settings/instance-settings";

const USER = "user-ma";
const auth = { authorization: "Bearer valid-jwt" };
const flag = config as unknown as { MULTI_ACCOUNT_ENABLED: boolean };
const fakeKey = {
  name: "fakekey",
  version: "1",
  auth: { type: "apikey", headerName: "X-Key", fields: [{ key: "k", label: "Key", secret: true }] },
};
const fake = {
  name: "fakeoauth",
  version: "1",
  auth: { type: "oauth2", authorizationUrl: "https://idp.example.com/auth", tokenUrl: "https://idp.example.com/token", scopes: ["a"] },
};

let dir: string;
let adapter: DbAdapter;
let app: FastifyInstance;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-mar-"));
  adapter = await freshSchemaDb("mar");
  target.current = adapter;
  process.env.FAKEOAUTH_CLIENT_ID = "cid";
  await applySchema(adapter, { multiAccount: true });
  vi.spyOn(registry, "getIntegration").mockImplementation(((n: string) => (n === "fakeoauth" ? fake : n === "fakekey" ? fakeKey : undefined)) as never);
  vi.spyOn(registry, "listIntegrations").mockReturnValue([fake] as never);
  app = Fastify();
  await registerApiRoutes(app);
  await app.ready();
});
beforeEach(async () => {
  await adapter.run("DELETE FROM connections");
  await adapter.run("DELETE FROM pending_auth");
  flag.MULTI_ACCOUNT_ENABLED = true;
});
afterEach(() => {
  flag.MULTI_ACCOUNT_ENABLED = false;
});
afterAll(async () => {
  stopReaper();
  target.current = null;
  await adapter.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const base = "/api/connections/fakeoauth/accounts";
async function two() {
  await storeToken(USER, "fakeoauth", { accessToken: "a", scopes: "" }, { account: "work", label: "Work", remoteId: "r1" });
  await storeToken(USER, "fakeoauth", { accessToken: "b", scopes: "" }, { account: "home", label: "Home", remoteId: "r2" });
  return listAccounts(USER, "fakeoauth");
}

describe("account routes are portal-session only", () => {
  it("rejects missing auth (401), API key header (401) and an OAuth bearer (403) on every route", async () => {
    const [work] = await two();
    const oauthTok = await signAccessToken({ userId: USER, scope: "mcp", clientId: "c1" });
    const calls: [string, string, unknown?][] = [
      ["GET", base],
      ["PUT", `${base}/${work.id}/default`],
      ["PUT", `${base}/${work.id}`, { label: "x" }],
      ["DELETE", `${base}/${work.id}`],
      ["POST", "/api/auth/plugin/fakeoauth/start?intent=add"],
    ];
    for (const [method, url, payload] of calls) {
      const m = method as "GET";
      expect((await app.inject({ method: m, url, payload: payload as never })).statusCode).toBe(401);
      expect((await app.inject({ method: m, url, headers: { "x-workbench-api-key": "valid-api-key" }, payload: payload as never })).statusCode).toBe(401);
      const viaOauth = await app.inject({ method: m, url, headers: { authorization: `Bearer ${oauthTok}` }, payload: payload as never });
      expect(viaOauth.statusCode).toBe(403);
      expect(viaOauth.json().error).toBe("PORTAL_SESSION_REQUIRED");
    }
    expect(await listAccounts(USER, "fakeoauth")).toHaveLength(2);
  });
});

describe("flag on", () => {
  it("lists accounts without secrets", async () => {
    await two();
    const r = await app.inject({ method: "GET", url: base, headers: auth });
    expect(r.statusCode).toBe(200);
    expect(r.json().accounts.map((a: { account: string; isDefault: boolean }) => [a.account, a.isDefault])).toEqual([
      ["work", true],
      ["home", false],
    ]);
    expect(r.body).not.toMatch(/access_token|refresh_token|"a"|"b"/);
  });

  it("sets the default and 404s for an id that is not the person's", async () => {
    const [, home] = await two();
    expect((await app.inject({ method: "PUT", url: `${base}/${home.id}/default`, headers: auth })).statusCode).toBe(200);
    expect((await listAccounts(USER, "fakeoauth")).find((a) => a.isDefault)?.account).toBe("home");
    expect((await app.inject({ method: "PUT", url: `${base}/99999/default`, headers: auth })).statusCode).toBe(404);
  });

  it("renames: strips control characters, caps at 60, empty clears", async () => {
    const [work] = await two();
    const put = (label: unknown) => app.inject({ method: "PUT", url: `${base}/${work.id}`, headers: auth, payload: { label } as never });
    expect((await put("Team\u0007 \nA")).json().label).toBe("Team A");
    expect((await put("x".repeat(61))).statusCode).toBe(400);
    expect((await put(5)).statusCode).toBe(400);
    expect((await put("  ")).json().label).toBeNull();
    expect((await put("Mine")).statusCode).toBe(200);
    const list = await app.inject({ method: "GET", url: base, headers: auth });
    expect(list.json().accounts.find((a: { id: number }) => a.id === work.id)).toMatchObject({ label: "Mine", labelCustom: true });
  });

  it("deletes one account and promotes the last", async () => {
    const [work, home] = await two();
    expect((await app.inject({ method: "DELETE", url: `${base}/${work.id}`, headers: auth })).statusCode).toBe(200);
    const left = await listAccounts(USER, "fakeoauth");
    expect(left.map((a) => [a.id, a.isDefault])).toEqual([[home.id, true]]);
    expect((await app.inject({ method: "DELETE", url: `${base}/${work.id}`, headers: auth })).statusCode).toBe(404);
  });

  it("GET /api/connections reports the account count and the default label", async () => {
    const one = await app.inject({ method: "GET", url: "/api/connections", headers: auth });
    expect(one.json().connections[0]).toMatchObject({ name: "fakeoauth", connected: false, accounts: 0 });
    await two();
    const r = await app.inject({ method: "GET", url: "/api/connections", headers: auth });
    expect(r.json().connections[0]).toMatchObject({ name: "fakeoauth", connected: true, accounts: 2, defaultLabel: "Work" });
  });

  it("start validates the intent and carries it through the OAuth round trip", async () => {
    const [work] = await two();
    expect((await app.inject({ method: "POST", url: "/api/auth/plugin/fakeoauth/start?intent=nope", headers: auth })).statusCode).toBe(400);
    const r = await app.inject({ method: "POST", url: `/api/auth/plugin/fakeoauth/start?intent=reconnect:${work.id}`, headers: auth });
    expect(r.statusCode).toBe(200);
    const state = new URL(r.json().url).searchParams.get("state") as string;
    const row = await adapter.get<{ intent: string }>("SELECT intent FROM pending_auth WHERE state = ?", [state]);
    expect(row?.intent).toBe(`reconnect:${work.id}`);
    expect(String(r.headers["set-cookie"])).toMatch(/awb_connect_binding_s[0-9a-f]{24}=/);
    // For this release the old per-integration cookie is set too, so a worker that
    // has not been updated yet can finish the flow.
    expect(String(r.headers["set-cookie"])).toContain("awb_connect_binding_fakeoauth=");
  });
});

describe("two concurrent connects of one integration", () => {
  it("each callback finds its own state-keyed binding cookie and completes its own link", async () => {
    const linkA = await createPending({ userId: USER, integration: "fakeoauth", type: "oauth2", ttlSeconds: 600 });
    const linkB = await createPending({ userId: USER, integration: "fakeoauth", type: "oauth2", ttlSeconds: 600 });
    const startA = await app.inject({ method: "POST", url: "/api/auth/plugin/fakeoauth/start?intent=add", headers: auth });
    const startB = await app.inject({ method: "POST", url: "/api/auth/plugin/fakeoauth/start?intent=add", headers: auth });
    const cookieOf = (r: { headers: Record<string, unknown> }) => String(r.headers["set-cookie"]).split(";")[0];
    const stateOf = (r: { json(): { url: string } }) => new URL(r.json().url).searchParams.get("state") as string;
    // Tie each state to its link, as the redeem route does.
    await adapter.run("UPDATE pending_auth SET connect_id = ? WHERE state = ?", [linkA.connectionId, stateOf(startA)]);
    await adapter.run("UPDATE pending_auth SET connect_id = ? WHERE state = ?", [linkB.connectionId, stateOf(startB)]);
    // The browser holds both cookies at once.
    const both = `${cookieOf(startA)}; ${cookieOf(startB)}`;
    const a = await app.inject({ method: "GET", url: `/api/auth/plugin/fakeoauth/callback?code=c&state=${stateOf(startA)}`, headers: { cookie: both } });
    const b = await app.inject({ method: "GET", url: `/api/auth/plugin/fakeoauth/callback?code=c&state=${stateOf(startB)}`, headers: { cookie: both } });
    expect(a.headers.location).toContain("status=ok");
    expect(b.headers.location).toContain("status=ok");
    expect(a.headers.location).toMatch(/account=[^&]+&existing=0/);
    expect((await getPending(linkA.connectionId))?.status).toBe("CONNECTED");
    expect((await getPending(linkB.connectionId))?.status).toBe("CONNECTED");
    expect((await getPending(linkA.connectionId))?.account).toBeTruthy();
  });

  it("a callback without any binding cookie still fails", async () => {
    const start = await app.inject({ method: "POST", url: "/api/auth/plugin/fakeoauth/start?intent=add", headers: auth });
    const state = new URL(start.json().url).searchParams.get("state") as string;
    const r = await app.inject({ method: "GET", url: `/api/auth/plugin/fakeoauth/callback?code=c&state=${state}` });
    expect(r.headers.location).toContain("status=failed");
  });
});

describe("flag off", () => {
  beforeEach(() => {
    flag.MULTI_ACCOUNT_ENABLED = false;
  });

  it("management routes and start are 404; the list shows the one row", async () => {
    const id = await storeToken(USER, "fakeoauth", { accessToken: "a", scopes: "" });
    expect((await app.inject({ method: "GET", url: base, headers: auth })).json().accounts).toHaveLength(1);
    for (const [method, url, payload] of [
      ["PUT", `${base}/${id}/default`, undefined],
      ["PUT", `${base}/${id}`, { label: "x" }],
      ["DELETE", `${base}/${id}`, undefined],
      ["POST", "/api/auth/plugin/fakeoauth/start?intent=add", undefined],
    ] as const) {
      expect((await app.inject({ method, url, headers: auth, payload: payload as never })).statusCode).toBe(404);
    }
    expect(await listAccounts(USER, "fakeoauth")).toHaveLength(1);
  });

  it("GET /api/connections only adds the count", async () => {
    await storeToken(USER, "fakeoauth", { accessToken: "a", scopes: "" });
    const c = (await app.inject({ method: "GET", url: "/api/connections", headers: auth })).json().connections[0];
    expect(c).toEqual({ name: "fakeoauth", connected: true, accounts: 1 });
  });
});

describe("GET /api/auth/me", () => {
  it("reports whether multiple accounts are on", async () => {
    await adapter.run("INSERT INTO users (id, email) VALUES (?, ?) ON CONFLICT DO NOTHING", [USER, "dev@example.com"]);
    flag.MULTI_ACCOUNT_ENABLED = true;
    expect((await app.inject({ method: "GET", url: "/api/auth/me", headers: auth })).json().multiAccountEnabled).toBe(true);
    flag.MULTI_ACCOUNT_ENABLED = false;
    expect((await app.inject({ method: "GET", url: "/api/auth/me", headers: auth })).json().multiAccountEnabled).toBe(false);
  });

  it("reports the admin's session transfer setting, off by default", async () => {
    await adapter.run("INSERT INTO users (id, email) VALUES (?, ?) ON CONFLICT DO NOTHING", [USER, "dev@example.com"]);
    resetSettingsForTest();
    expect((await app.inject({ method: "GET", url: "/api/auth/me", headers: auth })).json().sessionTransferEnabled).toBe(false);
    setSettingsForTest({ session_transfer_enabled: true });
    expect((await app.inject({ method: "GET", url: "/api/auth/me", headers: auth })).json().sessionTransferEnabled).toBe(true);
    resetSettingsForTest();
  });
});

describe("agent credentials cannot disturb several accounts", () => {
  const apiKey = { "x-workbench-api-key": "valid-api-key" };

  it("an API key cannot disconnect when there are two accounts: 403, and the default does not move", async () => {
    await two();
    const r = await app.inject({ method: "DELETE", url: "/api/connections/fakeoauth", headers: apiKey });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe("PORTAL_SESSION_REQUIRED");
    const list = await listAccounts(USER, "fakeoauth");
    expect(list.map((a) => [a.account, a.isDefault])).toEqual([["work", true], ["home", false]]);
    // The portal session still can.
    expect((await app.inject({ method: "DELETE", url: "/api/connections/fakeoauth", headers: auth })).statusCode).toBe(200);
  });

  it("with one account an API key disconnects exactly as before", async () => {
    await storeToken(USER, "fakeoauth", { accessToken: "a", scopes: "" });
    expect((await app.inject({ method: "DELETE", url: "/api/connections/fakeoauth", headers: apiKey })).statusCode).toBe(200);
    expect(await listAccounts(USER, "fakeoauth")).toHaveLength(0);
  });

  it("flag off: an API key disconnects as before, and removes only the default row if several linger", async () => {
    await two();
    flag.MULTI_ACCOUNT_ENABLED = false;
    expect((await app.inject({ method: "DELETE", url: "/api/connections/fakeoauth", headers: apiKey })).statusCode).toBe(200);
    expect((await listAccounts(USER, "fakeoauth")).map((a) => a.account)).toEqual(["home"]);
  });

  it("an API key cannot overwrite the default's key through apikey connect when there are two accounts", async () => {
    await storeToken(USER, "fakekey", { accessToken: "k1", scopes: "" }, { account: "a", label: "A" });
    await storeToken(USER, "fakekey", { accessToken: "k2", scopes: "" }, { account: "b", label: "B" });
    const r = await app.inject({ method: "POST", url: "/api/auth/apikey/fakekey", headers: apiKey, payload: { values: { k: "stolen" } } });
    expect(r.statusCode).toBe(403);
    expect((await getToken(USER, "fakekey"))?.accessToken).toBe("k1");
  });

  it("re-keying a pinned account in place pauses the delegated Spaces pinned to it", async () => {
    const id = await storeToken(USER, "fakekey", { accessToken: "k1", scopes: "" });
    await adapter.run("INSERT INTO users (id, email) VALUES (?, ?) ON CONFLICT DO NOTHING", [USER, "dev@example.com"]);
    await upsertSpace({ name: "keyed", ownerId: USER, title: "T", tools: ["x_tool"], visibility: "org" });
    const hash = toolsHash(["x_tool"]);
    await updateSpaceMeta("keyed", USER, {
      accessMode: "owner",
      confirmDelegation: true,
      expectedToolsHash: hash,
      delegateAccounts: { fakekey: { connectionId: id, remoteId: null } },
    });
    expect((await getSpace("keyed"))!.delegateState).toBe("pinned");
    const r = await app.inject({ method: "POST", url: "/api/auth/apikey/fakekey", headers: auth, payload: { values: { k: "rotated" } } });
    expect(r.statusCode).toBe(200);
    expect((await getSpace("keyed"))!.delegateState).toBe("paused");
  });
});

describe("a flow started by an older worker still completes here", () => {
  it("the callback accepts the old per-integration cookie alone", async () => {
    const start = await app.inject({ method: "POST", url: "/api/auth/plugin/fakeoauth/start?intent=add", headers: auth });
    const state = new URL(start.json().url).searchParams.get("state") as string;
    const legacy = String(start.headers["set-cookie"]).split(",").map((c) => c.trim()).find((c) => c.startsWith("awb_connect_binding_fakeoauth="));
    expect(legacy).toBeTruthy();
    const r = await app.inject({
      method: "GET",
      url: `/api/auth/plugin/fakeoauth/callback?code=c&state=${state}`,
      headers: { cookie: (legacy as string).split(";")[0] },
    });
    expect(r.headers.location).toContain("status=ok");
  });
});
