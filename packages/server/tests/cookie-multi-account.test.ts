/**
 * Cookie integrations with a per-connection instance and several accounts
 * (MULTI_ACCOUNT_ENABLED), on SQLite and (when TEST_POSTGRES_URL is set)
 * PostgreSQL: storage isolation per row, the connect plan, ctx.http host
 * checks per account, and auto-reconnect per account.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { CookieConfig } from "@a-workbench/shared";
import type { DbAdapter } from "../src/db-adapter";

const h = vi.hoisted(() => ({
  navigated: [] as string[],
  captured: [] as string[],
  liveValue: "tok-live",
  tabUrl: null as string | null,
}));

vi.mock("../src/auth/browser-session", async (orig) => {
  const fakeTab = {
    id: "tab-1",
    cdp: {
      send: async (m: string, p?: { url?: string; expression?: string }) => {
        if (m === "Page.navigate" && p?.url) h.navigated.push(p.url);
        if (m === "Runtime.evaluate") return { result: { value: h.navigated[h.navigated.length - 1] ?? "about:blank" } };
        return {};
      },
    },
  };
  return {
    ...(await orig<typeof import("../src/auth/browser-session")>()),
    openPrivateTab: vi.fn(async () => ({ ok: true, tab: fakeTab })),
    closePrivateTab: vi.fn(async () => true),
    getWarmSession: vi.fn(() => null),
    liveTabUrl: vi.fn(async () => h.tabUrl),
    captureLiveCookies: vi.fn(async (_u: string, domain: string) => {
      h.captured.push(domain);
      return { domain, cookies: [{ name: "sid", value: `${h.liveValue}@${domain}`, domain, path: "/", expires: 9999999999 }], capturedAt: 1 };
    }),
  };
});
vi.mock("../src/audit/logger", () => ({ auditLogger: { log: vi.fn(async () => {}) } }));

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

import { applySchema, createDb } from "../src/db";
import { config } from "../src/config";
import { registry } from "../src/plugins/registry";
import { listAccounts } from "../src/auth/tokens";
import { storeCookies, getCookies, deleteCookies, addCookieAccount, hasValidCookies } from "../src/auth/cookie";
import { getReconnectState, updateReconnectState } from "../src/auth/reconnect/state";
import { planCookieConnect, commitCookieConnect, CookieConnectError } from "../src/auth/cookie-connect";
import { __deps as instanceDeps } from "../src/auth/cookie-instance";
import { createContext } from "../src/plugins/context";
import { reconnectSession, __deps as runnerDeps, __resetRunMemory } from "../src/auth/reconnect/runner";
import { selectAccount } from "../src/mcp/account-select";

const PG_URL = process.env.TEST_POSTGRES_URL;
const flag = config as unknown as { MULTI_ACCOUNT_ENABLED: boolean };
const U = "u-cookie-ma";
const I = "grafana";
const PROD = "https://grafana.example.com";
const UAT = "https://uat-grafana.example.org";

const auth: CookieConfig = {
  type: "cookie",
  loginUrl: `${PROD}/login`,
  targetDomain: "grafana.example.com",
  cookieDomains: ["grafana.example.com"],
  session: { probe: { path: "/api/user", alive: [200] }, dead: { status: [401] } },
  reconnect: { steps: [{ goto: "loginUrl" }], timeoutMs: 5000 },
  instance: { label: "Grafana URL", default: PROD },
};
const jar = (v: string, domain: string) => ({
  domain,
  cookies: [{ name: "sid", value: v, domain, path: "/", expires: 9999999999 }],
  capturedAt: 1,
});

const backends = [
  { name: "sqlite", enabled: true },
  { name: "postgres", enabled: !!PG_URL },
];

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`cookie instance accounts (${backend.name})`, () => {
    let dir: string;
    let adapter: DbAdapter;
    let fetchMock: ReturnType<typeof vi.fn>;
    const realProbe = runnerDeps.probe;
    const realSettle = runnerDeps.GOTO_SETTLE_MS;
    const realBlocked = instanceDeps.isBlockedRequest;

    async function fresh(multi: boolean) {
      if (adapter) await adapter.exec("DROP TABLE IF EXISTS connections");
      await applySchema(adapter, { multiAccount: multi });
      flag.MULTI_ACCOUNT_ENABLED = multi;
    }

    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-cma-"));
      adapter = backend.name === "sqlite" ? createDb(path.join(dir, "t.db")) : createDb(PG_URL as string);
      target.current = adapter;
    });
    afterAll(async () => {
      flag.MULTI_ACCOUNT_ENABLED = false;
      target.current = null;
      await adapter.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    beforeEach(() => {
      h.navigated.length = 0;
      h.captured.length = 0;
      h.tabUrl = null;
      instanceDeps.isBlockedRequest = async () => false;
      runnerDeps.GOTO_SETTLE_MS = 0;
      __resetRunMemory();
      vi.spyOn(registry, "getIntegration").mockReturnValue({ name: I, version: "1", auth } as never);
      fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
    });
    afterEach(() => {
      flag.MULTI_ACCOUNT_ENABLED = false;
      instanceDeps.isBlockedRequest = realBlocked;
      runnerDeps.probe = realProbe;
      runnerDeps.GOTO_SETTLE_MS = realSettle;
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    async function twoAccounts() {
      const prod = await addCookieAccount(U, I, jar("tok-prod", "grafana.example.com"), { instanceUrl: PROD, label: "grafana.example.com" });
      const uat = await addCookieAccount(U, I, jar("tok-uat", "uat-grafana.example.org"), { instanceUrl: UAT, label: "uat-grafana.example.org" });
      return { prod: prod.id, uat: uat.id };
    }

    describe("storage per connection", () => {
      beforeEach(() => fresh(true));

      it("adds one row per account, labelled by host, with its instance in config", async () => {
        await twoAccounts();
        const rows = await listAccounts(U, I);
        expect(rows.map((r) => [r.account, r.label, r.isDefault])).toEqual([
          ["default", "grafana.example.com", true],
          ["uat-grafana-example-org", "uat-grafana.example.org", false],
        ]);
        const cfg = await adapter.all<{ config: string }>("SELECT config FROM connections WHERE user_id = ? ORDER BY id", [U]);
        expect(cfg.map((c) => JSON.parse(c.config).instanceUrl)).toEqual([PROD, UAT]);
      });

      it("reads, writes and reconnect state are isolated per row", async () => {
        const { prod, uat } = await twoAccounts();
        expect((await getCookies(U, I, { connectionId: uat }))!.cookies[0].value).toBe("tok-uat");
        expect((await getCookies(U, I))!.cookies[0].value).toBe("tok-prod"); // unselected = default

        await storeCookies(U, I, jar("tok-uat-2", "uat-grafana.example.org"), { connectionId: uat });
        expect((await getCookies(U, I, { connectionId: uat }))!.cookies[0].value).toBe("tok-uat-2");
        expect((await getCookies(U, I, { connectionId: prod }))!.cookies[0].value).toBe("tok-prod");

        await updateReconnectState(U, I, { deadAt: 5, bindings: { password: "uat-pw" } }, { connectionId: uat });
        expect(await getReconnectState(U, I, { connectionId: prod })).toEqual({});
        expect((await getReconnectState(U, I, { connectionId: uat })).bindings).toEqual({ password: "uat-pw" });
        expect(await hasValidCookies(U, I, { connectionId: uat })).toBe(false);
        expect(await hasValidCookies(U, I, { connectionId: prod })).toBe(true);
        // The instance URL survives a state write.
        const row = await adapter.get<{ config: string }>("SELECT config FROM connections WHERE id = ?", [uat]);
        expect(JSON.parse(row!.config).instanceUrl).toBe(UAT);
      });

      it("deleting one account leaves the other", async () => {
        const { prod, uat } = await twoAccounts();
        await deleteCookies(U, I, { connectionId: uat });
        expect((await listAccounts(U, I)).map((r) => r.id)).toEqual([prod]);
      });

      it("deleting without a selection removes the default account only", async () => {
        const { uat } = await twoAccounts();
        await deleteCookies(U, I);
        const left = await listAccounts(U, I);
        expect(left.map((r) => r.id)).toEqual([uat]);
        expect(left[0].isDefault).toBe(true); // the one left is promoted
      });
    });

    describe("connect plan and capture", () => {
      beforeEach(() => fresh(true));

      it("first connect adds an account on the requested instance and captures its host", async () => {
        const plan = await planCookieConnect(U, I, auth, { instanceUrl: `${UAT}/dashboards` });
        expect(plan).toEqual({ kind: "add", instanceUrl: UAT });
        const done = await commitCookieConnect(U, I, auth, plan);
        expect(h.captured).toEqual(["uat-grafana.example.org"]);
        expect(done).toMatchObject({ account: "default", label: "uat-grafana.example.org", cookieCount: 1 });
        expect((await getCookies(U, I, { connectionId: done.connectionId }))!.cookies[0].domain).toBe("uat-grafana.example.org");
      });

      it("refuses a second account on the same origin", async () => {
        await twoAccounts();
        const err = await planCookieConnect(U, I, auth, { instanceUrl: UAT, intent: "add" }).catch((e) => e);
        expect(err).toBeInstanceOf(CookieConnectError);
        expect(err).toMatchObject({ status: 409, code: "INSTANCE_ALREADY_CONNECTED" });
        expect(err.message).toContain("uat-grafana.example.org");
      });

      it("refuses an add at capture if the origin was taken after the plan was made", async () => {
        const plan = await planCookieConnect(U, I, auth, { instanceUrl: UAT, intent: "add" });
        await twoAccounts();
        await expect(commitCookieConnect(U, I, auth, plan)).rejects.toMatchObject({ code: "INSTANCE_ALREADY_CONNECTED" });
      });

      it("rejects an invalid instance before anything opens", async () => {
        for (const bad of ["http://uat.example.org", "https://u:p@uat.example.org", "https://192.168.1.10"]) {
          await expect(planCookieConnect(U, I, auth, { instanceUrl: bad, intent: "add" })).rejects.toMatchObject({ status: 400 });
        }
      });

      it("a reconnect refuses a request instance that is not the account's own", async () => {
        const { uat } = await twoAccounts();
        const err = await planCookieConnect(U, I, auth, { instanceUrl: "https://elsewhere.example.org", intent: `reconnect:${uat}` }).catch((e) => e);
        expect(err).toMatchObject({ status: 400, code: "INSTANCE_MISMATCH" });
        expect(err.message).toContain("uat-grafana.example.org");
        // The account's own origin (any path) is accepted.
        expect(await planCookieConnect(U, I, auth, { instanceUrl: `${UAT}/d/x`, intent: `reconnect:${uat}` })).toEqual({
          kind: "reconnect",
          connectionId: uat,
          instanceUrl: UAT,
        });
      });

      it("no intent with an instance of another host adds an account for it, not a reconnect of the default", async () => {
        const { prod } = await twoAccounts();
        await adapter.exec("DELETE FROM connections WHERE id <> " + prod);
        const plan = await planCookieConnect(U, I, auth, { instanceUrl: "https://play.example.net" });
        expect(plan).toEqual({ kind: "add", instanceUrl: "https://play.example.net" });
        h.tabUrl = "https://play.example.net/?orgId=1";
        const done = await commitCookieConnect(U, I, auth, plan);
        expect(h.captured).toEqual(["play.example.net"]);
        expect(done.connectionId).not.toBe(prod);
        expect((await getCookies(U, I, { connectionId: prod }))!.cookies[0].value).toBe("tok-prod");
        expect(await listAccounts(U, I)).toHaveLength(2);
      });

      it("no intent with an instance that has an account reconnects that account", async () => {
        const { uat } = await twoAccounts();
        expect(await planCookieConnect(U, I, auth, { instanceUrl: `${UAT}/login` })).toEqual({
          kind: "reconnect",
          connectionId: uat,
          instanceUrl: UAT,
        });
        // No instance: still the default, as before.
        const def = (await listAccounts(U, I)).find((a) => a.isDefault)!.id;
        expect(await planCookieConnect(U, I, auth, {})).toMatchObject({ kind: "reconnect", connectionId: def });
      });

      it("capture refuses when the live tab is on another host and nothing for the planned host changed", async () => {
        const { prod } = await twoAccounts();
        h.liveValue = "tok-prod";
        // Capture returns `${liveValue}@domain`: make it equal to what is stored.
        await storeCookies(U, I, jar("tok-prod@grafana.example.com", "grafana.example.com"), { connectionId: prod });
        h.tabUrl = "https://play.example.net/";
        const plan = await planCookieConnect(U, I, auth, { intent: `reconnect:${prod}` });
        const err = await commitCookieConnect(U, I, auth, plan).catch((e) => e);
        expect(err).toMatchObject({ status: 409, code: "WRONG_HOST" });
        expect(err.message).toBe(
          "You are signed in to play.example.net, but this connection is for grafana.example.com. Log in to grafana.example.com in the live view, or cancel and use Add account for play.example.net."
        );
        h.liveValue = "tok-live";
      });

      it("capture refuses a tab outside the planned domains even with fresh cookies, unless it is an IdP page", async () => {
        const { prod } = await twoAccounts();
        const plan = await planCookieConnect(U, I, auth, { intent: `reconnect:${prod}` });
        h.tabUrl = "https://play.example.net/";
        await expect(commitCookieConnect(U, I, auth, plan)).rejects.toMatchObject({ code: "WRONG_HOST" });

        const withIdp: CookieConfig = { ...auth, reconnect: { ...auth.reconnect!, allowHosts: ["login.idp.example.com"] } };
        h.tabUrl = "https://login.idp.example.com/consent";
        // Fresh cookies for the planned host: the IdP login renewed it.
        await expect(commitCookieConnect(U, I, withIdp, plan)).resolves.toMatchObject({ connectionId: prod });
        // Nothing new for the planned host from the IdP page: refused.
        await expect(commitCookieConnect(U, I, withIdp, plan)).rejects.toMatchObject({ code: "WRONG_HOST" });
      });

      it("capture on the planned host (or with no readable tab) stores as before", async () => {
        const { prod } = await twoAccounts();
        const plan = await planCookieConnect(U, I, auth, { intent: `reconnect:${prod}` });
        h.tabUrl = "https://grafana.example.com/d/abc";
        await expect(commitCookieConnect(U, I, auth, plan)).resolves.toMatchObject({ connectionId: prod });
        h.tabUrl = "about:blank";
        await expect(commitCookieConnect(U, I, auth, plan)).resolves.toMatchObject({ connectionId: prod });
      });

      it("a reconnect uses the account's own instance", async () => {
        const { uat } = await twoAccounts();
        const plan = await planCookieConnect(U, I, auth, { intent: `reconnect:${uat}` });
        expect(plan).toEqual({ kind: "reconnect", connectionId: uat, instanceUrl: UAT });
        h.liveValue = "tok-renewed";
        await commitCookieConnect(U, I, auth, plan);
        expect(h.captured).toEqual(["uat-grafana.example.org"]);
        expect((await getCookies(U, I, { connectionId: uat }))!.cookies[0].value).toBe("tok-renewed@uat-grafana.example.org");
        expect((await getCookies(U, I))!.cookies[0].value).toBe("tok-prod");
        expect(await listAccounts(U, I)).toHaveLength(2);
        h.liveValue = "tok-live";
      });

      it("a reconnect of an unknown account is refused", async () => {
        await twoAccounts();
        await expect(planCookieConnect(U, I, auth, { intent: "reconnect:999999" })).rejects.toMatchObject({ status: 404 });
      });

      it("flag off: one row, instance recorded on it and kept on a reconnect without one", async () => {
        await fresh(false);
        const plan = await planCookieConnect(U, I, auth, { instanceUrl: UAT });
        expect(plan).toEqual({ kind: "legacy", instanceUrl: UAT });
        await commitCookieConnect(U, I, auth, plan);
        const again = await planCookieConnect(U, I, auth, {});
        expect(again).toEqual({ kind: "legacy", instanceUrl: UAT });
        await commitCookieConnect(U, I, auth, again);
        const rows = await adapter.all<{ config: string }>("SELECT config FROM connections WHERE user_id = ?", [U]);
        expect(rows).toHaveLength(1);
        expect(JSON.parse(rows[0].config).instanceUrl).toBe(UAT);
      });
    });

    describe("ctx.http per account", () => {
      beforeEach(() => fresh(true));

      it("sends the selected account's cookies to its own host only", async () => {
        const { prod, uat } = await twoAccounts();
        fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));
        const ctx = await createContext(U, I, { connectionId: uat });
        expect(ctx.getConfig().instanceUrl).toBe(UAT);
        expect(ctx.account).toBe("uat-grafana-example-org");
        await ctx.http(`${UAT}/api/search`);
        expect(new Headers(fetchMock.mock.calls[0][1].headers).get("cookie")).toBe("sid=tok-uat");
        // The other account's host (and the manifest default) is refused.
        await expect(ctx.http(`${PROD}/api/search`)).rejects.toThrow(/not in declared cookieDomains/);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        const prodCtx = await createContext(U, I, { connectionId: prod });
        await expect(prodCtx.http(`${UAT}/api/search`)).rejects.toThrow(/not in declared cookieDomains/);
      });

      it("a dead response marks only that account dead", async () => {
        const { prod, uat } = await twoAccounts();
        vi.spyOn(registry, "getIntegration").mockReturnValue({
          name: I,
          version: "1",
          auth: { ...auth, reconnect: undefined },
        } as never);
        fetchMock.mockResolvedValue(new Response("no", { status: 401 }));
        const ctx = await createContext(U, I, { connectionId: uat });
        expect((await ctx.http(`${UAT}/api/x`)).status).toBe(401);
        expect((await getReconnectState(U, I, { connectionId: uat })).deadAt).toBeTypeOf("number");
        expect((await getReconnectState(U, I, { connectionId: prod })).deadAt).toBeUndefined();
      });
    });

    describe("Set-Cookie and session.refresh per account", () => {
      beforeEach(() => fresh(true));

      const setCookie = (status: number, body: string, cookies: string[]) =>
        new Response(body, { status, headers: cookies.map((c) => ["set-cookie", c] as [string, string]) });

      it("a Set-Cookie from one account's host lands on that row only", async () => {
        const { prod, uat } = await twoAccounts();
        fetchMock.mockResolvedValue(setCookie(200, "ok", ["sid=tok-uat-2; Path=/; HttpOnly"]));
        const ctx = await createContext(U, I, { connectionId: uat });
        await ctx.http(`${UAT}/api/search`);
        expect((await getCookies(U, I, { connectionId: uat }))!.cookies.map((c) => c.value)).toEqual(["tok-uat-2"]);
        expect((await getCookies(U, I, { connectionId: prod }))!.cookies.map((c) => c.value)).toEqual(["tok-prod"]);
      });

      it("refresh runs on the account's own instance and updates that row only", async () => {
        const { prod, uat } = await twoAccounts();
        vi.spyOn(registry, "getIntegration").mockReturnValue({
          name: I,
          version: "1",
          auth: {
            ...auth,
            session: {
              ...auth.session!,
              refresh: { method: "POST", path: "/api/user/auth-tokens/rotate", when: { status: [401], bodyIncludes: "session.token.rotate" } },
            },
          },
        } as never);
        fetchMock
          .mockResolvedValueOnce(new Response('{"messageId":"session.token.rotate"}', { status: 401 }))
          .mockResolvedValueOnce(setCookie(200, "{}", ["sid=tok-uat-rotated; Path=/"]))
          .mockResolvedValueOnce(new Response("ok", { status: 200 }));
        const ctx = await createContext(U, I, { connectionId: uat });
        expect((await ctx.http(`${UAT}/api/search`)).status).toBe(200);
        expect(fetchMock.mock.calls[1][0]).toBe(`${UAT}/api/user/auth-tokens/rotate`);
        expect(fetchMock.mock.calls[1][1].method).toBe("POST");
        expect(new Headers(fetchMock.mock.calls[2][1].headers).get("cookie")).toBe("sid=tok-uat-rotated");
        expect((await getCookies(U, I, { connectionId: prod }))!.cookies[0].value).toBe("tok-prod");
      });
    });

    describe("account selection", () => {
      beforeEach(() => fresh(true));

      it("cookie accounts are selectable like OAuth ones", async () => {
        const { prod, uat } = await twoAccounts();
        const integ = { name: I, version: "1", auth } as never;
        expect(await selectAccount(U, integ, I, "read", { requested: "uat-grafana-example-org" })).toMatchObject({ ok: true, connectionId: uat });
        expect(await selectAccount(U, integ, I, "read")).toMatchObject({ ok: true, connectionId: prod });
        expect(await selectAccount(U, integ, I, "write")).toMatchObject({ ok: false, error: "ACCOUNT_REQUIRED" });
      });
    });

    describe("auto-reconnect per account", () => {
      beforeEach(() => fresh(true));

      it("runs the recipe on the account's instance and stores back to that row", async () => {
        const { prod, uat } = await twoAccounts();
        const probed: string[] = [];
        runnerDeps.probe = async (url: string) => {
          probed.push(url);
          return 200;
        };
        h.liveValue = "tok-recipe";
        const out = await reconnectSession(U, I, { connectionId: uat });
        h.liveValue = "tok-live";
        expect(out).toEqual({ ok: true });
        expect(h.navigated).toEqual([`${UAT}/login`]);
        expect(h.captured).toEqual(["uat-grafana.example.org"]);
        expect(probed).toEqual([`${UAT}/api/user`]);
        expect((await getCookies(U, I, { connectionId: uat }))!.cookies[0].value).toBe("tok-recipe@uat-grafana.example.org");
        expect((await getCookies(U, I, { connectionId: prod }))!.cookies[0].value).toBe("tok-prod");
        expect((await getReconnectState(U, I, { connectionId: uat })).last?.ok).toBe(true);
        expect((await getReconnectState(U, I, { connectionId: prod })).last).toBeUndefined();
      });

      it("without an instance on the row, the recipe uses the manifest host (back-compat)", async () => {
        await fresh(false);
        await storeCookies(U, I, jar("tok-old", "grafana.example.com"));
        runnerDeps.probe = async () => 200;
        expect(await reconnectSession(U, I)).toEqual({ ok: true });
        expect(h.navigated).toEqual([`${PROD}/login`]);
        expect(h.captured).toEqual(["grafana.example.com"]);
      });
    });
  });
}
