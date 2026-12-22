/**
 * The portal Apps page reads GET /api/integrations and GET /api/connections.
 * Neither may wait on custom-app discovery or look up credentials it has no
 * row for, and a cookie app is connected by one rule everywhere: a jar with at
 * least one live cookie whose reconnect state is not dead.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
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
    if (token === "valid-jwt") return { userId: "user-ap", email: "dev@example.com" };
    throw new Error("Invalid token");
  }),
}));
// Pass-through spies: a test counts the credential lookups of one listing.
vi.mock("../src/auth/tokens", async (orig) => {
  const actual = await orig<typeof import("../src/auth/tokens")>();
  return { ...actual, getToken: vi.fn(actual.getToken) };
});
vi.mock("../src/auth/cookie", async (orig) => {
  const actual = await orig<typeof import("../src/auth/cookie")>();
  return { ...actual, hasValidCookies: vi.fn(actual.hasValidCookies), validCookieRows: vi.fn(actual.validCookieRows) };
});
// Discovery that never answers unless a test says so: a custom server that hangs.
const discovery = vi.hoisted(() => ({ discoverTools: vi.fn(() => new Promise<never>(() => {})) }));
vi.mock("../src/custom-apps/client", async (orig) => ({
  ...(await orig<typeof import("../src/custom-apps/client")>()),
  discoverTools: discovery.discoverTools,
}));
vi.mock("../src/custom-apps/auth", async (orig) => ({
  ...(await orig<typeof import("../src/custom-apps/auth")>()),
  resolveAuthHeaders: vi.fn(async () => ({})),
}));

import { applySchema } from "../src/db";
import { freshSchemaDb } from "./helpers/pg";
import { config } from "../src/config";
import { registerApiRoutes } from "../src/api/routes";
import { registry } from "../src/plugins/registry";
import { getToken, storeToken } from "../src/auth/tokens";
import { addCookieAccount, hasValidCookies, storeCookies, validCookieRows, type CookieData } from "../src/auth/cookie";
import { updateReconnectState } from "../src/auth/reconnect/state";
import { createCustomApp } from "../src/custom-apps/store";
import { invalidateIndex } from "../src/custom-apps/index";
import { setPermission } from "../src/permissions/store";
import { metaTools } from "../src/mcp/meta-tools";

const USER = "user-ap";
const auth = { authorization: "Bearer valid-jwt" };
const flag = config as unknown as { MULTI_ACCOUNT_ENABLED: boolean };
const cookieApp = {
  name: "fakecookie",
  version: "1",
  auth: { type: "cookie", loginUrl: "https://app.example.com/login", targetDomain: "app.example.com", cookieDomains: ["app.example.com"] },
};
const oauthApp = {
  name: "fakeoauth",
  version: "1",
  auth: { type: "oauth2", authorizationUrl: "https://idp.example.com/auth", tokenUrl: "https://idp.example.com/token", scopes: ["a"] },
};
const builtin = { name: "fakebuiltin", version: "1", auth: { type: "none" } };
const all = [cookieApp, oauthApp, builtin];

const now = () => Math.floor(Date.now() / 1000);
const jar = (expires: number): CookieData => ({
  domain: "app.example.com",
  cookies: [{ name: "sid", value: "v", domain: "app.example.com", path: "/", expires }],
  capturedAt: Date.now(),
});
const live = () => jar(now() + 3600);
const expired = () => jar(now() - 3600);

let adapter: DbAdapter;
let app: FastifyInstance;

beforeAll(async () => {
  adapter = await freshSchemaDb("apps_page");
  target.current = adapter;
  await applySchema(adapter, { multiAccount: true });
  vi.spyOn(registry, "getIntegration").mockImplementation(((n: string) => all.find((i) => i.name === n)) as never);
  vi.spyOn(registry, "listIntegrations").mockReturnValue(all as never);
  app = Fastify();
  await registerApiRoutes(app);
  await app.ready();
});
beforeEach(async () => {
  await adapter.run("DELETE FROM connections");
  await adapter.run("DELETE FROM custom_apps");
  await adapter.run("DELETE FROM user_permissions");
  invalidateIndex(USER);
  vi.mocked(getToken).mockClear();
  vi.mocked(hasValidCookies).mockClear();
  vi.mocked(validCookieRows).mockClear();
  discovery.discoverTools.mockClear();
  flag.MULTI_ACCOUNT_ENABLED = true;
});
afterEach(() => {
  flag.MULTI_ACCOUNT_ENABLED = false;
});
afterAll(async () => {
  target.current = null;
  await adapter.close();
});

type Conn = { name: string; connected: boolean; accounts?: number; autoReconnect?: unknown };
const connections = async (): Promise<Conn[]> =>
  (await app.inject({ method: "GET", url: "/api/connections", headers: auth })).json().connections;
const conn = async (name: string) => (await connections()).find((c) => c.name === name);
const accounts = async (name: string): Promise<Array<{ id: number; connected: boolean }>> =>
  (await app.inject({ method: "GET", url: `/api/connections/${name}/accounts`, headers: auth })).json().accounts;
type Listed = { name: string; connected: boolean; accounts?: Array<{ account: string; connected: boolean }> };
const listIntegrations = async (): Promise<Listed[]> => {
  const tool = metaTools.find((t) => t.name === "list_integrations")!;
  const out = (await (tool.handler as (ctx: { userId: string }, a: object) => Promise<{ integrations: Listed[] }>)({ userId: USER }, {}));
  return out.integrations;
};

describe("GET /api/integrations", () => {
  it("answers without waiting for a custom app's discovery; the count is unknown (null)", async () => {
    await setPermission({ userId: USER, capability: "custom_apps.create", effect: "allow", grantedBy: "u-admin" });
    const c = await createCustomApp({ userId: USER, name: "slow", baseUrl: "https://mcp.example.com/mcp", metadata: {}, clientId: "c" });
    const res = await app.inject({ method: "GET", url: "/api/integrations", headers: auth });
    expect(res.statusCode).toBe(200);
    const item = res.json().integrations.find((i: { name: string }) => i.name === `custom:${c.id}`);
    expect(item).toMatchObject({ custom: true, toolCount: null });
    // The page load started the background discovery for the next one.
    await vi.waitFor(() => expect(discovery.discoverTools).toHaveBeenCalledTimes(1));
  });
});

describe("GET /api/connections", () => {
  it("makes no credential lookups for integrations without a connection row", async () => {
    const list = await connections();
    expect(list).toEqual([
      { name: "fakecookie", connected: false, accounts: 0 },
      { name: "fakeoauth", connected: false, accounts: 0 },
      { name: "fakebuiltin", connected: true, accounts: 0 },
    ]);
    expect(getToken).not.toHaveBeenCalled();
    expect(hasValidCookies).not.toHaveBeenCalled();
    expect(validCookieRows).not.toHaveBeenCalled();
  });

  it("still looks up an integration that has a row", async () => {
    await storeToken(USER, "fakeoauth", { accessToken: "a", scopes: "" });
    expect(await conn("fakeoauth")).toEqual({ name: "fakeoauth", connected: true, accounts: 1 });
    expect(getToken).toHaveBeenCalledTimes(1);
  });
});

describe("one cookie rule: a jar is connected only while a cookie lives and reconnect is not dead", () => {
  it("an expired jar is not connected in the list, the accounts route or list_integrations", async () => {
    await storeCookies(USER, "fakecookie", expired());
    expect((await conn("fakecookie"))?.connected).toBe(false);
    expect((await accounts("fakecookie")).map((a) => a.connected)).toEqual([false]);
    expect((await listIntegrations()).find((i) => i.name === "fakecookie")?.connected).toBe(false);
  });

  it("a dead jar is not connected anywhere either", async () => {
    await storeCookies(USER, "fakecookie", live());
    await updateReconnectState(USER, "fakecookie", { deadAt: Date.now() });
    expect((await conn("fakecookie"))?.connected).toBe(false);
    expect((await accounts("fakecookie")).map((a) => a.connected)).toEqual([false]);
    expect((await listIntegrations()).find((i) => i.name === "fakecookie")?.connected).toBe(false);
  });

  it("two accounts, both expired: not connected anywhere", async () => {
    await addCookieAccount(USER, "fakecookie", expired(), { label: "One" });
    await addCookieAccount(USER, "fakecookie", expired(), { label: "Two" });
    expect(await conn("fakecookie")).toMatchObject({ connected: false, accounts: 2 });
    expect((await accounts("fakecookie")).map((a) => a.connected)).toEqual([false, false]);
    const listed = (await listIntegrations()).find((i) => i.name === "fakecookie")!;
    expect(listed.connected).toBe(false);
    expect(listed.accounts?.map((a) => a.connected)).toEqual([false, false]);
  });

  it("two accounts, one live: the integration is connected and each account reports its own state", async () => {
    const one = await addCookieAccount(USER, "fakecookie", expired(), { label: "One" });
    const two = await addCookieAccount(USER, "fakecookie", live(), { label: "Two" });
    expect(await conn("fakecookie")).toMatchObject({ connected: true, accounts: 2 });
    const byId = new Map((await accounts("fakecookie")).map((a) => [a.id, a.connected]));
    expect(byId.get(one.id)).toBe(false);
    expect(byId.get(two.id)).toBe(true);
    const listed = (await listIntegrations()).find((i) => i.name === "fakecookie")!;
    expect(listed.connected).toBe(true);
    const byAccount = new Map(listed.accounts!.map((a) => [a.account, a.connected]));
    expect(byAccount.get(one.account)).toBe(false);
    expect(byAccount.get(two.account)).toBe(true);
  });

  it("a live single jar is connected everywhere", async () => {
    await storeCookies(USER, "fakecookie", live());
    expect((await conn("fakecookie"))?.connected).toBe(true);
    expect((await accounts("fakecookie")).map((a) => a.connected)).toEqual([true]);
    expect((await listIntegrations()).find((i) => i.name === "fakecookie")?.connected).toBe(true);
  });
});
