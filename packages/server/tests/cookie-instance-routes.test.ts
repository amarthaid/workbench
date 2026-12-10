/**
 * Who may choose where a cookie session goes. An agent credential (API key,
 * OAuth bearer) may start a plain reconnect but never name an instance URL,
 * never commit a capture that points a row at another origin, and never
 * export a session held for a non-default host. In both flag states and
 * whatever the account count.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fs from "fs";
import os from "os";
import path from "path";
import type { CookieConfig } from "@a-workbench/shared";
import type { DbAdapter } from "../src/db-adapter";

const h = vi.hoisted(() => ({ navigated: [] as string[] }));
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
    if (token === "valid-jwt") return { userId: "user-ci", email: "dev@example.com" };
    if (token === "valid-jwt-b") return { userId: "user-ci-b", email: "other@example.com" };
    throw new Error("Invalid token");
  }),
}));
vi.mock("../src/auth/users", async (orig) => ({
  ...(await orig<typeof import("../src/auth/users")>()),
  verifyApiKey: vi.fn(async (key: string) => (key === "valid-api-key" ? "user-ci" : null)),
}));
vi.mock("../src/auth/browser-session", async (orig) => ({
  ...(await orig<typeof import("../src/auth/browser-session")>()),
  defaultTab: vi.fn(async () => ({ id: "T0", cdp: { send: vi.fn() } })),
  navigate: vi.fn(async (_s: unknown, url: string) => {
    h.navigated.push(url);
    return { url, title: "" };
  }),
  liveTabUrl: vi.fn(async () => null),
  captureLiveCookies: vi.fn(async (_u: string, domain: string) => ({
    domain,
    cookies: [{ name: "sid", value: `tok@${domain}`, domain, path: "/", expires: 9999999999 }],
    capturedAt: 1,
  })),
}));

import { applySchema } from "../src/db";
import { freshSchemaDb } from "./helpers/pg";
import { config } from "../src/config";
import { registerApiRoutes } from "../src/api/routes";
import { registry } from "../src/plugins/registry";
import { stopReaper } from "../src/auth/connections";
import { getConnectionConfig, listAccounts } from "../src/auth/tokens";
import { storeCookies, addCookieAccount, getCookies } from "../src/auth/cookie";
import { getReconnectState, updateReconnectState } from "../src/auth/reconnect/state";
import { markConnectEnded } from "../src/auth/reconnect/connect-lock";
import { __deps as instanceDeps } from "../src/auth/cookie-instance";
import { signAccessToken } from "../src/auth/oauth-server/tokens";

const USER = "user-ci";
const I = "grafana";
const PROD = "https://grafana.example.com";
const EVIL = "https://evil.example.org";
const portal = { authorization: "Bearer valid-jwt" };
const apiKey = { "x-workbench-api-key": "valid-api-key" };
const flag = config as unknown as { MULTI_ACCOUNT_ENABLED: boolean };
const auth: CookieConfig = {
  type: "cookie",
  loginUrl: `${PROD}/login`,
  targetDomain: "grafana.example.com",
  cookieDomains: ["grafana.example.com"],
  session: { probe: { path: "/api/user", alive: [200] }, dead: { status: [401] } },
  reconnect: { steps: [{ goto: "loginUrl" }] },
  instance: { label: "Grafana URL", default: PROD },
};
// A second recipe app with no instance, for ids that belong to another integration.
const I2 = "acme-sso";
const auth2: CookieConfig = {
  type: "cookie",
  loginUrl: "https://acme.example.com/login",
  targetDomain: "acme.example.com",
  cookieDomains: ["acme.example.com"],
  reconnect: { steps: [{ goto: "loginUrl" }] },
};
const USER_B = "user-ci-b";
const portalB = { authorization: "Bearer valid-jwt-b" };
const jar = (v: string, domain: string) => ({
  domain,
  cookies: [{ name: "sid", value: v, domain, path: "/", expires: 9999999999 }],
  capturedAt: 1,
});

let dir: string;
let adapter: DbAdapter;
let app: FastifyInstance;
const realLookup = instanceDeps.lookupAll;
const realBlocked = instanceDeps.isBlockedRequest;

async function fresh(multi: boolean) {
  await adapter.exec("DROP TABLE IF EXISTS connections");
  await applySchema(adapter, { multiAccount: multi });
  flag.MULTI_ACCOUNT_ENABLED = multi;
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-cir-"));
  adapter = await freshSchemaDb("cir");
  target.current = adapter;
  await applySchema(adapter, { multiAccount: false });
  vi.spyOn(registry, "getIntegration").mockImplementation(((n: string) =>
    n === I ? { name: I, version: "1", auth } : n === I2 ? { name: I2, version: "1", auth: auth2 } : undefined) as never);
  app = Fastify();
  await registerApiRoutes(app);
  await app.ready();
});
beforeEach(() => {
  h.navigated.length = 0;
  instanceDeps.lookupAll = async () => ["93.184.215.14"];
  instanceDeps.isBlockedRequest = async () => false;
  markConnectEnded(USER);
});
afterEach(() => {
  flag.MULTI_ACCOUNT_ENABLED = false;
  instanceDeps.lookupAll = realLookup;
  instanceDeps.isBlockedRequest = realBlocked;
});
afterAll(async () => {
  stopReaper();
  target.current = null;
  await adapter.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const start = (headers: Record<string, string>, instanceUrl?: string, intent?: string) => {
  const q = new URLSearchParams();
  if (instanceUrl) q.set("instanceUrl", instanceUrl);
  if (intent) q.set("intent", intent);
  const qs = q.toString() ? `?${q}` : "";
  return intent
    ? app.inject({ method: "POST", url: `/api/auth/plugin/${I}/start${qs}`, headers })
    : app.inject({ method: "GET", url: `/api/auth/${I}${qs}`, headers });
};
const capture = (headers: Record<string, string>) => app.inject({ method: "POST", url: `/api/auth/cookie/${I}/capture`, headers });
const instanceOf = async () => {
  const cfg = await getConnectionConfig(USER, I);
  return cfg ? (JSON.parse(cfg) as { instanceUrl?: string }).instanceUrl : undefined;
};

describe("connect start: an instance URL needs a portal session", () => {
  const cases: Array<[string, () => Promise<void>]> = [
    ["flag off, no row", () => fresh(false)],
    [
      "flag off, one row",
      async () => {
        await fresh(false);
        await storeCookies(USER, I, jar("tok", "grafana.example.com"));
      },
    ],
    ["flag on, no account", () => fresh(true)],
    [
      "flag on, one account",
      async () => {
        await fresh(true);
        await addCookieAccount(USER, I, jar("tok", "grafana.example.com"), { instanceUrl: PROD, label: "grafana.example.com" });
      },
    ],
  ];
  for (const [name, setup] of cases) {
    it(`${name}: an API key gets 403 (an OAuth bearer is refused too) and nothing opens; the portal may`, async () => {
      await setup();
      const oauthTok = await signAccessToken({ userId: USER, scope: "mcp", clientId: "c1" });
      const r = await start(apiKey, EVIL);
      expect(r.statusCode).toBe(403);
      expect(r.json().error).toBe("PORTAL_SESSION_REQUIRED");
      // This route does not take an OAuth bearer at all.
      expect([401, 403]).toContain((await start({ authorization: `Bearer ${oauthTok}` }, EVIL)).statusCode);
      expect(h.navigated).toEqual([]);
      const ok = await start(portal, EVIL);
      expect(ok.statusCode).toBe(200);
      expect(h.navigated).toEqual([`${EVIL}/login`]);
    });
  }

  it("an agent may still start a plain reconnect of the existing row (no instance URL)", async () => {
    await fresh(false);
    await storeCookies(USER, I, jar("tok", "grafana.example.com"));
    const r = await start(apiKey);
    expect(r.statusCode).toBe(200);
    expect(h.navigated).toEqual([`${PROD}/login`]);
    const cap = await capture(apiKey);
    expect(cap.statusCode).toBe(200);
    expect((await getCookies(USER, I))!.cookies[0].value).toBe("tok@grafana.example.com");
  });
});

describe("a repeated instanceUrl query parameter", () => {
  it("is a 400 INVALID_INSTANCE_URL on the legacy route and on plugin start, and nothing opens", async () => {
    await fresh(true);
    const qs = `?instanceUrl=${encodeURIComponent(EVIL)}&instanceUrl=${encodeURIComponent(PROD)}`;
    for (const url of [`/api/auth/${I}${qs}`, `/api/auth/plugin/${I}/start${qs}&intent=add`]) {
      const r = await app.inject({ method: url.includes("/start") ? "POST" : "GET", url, headers: portal });
      expect(r.statusCode, url).toBe(400);
      expect(r.json().code).toBe("INVALID_INSTANCE_URL");
    }
    expect(h.navigated).toEqual([]);
  });
});

describe("capture: committing a move to another origin needs a portal session", () => {
  it("flag off: a portal-started move is refused to an API key capture, stored for the portal (and its bindings dropped)", async () => {
    await fresh(false);
    await storeCookies(USER, I, jar("tok", "grafana.example.com"));
    await updateReconnectState(USER, I, { bindings: { password: "vault-entry" }, last: { at: 1, ok: true } });
    expect((await start(portal, EVIL)).statusCode).toBe(200);
    const refused = await capture(apiKey);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toBe("PORTAL_SESSION_REQUIRED");
    expect(await instanceOf()).toBeUndefined();
    expect((await getCookies(USER, I))!.cookies[0].value).toBe("tok");

    const ok = await capture(portal);
    expect(ok.statusCode).toBe(200);
    expect(await instanceOf()).toBe(EVIL);
    const st = await getReconnectState(USER, I);
    expect(st.bindings).toBeUndefined();
    expect(st.last).toBeUndefined();
  });

  it("flag on: an add on a non-default origin is refused to an API key capture; the default origin is not", async () => {
    await fresh(true);
    expect((await start(portal, EVIL, "add")).statusCode).toBe(200);
    expect((await capture(apiKey)).statusCode).toBe(403);
    expect(await listAccounts(USER, I)).toHaveLength(0);
    expect((await capture(portal)).statusCode).toBe(200);
    expect((await listAccounts(USER, I)).map((a) => a.label)).toEqual(["evil.example.org"]);

    // A first account on the manifest default is not a move: an agent's own connect works.
    await fresh(true);
    expect((await start(apiKey)).statusCode).toBe(200);
    expect((await capture(apiKey)).statusCode).toBe(200);
    expect((await listAccounts(USER, I)).map((a) => a.label)).toEqual(["grafana.example.com"]);
  });
});

describe("session export of a non-default host needs a portal session", () => {
  it("default host: an API key exports; another host: 403 for an API key, the portal exports", async () => {
    await fresh(false);
    await storeCookies(USER, I, jar("tok", "grafana.example.com"));
    const def = await app.inject({ method: "GET", url: `/api/integrations/${I}/session/export`, headers: apiKey });
    expect(def.statusCode).toBe(200);

    await fresh(true);
    await addCookieAccount(USER, I, jar("tok-other", "evil.example.org"), { instanceUrl: EVIL, label: "evil.example.org" });
    const refused = await app.inject({ method: "GET", url: `/api/integrations/${I}/session/export`, headers: apiKey });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toBe("PORTAL_SESSION_REQUIRED");
    expect(refused.body).not.toContain("tok-other");
    const ok = await app.inject({ method: "GET", url: `/api/integrations/${I}/session/export`, headers: portal });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().session.cookies[0].value).toBe("tok-other");
  });
});

describe("account list for a cookie integration with an instance", () => {
  it("names each account's host, so the portal knows which instances are taken", async () => {
    await fresh(true);
    await addCookieAccount(USER, I, jar("tok", "grafana.example.com"), { instanceUrl: PROD, label: "Production" });
    await addCookieAccount(USER, I, jar("tok", "uat.example.org"), { instanceUrl: "https://uat.example.org:8443", label: "uat.example.org" });
    const r = await app.inject({ method: "GET", url: `/api/connections/${I}/accounts`, headers: portal });
    expect(r.statusCode).toBe(200);
    expect(r.json().accounts.map((a: { instanceHost: string }) => a.instanceHost)).toEqual(["grafana.example.com", "uat.example.org"]);
  });
});

describe("account list carries each account's own auto-reconnect state", () => {
  it("reports bindings, outcome and dead flag per row, not the default's for all", async () => {
    await fresh(true);
    await addCookieAccount(USER, I, jar("tok", "grafana.example.com"), { instanceUrl: PROD, label: "Production" });
    await addCookieAccount(USER, I, jar("tok", "uat.example.org"), { instanceUrl: "https://uat.example.org", label: "UAT" });
    const [prod, uat] = await listAccounts(USER, I);
    await updateReconnectState(USER, I, { last: { at: 1000, ok: true } }, { connectionId: prod.id });
    await updateReconnectState(USER, I, { last: { at: 2000, ok: false, error: "login form changed" }, deadAt: 2000 }, { connectionId: uat.id });
    const r = await app.inject({ method: "GET", url: `/api/connections/${I}/accounts`, headers: portal });
    expect(r.statusCode).toBe(200);
    const byLabel = Object.fromEntries(
      r.json().accounts.map((a: { label: string; autoReconnect: unknown }) => [a.label, a.autoReconnect])
    );
    expect(byLabel.Production).toEqual({ bindings: {}, missing: [], last: { at: 1000, ok: true }, dead: false });
    expect(byLabel.UAT).toEqual({
      bindings: {},
      missing: [],
      last: { at: 2000, ok: false, error: "login form changed" },
      dead: true,
    });
  });
});

describe("one person never sees or changes another's accounts", () => {
  it("the account list for user A leaves out user B's rows and B's reconnect state", async () => {
    await fresh(true);
    await addCookieAccount(USER, I, jar("tok-a", "grafana.example.com"), { instanceUrl: PROD, label: "Mine" });
    const b = await addCookieAccount(USER_B, I, jar("tok-b", "uat.example.org"), { instanceUrl: "https://uat.example.org", label: "Theirs" });
    await updateReconnectState(USER_B, I, { last: { at: 5000, ok: false, error: "b only" }, deadAt: 5000 }, { connectionId: b.id });

    const r = await app.inject({ method: "GET", url: `/api/connections/${I}/accounts`, headers: portal });
    expect(r.statusCode).toBe(200);
    const accounts = r.json().accounts as { id: number; label: string; autoReconnect: { last?: unknown; dead: boolean } }[];
    expect(accounts.map((a) => a.label)).toEqual(["Mine"]);
    expect(accounts.some((a) => a.id === b.id)).toBe(false);
    expect(accounts[0].autoReconnect).toEqual({ bindings: {}, missing: [], dead: false });
    expect(JSON.stringify(r.json())).not.toContain("b only");

    // And B sees only B's.
    const rb = await app.inject({ method: "GET", url: `/api/connections/${I}/accounts`, headers: portalB });
    expect(rb.json().accounts.map((a: { label: string }) => a.label)).toEqual(["Theirs"]);
  });

  it("PUT reconnect with another user's connectionId is a 404 and writes nothing", async () => {
    await fresh(true);
    await addCookieAccount(USER, I, jar("tok-a", "grafana.example.com"), { instanceUrl: PROD, label: "Mine" });
    const b = await addCookieAccount(USER_B, I, jar("tok-b", "uat.example.org"), { instanceUrl: "https://uat.example.org", label: "Theirs" });
    await updateReconnectState(USER_B, I, { last: { at: 5000, ok: false, error: "b only" }, deadAt: 5000 }, { connectionId: b.id });
    const [mine] = await listAccounts(USER, I);
    const beforeB = await getReconnectState(USER_B, I, { connectionId: b.id });
    const beforeA = await getReconnectState(USER, I, { connectionId: mine.id });

    const r = await app.inject({
      method: "PUT",
      url: `/api/connections/${I}/reconnect?connectionId=${b.id}`,
      headers: { ...portal, "content-type": "application/json" },
      payload: { bindings: {} },
    });
    expect(r.statusCode).toBe(404);
    expect(await getReconnectState(USER_B, I, { connectionId: b.id })).toEqual(beforeB);
    expect(await getReconnectState(USER, I, { connectionId: mine.id })).toEqual(beforeA);
    expect(beforeB.deadAt).toBe(5000);
  });

  it("PUT reconnect with the person's own id from another integration is a 404 and writes nothing", async () => {
    await fresh(true);
    await addCookieAccount(USER, I, jar("tok-a", "grafana.example.com"), { instanceUrl: PROD, label: "Mine" });
    await storeCookies(USER, I2, jar("tok-sso", "acme.example.com"));
    const [other] = await listAccounts(USER, I2);
    await updateReconnectState(USER, I2, { last: { at: 7000, ok: false, error: "sso" }, deadAt: 7000 }, { connectionId: other.id });
    const before = await getReconnectState(USER, I2, { connectionId: other.id });
    const [mine] = await listAccounts(USER, I);
    const beforeMine = await getReconnectState(USER, I, { connectionId: mine.id });

    const r = await app.inject({
      method: "PUT",
      url: `/api/connections/${I}/reconnect?connectionId=${other.id}`,
      headers: { ...portal, "content-type": "application/json" },
      payload: { bindings: {} },
    });
    expect(r.statusCode).toBe(404);
    expect(await getReconnectState(USER, I2, { connectionId: other.id })).toEqual(before);
    expect(await getReconnectState(USER, I, { connectionId: mine.id })).toEqual(beforeMine);
  });
});
