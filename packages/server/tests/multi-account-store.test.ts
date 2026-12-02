/**
 * Data layer for multiple accounts per integration, on SQLite and (when
 * TEST_POSTGRES_URL is set) PostgreSQL. The same assertions run on both.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { DbAdapter } from "../src/db-adapter";
import { applySchema, createDb } from "../src/db";
import { config } from "../src/config";
import {
  storeToken,
  getToken,
  deleteToken,
  listAccounts,
  getDefaultConnection,
  setDefaultAccount,
  renameAccountLabel,
  updateTokenById,
  resolveConnectionId,
} from "../src/auth/tokens";
import { storeCookies, getCookies } from "../src/auth/cookie";
import { refreshToken, _setClockForTest } from "../src/auth/token-refresh";
import { registry } from "../src/plugins/registry";
import crypto from "node:crypto";
import { getReconnectState, updateReconnectState } from "../src/auth/reconnect/state";
import { getConnectionStats } from "../src/admin/connections";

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

const PG_URL = process.env.TEST_POSTGRES_URL;
const flag = config as unknown as { MULTI_ACCOUNT_ENABLED: boolean };
const tok = (n: string) => ({ accessToken: `at-${n}`, refreshToken: `rt-${n}`, scopes: "s" });

const backends = [
  { name: "sqlite", enabled: true },
  { name: "postgres", enabled: !!PG_URL },
];

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`multi-account store (${backend.name})`, () => {
    let dir: string;
    let adapter: DbAdapter;

    async function fresh(multi: boolean) {
      if (adapter) await adapter.exec("DROP TABLE IF EXISTS connections");
      await applySchema(adapter, { multiAccount: multi });
      flag.MULTI_ACCOUNT_ENABLED = multi;
    }

    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-ma-"));
      adapter = backend.name === "sqlite" ? createDb(path.join(dir, "t.db")) : createDb(PG_URL as string);
      target.current = adapter;
    });
    afterAll(async () => {
      flag.MULTI_ACCOUNT_ENABLED = false;
      target.current = null;
      await adapter.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    afterEach(() => {
      flag.MULTI_ACCOUNT_ENABLED = false;
    });

    describe("flag off", () => {
      beforeEach(() => fresh(false));

      it("keeps one row per user and integration and updates it in place", async () => {
        await storeToken("u1", "slack", tok("1"));
        await storeToken("u1", "slack", tok("2"));
        const rows = await adapter.all("SELECT * FROM connections");
        expect(rows).toHaveLength(1);
        expect((await getToken("u1", "slack"))?.accessToken).toBe("at-2");
      });

      it("ignores an account selector", async () => {
        await storeToken("u1", "slack", tok("1"), { account: "work" });
        await storeToken("u1", "slack", tok("2"), { account: "home" });
        expect(await listAccounts("u1", "slack")).toHaveLength(1);
        expect((await getToken("u1", "slack", { account: "nope" }))?.accessToken).toBe("at-2");
      });

      it("new row is the default account 'default'", async () => {
        await storeToken("u1", "slack", tok("1"));
        const [a] = await listAccounts("u1", "slack");
        expect(a).toMatchObject({ account: "default", isDefault: true, label: null, remoteId: null, connected: true });
      });

      it("deleteToken removes the row; config survives a re-store without one", async () => {
        await storeToken("u1", "gitlab", { ...tok("1"), config: '{"instance":"x"}' });
        await storeToken("u1", "gitlab", tok("2"));
        expect((await getToken("u1", "gitlab"))?.config).toBe('{"instance":"x"}');
        await deleteToken("u1", "gitlab");
        expect(await getToken("u1", "gitlab")).toBeNull();
      });

      it("old unique key still applies", async () => {
        await storeToken("u1", "slack", tok("1"));
        await expect(
          adapter.run("INSERT INTO connections (user_id, integration, account) VALUES (?, ?, ?)", ["u1", "slack", "second"])
        ).rejects.toThrow();
      });

      it("cookies and reconnect state work on the one row", async () => {
        await storeCookies("u1", "cookie-app", { cookies: [], capturedAt: 1 } as never);
        await storeCookies("u1", "cookie-app", { cookies: [], capturedAt: 2 } as never);
        expect((await adapter.all("SELECT 1 FROM connections WHERE integration = 'cookie-app'")).length).toBe(1);
        expect(await getCookies("u1", "cookie-app")).toBeTruthy();
        await updateReconnectState("u1", "cookie-app", { bindings: { a: "b" } } as never);
        expect((await getReconnectState("u1", "cookie-app")).bindings).toEqual({ a: "b" });
      });

      it("admin counts are unchanged", async () => {
        await storeToken("u1", "slack", tok("1"));
        await storeToken("u2", "slack", tok("2"));
        const s = await getConnectionStats();
        expect(s.integrations.find((i) => i.integration === "slack")?.connected).toBe(2);
      });
    });

    describe("flag on", () => {
      beforeEach(() => fresh(true));

      it("inserts a second account; the first stays default", async () => {
        await storeToken("u1", "slack", tok("a"), { account: "work", remoteId: "T1:U1", label: "Work" });
        await storeToken("u1", "slack", tok("b"), { account: "home", remoteId: "T2:U1", label: "Home" });
        const list = await listAccounts("u1", "slack");
        expect(list.map((a) => [a.account, a.isDefault])).toEqual([
          ["work", true],
          ["home", false],
        ]);
        expect((await getToken("u1", "slack"))?.accessToken).toBe("at-a");
        expect((await getToken("u1", "slack", { account: "home" }))?.accessToken).toBe("at-b");
        const home = list[1];
        expect((await getToken("u1", "slack", { connectionId: home.id }))?.accessToken).toBe("at-b");
        expect(await getToken("u2", "slack", { connectionId: home.id })).toBeNull();
        expect(JSON.stringify(list)).not.toContain("at-");
      });

      it("a reconnect with the same remote_id updates that row whatever the alias", async () => {
        await storeToken("u1", "slack", tok("a"), { account: "work", remoteId: "T1:U1" });
        await storeToken("u1", "slack", tok("b"), { account: "other", remoteId: "T1:U1" });
        const list = await listAccounts("u1", "slack");
        expect(list).toHaveLength(1);
        expect((await getToken("u1", "slack", { account: "work" }))?.accessToken).toBe("at-b");
      });

      it("storing without a selector updates the default row", async () => {
        await storeToken("u1", "slack", tok("a"), { account: "work" });
        await storeToken("u1", "slack", tok("b"), { account: "home" });
        await storeToken("u1", "slack", tok("c"));
        expect((await getToken("u1", "slack", { account: "work" }))?.accessToken).toBe("at-c");
        expect((await getToken("u1", "slack", { account: "home" }))?.accessToken).toBe("at-b");
      });

      it("setDefaultAccount keeps exactly one default", async () => {
        await storeToken("u1", "slack", tok("a"), { account: "work" });
        await storeToken("u1", "slack", tok("b"), { account: "home" });
        const home = (await listAccounts("u1", "slack")).find((a) => a.account === "home")!;
        expect(await setDefaultAccount("u1", "slack", home.id)).toBe(true);
        const list = await listAccounts("u1", "slack");
        expect(list.filter((a) => a.isDefault).map((a) => a.account)).toEqual(["home"]);
        expect((await getDefaultConnection("u1", "slack"))?.account).toBe("home");
        expect(await setDefaultAccount("u2", "slack", home.id)).toBe(false);
      });

      it("label_custom: false for a provider label, true once a person names it, false again when cleared", async () => {
        await storeToken("u1", "slack", tok("a"), { account: "work", label: "Provider Name" });
        const [a] = await listAccounts("u1", "slack");
        expect(a.labelCustom).toBe(false);
        await renameAccountLabel("u1", "slack", a.id, "Team");
        expect((await listAccounts("u1", "slack"))[0]).toMatchObject({ label: "Team", labelCustom: true });
        // A reconnect that re-reports the provider label never makes it custom or overwrites it.
        await storeToken("u1", "slack", tok("b"), { connectionId: a.id });
        expect((await listAccounts("u1", "slack"))[0]).toMatchObject({ label: "Team", labelCustom: true });
        await renameAccountLabel("u1", "slack", a.id, null);
        expect((await listAccounts("u1", "slack"))[0]).toMatchObject({ label: null, labelCustom: false });
      });

      it("renames a label", async () => {
        await storeToken("u1", "slack", tok("a"), { account: "work" });
        const [a] = await listAccounts("u1", "slack");
        expect(await renameAccountLabel("u1", "slack", a.id, "Team")).toBe(true);
        expect((await listAccounts("u1", "slack"))[0].label).toBe("Team");
      });

      it("deleting a non-default account leaves the default alone", async () => {
        await storeToken("u1", "slack", tok("a"), { account: "work" });
        await storeToken("u1", "slack", tok("b"), { account: "home" });
        await deleteToken("u1", "slack", { account: "home" });
        expect((await listAccounts("u1", "slack")).map((a) => [a.account, a.isDefault])).toEqual([["work", true]]);
      });

      it("removing the default with one left promotes it", async () => {
        await storeToken("u1", "slack", tok("a"), { account: "work" });
        await storeToken("u1", "slack", tok("b"), { account: "home" });
        await deleteToken("u1", "slack", { account: "work" });
        expect((await listAccounts("u1", "slack")).map((a) => [a.account, a.isDefault])).toEqual([["home", true]]);
      });

      it("removing the default with two or more left leaves no default", async () => {
        for (const a of ["a", "b", "c"]) await storeToken("u1", "slack", tok(a), { account: a });
        await deleteToken("u1", "slack", { account: "a" });
        const list = await listAccounts("u1", "slack");
        expect(list).toHaveLength(2);
        expect(list.some((x) => x.isDefault)).toBe(false);
        expect(await getToken("u1", "slack")).toBeNull();
        expect(await getDefaultConnection("u1", "slack")).toBeNull();
        expect((await getToken("u1", "slack", { account: "b" }))?.accessToken).toBe("at-b");
        // an ambiguous delete removes nothing
        await deleteToken("u1", "slack");
        expect(await listAccounts("u1", "slack")).toHaveLength(2);
        // picking a default restores resolution
        await setDefaultAccount("u1", "slack", list[1].id);
        expect((await getToken("u1", "slack"))?.accessToken).toBe("at-c");
      });

      it("refresh writes back by id and does not resurrect a deleted row", async () => {
        await storeToken("u1", "slack", tok("a"), { account: "work" });
        const id = (await resolveConnectionId("u1", "slack"))!;
        await deleteToken("u1", "slack", { connectionId: id });
        expect(await updateTokenById(id, tok("z"))).toBe(false);
        expect(await adapter.all("SELECT 1 FROM connections")).toHaveLength(0);
      });

      it("refreshToken on a deleted connection throws NOT_CONNECTED without inserting", async () => {
        _setClockForTest({ sleep: async () => undefined });
        await expect(refreshToken("u1", "slack", "stale")).rejects.toMatchObject({ code: "NOT_CONNECTED" });
        expect(await adapter.all("SELECT 1 FROM connections")).toHaveLength(0);
      });

      it("two concurrent inserts of the same remote_id leave one row", async () => {
        await Promise.all([
          storeToken("u1", "slack", tok("a"), { account: "one", remoteId: "T1:U1" }),
          storeToken("u1", "slack", tok("b"), { account: "two", remoteId: "T1:U1" }),
        ]);
        expect(await listAccounts("u1", "slack")).toHaveLength(1);
      });

      it("two concurrent first connects leave exactly one default", async () => {
        await Promise.all([
          storeToken("u1", "slack", tok("a"), { account: "one", remoteId: "r1" }),
          storeToken("u1", "slack", tok("b"), { account: "two", remoteId: "r2" }),
        ]);
        const list = await listAccounts("u1", "slack");
        expect(list).toHaveLength(2);
        expect(list.filter((a) => a.isDefault)).toHaveLength(1);
      });

      it("the database refuses two defaults and a duplicate remote_id", async () => {
        await storeToken("u1", "slack", tok("a"), { account: "one", remoteId: "r1" });
        await expect(
          adapter.run("INSERT INTO connections (user_id, integration, account, is_default) VALUES (?, ?, ?, ?)", ["u1", "slack", "x", true])
        ).rejects.toThrow();
        await expect(
          adapter.run("INSERT INTO connections (user_id, integration, account, is_default, remote_id) VALUES (?, ?, ?, ?, ?)", ["u1", "slack", "y", false, "r1"])
        ).rejects.toThrow();
      });

      it("reads and cookie writes follow the default row; admin counts stay distinct", async () => {
        await storeToken("u1", "slack", tok("a"), { account: "work" });
        await storeToken("u1", "slack", tok("b"), { account: "home" });
        await storeToken("u2", "slack", tok("c"));
        const s = await getConnectionStats();
        expect(s.integrations.find((i) => i.integration === "slack")?.connected).toBe(2);
        await storeCookies("u1", "slack", { cookies: [], capturedAt: 1 } as never);
        const rows = await adapter.all<{ cookies: unknown; account: string }>("SELECT account, cookies FROM connections WHERE user_id = 'u1'");
        expect(rows.filter((r) => r.cookies != null).map((r) => r.account)).toEqual(["work"]);
      });
    });

    describe("flag turned back off after the swap (one-way, but tolerant)", () => {
      beforeEach(async () => {
        await fresh(true);
        await storeToken("u1", "slack", tok("work"), { account: "work", label: "Work" });
        await storeToken("u1", "slack", tok("home"), { account: "home", label: "Home" });
        flag.MULTI_ACCOUNT_ENABLED = false;
      });

      it("reads use the default row, or the oldest when none is the default (never 'not connected')", async () => {
        expect((await getToken("u1", "slack"))?.accessToken).toBe("at-work");
        await adapter.run("UPDATE connections SET is_default = ? WHERE user_id = 'u1'", [false]);
        expect((await getToken("u1", "slack"))?.accessToken).toBe("at-work");
        expect((await getToken("u1", "slack", { account: "home" }))?.accessToken).toBe("at-work"); // alias ignored
      });

      it("a store updates the default row, or the oldest when none is default, and adds no row", async () => {
        await storeToken("u1", "slack", tok("renewed"));
        expect((await getToken("u1", "slack"))?.accessToken).toBe("at-renewed");
        await adapter.run("UPDATE connections SET is_default = ? WHERE user_id = 'u1'", [false]);
        await storeToken("u1", "slack", tok("again"));
        expect(await adapter.all("SELECT 1 FROM connections")).toHaveLength(2);
        expect((await getToken("u1", "slack"))?.accessToken).toBe("at-again");
        expect((await listAccounts("u1", "slack")).find((a) => a.account === "home")).toBeTruthy();
      });

      it("a disconnect removes only the default (or oldest) row, never every account", async () => {
        await deleteToken("u1", "slack");
        const left = await listAccounts("u1", "slack");
        expect(left.map((a) => a.account)).toEqual(["home"]);
        expect((await getToken("u1", "slack"))?.accessToken).toBe("at-home");
      });
    });

    describe("admin counts", () => {
      it("needs_reconnect counts people, like connected", async () => {
        await fresh(true);
        const dead = { accessToken: "x", scopes: "", expiresAt: 1 };
        await storeToken("u1", "slack", dead, { account: "a" });
        await storeToken("u1", "slack", dead, { account: "b" });
        await storeToken("u2", "slack", dead);
        const row = (await getConnectionStats()).integrations.find((i) => i.integration === "slack")!;
        expect(row).toMatchObject({ connected: 2, needs_reconnect: 2 });
      });
    });

    describe("refresh lock during a rolling deploy", () => {
      const legacyKey = (user: string, integ: string) =>
        "refresh:" + crypto.createHash("sha256").update(`${user}\0${integ}`).digest("hex").slice(0, 40);
      const locks = () => adapter.all("SELECT state FROM pending_auth WHERE integration = '__token_refresh__'");
      const oauthInteg = { name: "fakerefresh", version: "1", auth: { type: "oauth2", authorizationUrl: "https://i.example.com/a", tokenUrl: "https://i.example.com/t", scopes: [] } };

      beforeEach(async () => {
        await fresh(true);
        await adapter.run("DELETE FROM pending_auth");
        process.env.FAKEREFRESH_CLIENT_ID = "cid";
        vi.spyOn(registry, "getIntegration").mockImplementation(((n: string) => (n === "fakerefresh" ? oauthInteg : undefined)) as never);
        await storeToken("u1", "fakerefresh", { accessToken: "stale", refreshToken: "rt", expiresAt: 1, scopes: "" });
      });
      afterEach(() => vi.restoreAllMocks());

      it("a lock held under the OLD key (an old worker mid-refresh) blocks a new worker", async () => {
        await adapter.run("INSERT INTO pending_auth (state, user_id, integration, expires_at) VALUES (?, ?, ?, ?)", [
          legacyKey("u1", "fakerefresh"),
          "u1",
          "__token_refresh__",
          Math.floor(Date.now() / 1000) + 600,
        ]);
        let t = Date.now();
        _setClockForTest({ now: () => t, sleep: async (ms) => void (t += ms) });
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        await expect(refreshToken("u1", "fakerefresh", "stale")).rejects.toThrow(/Timed out/);
        expect(fetchSpy).not.toHaveBeenCalled();
      });

      it("takes both keys while refreshing and releases both", async () => {
        const id = (await listAccounts("u1", "fakerefresh"))[0].id;
        _setClockForTest({ now: () => Date.now(), sleep: async () => undefined });
        let during: unknown[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
          during = await locks();
          return new Response(JSON.stringify({ access_token: "fresh", expires_in: 3600 }), { status: 200 });
        }) as never);
        const out = await refreshToken("u1", "fakerefresh", "stale", { connectionId: id });
        expect(out.accessToken).toBe("fresh");
        expect(during).toHaveLength(2);
        expect(await locks()).toHaveLength(0);
      });
    });

    describe("migration", () => {
      it("is idempotent, flag off then on then on again", async () => {
        await fresh(false);
        await storeToken("u1", "slack", tok("a"));
        await applySchema(adapter, { multiAccount: false });
        await applySchema(adapter, { multiAccount: true });
        await applySchema(adapter, { multiAccount: true });
        const rows = await adapter.all<{ account: string; is_default: unknown }>("SELECT account, is_default FROM connections");
        expect(rows).toHaveLength(1);
        expect(rows[0].account).toBe("default");
      });

      if (backend.name === "sqlite") {
        it("a second flag-on boot rebuilds nothing, and a column added later does not abort it", async () => {
          await fresh(true);
          await storeToken("u1", "slack", tok("a"));
          const root = () => adapter.get<{ rootpage: number }>("SELECT rootpage FROM sqlite_master WHERE name = 'connections'");
          const before = await root();
          // A rebuild would refuse a column it does not know; the partial unique
          // indexes must never be taken for the old key.
          await adapter.exec("ALTER TABLE connections ADD COLUMN added_later TEXT");
          await applySchema(adapter, { multiAccount: true });
          await applySchema(adapter, { multiAccount: true });
          expect(await root()).toEqual(before);
          expect((await getToken("u1", "slack"))?.accessToken).toBe("at-a");
        });
      }

      it("the swap preserves rows, ids and the default flag", async () => {
        await fresh(false);
        await storeToken("u1", "slack", { ...tok("a"), config: '{"k":1}' });
        await storeToken("u2", "gmail", tok("b"));
        const before = await adapter.all<{ id: number; user_id: string; integration: string }>(
          "SELECT id, user_id, integration FROM connections ORDER BY id"
        );
        await applySchema(adapter, { multiAccount: true });
        flag.MULTI_ACCOUNT_ENABLED = true;
        const after = await adapter.all<{ id: number; user_id: string; integration: string; account: string }>(
          "SELECT id, user_id, integration, account FROM connections ORDER BY id"
        );
        expect(after.map(({ id, user_id, integration }) => ({ id, user_id, integration }))).toEqual(before);
        expect((await getToken("u1", "slack"))?.config).toBe('{"k":1}');
        expect((await getToken("u2", "gmail"))?.accessToken).toBe("at-b");
        // second account now fits
        await storeToken("u1", "slack", tok("c"), { account: "second" });
        expect(await listAccounts("u1", "slack")).toHaveLength(2);
        // ids keep climbing
        const max = Math.max(...before.map((b) => b.id));
        const ids = (await listAccounts("u1", "slack")).map((a) => a.id);
        expect(Math.max(...ids)).toBeGreaterThan(max);
      });
    });
  });
}
