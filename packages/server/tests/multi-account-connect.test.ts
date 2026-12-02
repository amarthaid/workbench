/**
 * Identity capture and the connect flow: intent through the OAuth round trip,
 * identify, dedupe by remote identity, reconnect mismatch refusal, the
 * per-state binding cookie, markConnected by id and the connect meta tool.
 * Runs on SQLite and, with TEST_POSTGRES_URL, PostgreSQL.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { DbAdapter } from "../src/db-adapter";
import { applySchema, createDb } from "../src/db";
import { config } from "../src/config";
import { registry } from "../src/plugins/registry";
import * as oauth from "../src/auth/oauth";
import {
  buildPluginAuthUrl,
  handlePluginCallback,
  setAccountTenantMismatchHandler,
  AccountMismatchError,
} from "../src/auth/plugin-oauth";
import { listAccounts, getToken, storeToken } from "../src/auth/tokens";
import { createPending, getPending, markConnected, _clearAll } from "../src/auth/connections";
import { stateBindingKey, readConnectBindingForState } from "../src/auth/connect-cookie";
import { metaTools } from "../src/mcp/meta-tools";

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
vi.mock("../src/auth/oauth", async (orig) => ({
  ...(await orig<typeof import("../src/auth/oauth")>()),
  exchangeCode: vi.fn(),
}));

const PG_URL = process.env.TEST_POSTGRES_URL;
const flag = config as unknown as { MULTI_ACCOUNT_ENABLED: boolean };

let identify: ((...a: unknown[]) => Promise<unknown>) | undefined;
const fake = {
  name: "fakeoauth",
  version: "1",
  auth: { type: "oauth2", authorizationUrl: "https://idp.example.com/auth", tokenUrl: "https://idp.example.com/token", scopes: ["a"] },
  identify: (...a: unknown[]) => (identify ? identify(...a) : Promise.resolve(null)),
};
const googleLike = {
  name: "google-gmail",
  version: "1",
  auth: { type: "oauth2", authorizationUrl: "https://accounts.example.com/auth", tokenUrl: "https://accounts.example.com/token", scopes: ["g"] },
};

const ID_A = { remoteId: "team1:alice", label: "Acme / alice" };
const ID_B = { remoteId: "team2:alice", label: "Other / alice" };

async function flow(userId: string, opts: { intent?: string; connectId?: string; integration?: string } = {}) {
  const url = await buildPluginAuthUrl(userId, opts.integration ?? "fakeoauth", undefined, "bind", opts.intent, opts.connectId);
  const state = new URL(url).searchParams.get("state") as string;
  return { url, state, done: () => handlePluginCallback(opts.integration ?? "fakeoauth", "code", state, "bind") };
}
const tokenCounter = { n: 0 };

const backends = [
  { name: "sqlite", enabled: true },
  { name: "postgres", enabled: !!PG_URL },
];

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`multi-account connect (${backend.name})`, () => {
    let dir: string;
    let adapter: DbAdapter;

    async function fresh(multi: boolean) {
      await adapter.exec("DROP TABLE IF EXISTS connections");
      await applySchema(adapter, { multiAccount: multi });
      await adapter.run("DELETE FROM pending_auth");
      flag.MULTI_ACCOUNT_ENABLED = multi;
      identify = async () => ID_A;
      setAccountTenantMismatchHandler(null);
    }

    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-mac-"));
      adapter = backend.name === "sqlite" ? createDb(path.join(dir, "t.db")) : createDb(PG_URL as string);
      target.current = adapter;
      process.env.FAKEOAUTH_CLIENT_ID = "cid";
      process.env.GOOGLE_GMAIL_CLIENT_ID = "gcid";
      vi.spyOn(registry, "getIntegration").mockImplementation(((n: string) =>
        n === "fakeoauth" ? fake : n === "google-gmail" ? googleLike : undefined) as never);
    });
    beforeEach(() => {
      vi.mocked(oauth.exchangeCode).mockImplementation(async () => ({
        access_token: `at-${++tokenCounter.n}`,
        refresh_token: `rt-${tokenCounter.n}`,
        expires_in: 3600,
      }));
    });
    afterEach(() => {
      flag.MULTI_ACCOUNT_ENABLED = false;
      setAccountTenantMismatchHandler(null);
    });
    afterAll(async () => {
      target.current = null;
      vi.restoreAllMocks();
      await adapter.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    describe("flag off", () => {
      beforeEach(() => fresh(false));

      it("overwrites the one row and never calls identify or records an identity", async () => {
        const spy = vi.fn(async () => ID_A);
        identify = spy;
        const r1 = await (await flow("u1")).done();
        expect(r1).toMatchObject({ account: "default", isDefault: true, existing: false, label: null });
        await (await flow("u1")).done();
        const rows = await listAccounts("u1", "fakeoauth");
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ remoteId: null, label: null });
        expect(spy).not.toHaveBeenCalled();
      });

      it("ignores intent entirely (no intent stored, no second row)", async () => {
        const f = await flow("u1", { intent: "add" });
        const row = await adapter.get<{ intent: string | null }>("SELECT intent FROM pending_auth WHERE state = ?", [f.state]);
        expect(row?.intent).toBeNull();
        await f.done();
        identify = async () => ID_B;
        await (await flow("u1", { intent: "add" })).done();
        expect(await listAccounts("u1", "fakeoauth")).toHaveLength(1);
      });

      it("a failing or absent identify never fails the connect", async () => {
        identify = async () => {
          throw new Error("boom");
        };
        const r = await (await flow("u1")).done();
        expect(r.connectionId).toBeGreaterThan(0);
        expect((await listAccounts("u1", "fakeoauth"))[0].remoteId).toBeNull();
        expect((await getToken("u1", "fakeoauth"))?.accessToken).toMatch(/^at-/);
      });

      it("google does not ask for the account chooser or the email scope", async () => {
        const u = new URL((await flow("u1", { integration: "google-gmail" })).url);
        expect(u.searchParams.get("prompt")).toBe("consent");
        expect(u.searchParams.get("scope")).toBe("g");
      });
    });

    describe("flag on", () => {
      beforeEach(() => fresh(true));

      it("the first connect is the default account; a failing identify still connects", async () => {
        identify = async () => {
          throw new Error("down");
        };
        const r = await (await flow("u1")).done();
        expect(r).toMatchObject({ account: "default", isDefault: true, existing: false });
      });

      it("intent add inserts a second account with an alias from its label", async () => {
        await (await flow("u1", { intent: "add" })).done();
        identify = async () => ID_B;
        const r = await (await flow("u1", { intent: "add" })).done();
        expect(r).toMatchObject({ account: "other-alice", isDefault: false, existing: false, label: ID_B.label });
        expect(await listAccounts("u1", "fakeoauth")).toHaveLength(2);
        expect((await getToken("u1", "fakeoauth"))?.accessToken).not.toBe((await getToken("u1", "fakeoauth", { account: "other-alice" }))?.accessToken);
      });

      it("aliases stay unique when two labels collide", async () => {
        await (await flow("u1", { intent: "add" })).done();
        identify = async () => ({ remoteId: "x1", label: "Same" });
        const a = await (await flow("u1", { intent: "add" })).done();
        identify = async () => ({ remoteId: "x2", label: "Same" });
        const b = await (await flow("u1", { intent: "add" })).done();
        expect(new Set([a.account, b.account]).size).toBe(2);
      });

      it("adding an identity that is already connected updates that row (existing: true)", async () => {
        await (await flow("u1", { intent: "add" })).done();
        const before = (await getToken("u1", "fakeoauth"))?.accessToken;
        const r = await (await flow("u1", { intent: "add" })).done();
        expect(r.existing).toBe(true);
        expect(await listAccounts("u1", "fakeoauth")).toHaveLength(1);
        expect((await getToken("u1", "fakeoauth"))?.accessToken).not.toBe(before);
      });

      it("reconnect with the same identity updates the row and needs no Space pause", async () => {
        const first = await (await flow("u1", { intent: "add" })).done();
        const r = await (await flow("u1", { intent: `reconnect:${first.connectionId}` })).done();
        expect(r).toMatchObject({ connectionId: first.connectionId, existing: false, needsSpacePause: false });
      });

      it("reconnect that comes back as a different identity is refused and writes nothing", async () => {
        const first = await (await flow("u1", { intent: "add" })).done();
        const before = (await getToken("u1", "fakeoauth"))?.accessToken;
        const seen: unknown[] = [];
        setAccountTenantMismatchHandler((e) => void seen.push(e));
        identify = async () => ID_B;
        const f = await flow("u1", { intent: `reconnect:${first.connectionId}` });
        await expect(f.done()).rejects.toBeInstanceOf(AccountMismatchError);
        expect((await getToken("u1", "fakeoauth"))?.accessToken).toBe(before);
        expect((await listAccounts("u1", "fakeoauth"))[0].remoteId).toBe(ID_A.remoteId);
        expect(seen).toEqual([expect.objectContaining({ connectionId: first.connectionId, expected: ID_A.remoteId, got: ID_B.remoteId })]);
      });

      it("reconnect onto an identity another account already holds is refused", async () => {
        const a = await (await flow("u1", { intent: "add" })).done();
        identify = async () => ID_B;
        const b = await (await flow("u1", { intent: "add" })).done();
        identify = async () => ID_B;
        const f = await flow("u1", { intent: `reconnect:${a.connectionId}` });
        await expect(f.done()).rejects.toBeInstanceOf(AccountMismatchError);
        expect(b.account).not.toBe(a.account);
      });

      it("reconnect of a row without a remote identity succeeds, records it and asks for a Space pause", async () => {
        const id = await storeToken("u1", "fakeoauth", { accessToken: "old", scopes: "" });
        const r = await (await flow("u1", { intent: `reconnect:${id}` })).done();
        expect(r).toMatchObject({ connectionId: id, needsSpacePause: true });
        expect((await listAccounts("u1", "fakeoauth"))[0].remoteId).toBe(ID_A.remoteId);
      });

      it("a person's edited label survives a reconnect", async () => {
        const first = await (await flow("u1", { intent: "add" })).done();
        await adapter.run("UPDATE connections SET label = ? WHERE id = ?", ["Mine", first.connectionId]);
        await (await flow("u1", { intent: `reconnect:${first.connectionId}` })).done();
        expect((await listAccounts("u1", "fakeoauth"))[0].label).toBe("Mine");
      });

      it("no intent: the first account is an add, later the default is reconnected, none default needs a choice", async () => {
        const first = await (await flow("u1")).done();
        const again = await (await flow("u1")).done();
        expect(again.connectionId).toBe(first.connectionId);
        identify = async () => ID_B;
        const second = await (await flow("u1", { intent: "add" })).done();
        await adapter.run("UPDATE connections SET is_default = ? WHERE user_id = 'u1'", [false]);
        identify = async () => ID_A;
        await expect((await flow("u1")).done()).rejects.toThrow("ACCOUNT_REQUIRED");
        expect(second.account).toBeTruthy();
      });

      it("refuses to start a reconnect for an account that is not this person's, or a malformed intent", async () => {
        const mine = await (await flow("u1", { intent: "add" })).done();
        await expect(buildPluginAuthUrl("u2", "fakeoauth", undefined, "b", `reconnect:${mine.connectionId}`)).rejects.toThrow("Account not found");
        await expect(buildPluginAuthUrl("u1", "fakeoauth", undefined, "b", "reconnect:abc")).rejects.toThrow("Invalid connect intent");
      });

      it("google: email scope added, chooser shown only once an account exists", async () => {
        const first = new URL((await flow("u1", { integration: "google-gmail" })).url);
        expect(first.searchParams.get("prompt")).toBe("consent");
        expect(first.searchParams.get("scope")).toContain("userinfo.email");
        await storeToken("u1", "google-gmail", { accessToken: "g", scopes: "" });
        const later = new URL((await flow("u1", { integration: "google-gmail", intent: "add" })).url);
        expect(later.searchParams.get("prompt")).toBe("select_account consent");
      });

      it("two concurrent callbacks adding the same identity leave one row", async () => {
        const [a, b] = await Promise.all([flow("u1", { intent: "add" }), flow("u1", { intent: "add" })]);
        await Promise.all([a.done(), b.done()]);
        expect(await listAccounts("u1", "fakeoauth")).toHaveLength(1);
      });
    });

    describe("flag turned back off with several accounts", () => {
      it("a connect or reconnect updates the default row and adds none", async () => {
        await fresh(true);
        await (await flow("u1", { intent: "add" })).done();
        identify = async () => ID_B;
        await (await flow("u1", { intent: "add" })).done();
        flag.MULTI_ACCOUNT_ENABLED = false;
        const before = await listAccounts("u1", "fakeoauth");
        const def = before.find((a) => a.isDefault)!;
        const r = await (await flow("u1")).done();
        expect(r.connectionId).toBe(def.id);
        expect(await listAccounts("u1", "fakeoauth")).toHaveLength(2);
      });
    });

    describe("markConnected by connection id", () => {
      beforeEach(async () => {
        await fresh(false);
        await _clearAll();
      });

      it("flips only the record named, not the newest", async () => {
        const a = await createPending({ userId: "u1", integration: "fakeoauth", type: "oauth2", ttlSeconds: 600 });
        const b = await createPending({ userId: "u1", integration: "fakeoauth", type: "oauth2", ttlSeconds: 600 });
        await markConnected("u1", "fakeoauth", a.connectionId, { account: "work", label: "Work" });
        expect((await getPending(a.connectionId))?.status).toBe("CONNECTED");
        expect((await getPending(a.connectionId))).toMatchObject({ account: "work", label: "Work" });
        expect((await getPending(b.connectionId))?.status).toBe("PENDING");
      });

      it("without an id keeps the newest-pending rule", async () => {
        await createPending({ userId: "u1", integration: "fakeoauth", type: "oauth2", ttlSeconds: 600 });
        const b = await createPending({ userId: "u1", integration: "fakeoauth", type: "oauth2", ttlSeconds: 600 });
        await markConnected("u1", "fakeoauth");
        const states = await Promise.all([b.connectionId].map((id) => getPending(id)));
        expect(states[0]?.status).toBe("CONNECTED");
      });

      it("another user's or another integration's id is ignored", async () => {
        const a = await createPending({ userId: "u1", integration: "fakeoauth", type: "oauth2", ttlSeconds: 600 });
        await markConnected("u2", "fakeoauth", a.connectionId);
        await markConnected("u1", "other", a.connectionId);
        expect((await getPending(a.connectionId))?.status).toBe("PENDING");
      });

      it("the connect link id travels through the OAuth state to the callback", async () => {
        const rec = await createPending({ userId: "u1", integration: "fakeoauth", type: "oauth2", ttlSeconds: 600 });
        const r = await (await flow("u1", { connectId: rec.connectionId })).done();
        expect(r.connectId).toBe(rec.connectionId);
      });
    });

    describe("connect meta tool", () => {
      const connect = (args: Record<string, unknown>) =>
        (metaTools.find((t) => t.name === "connect") as unknown as { handler: (c: unknown, a: unknown) => Promise<Record<string, unknown>> }).handler(
          { userId: "u1" },
          { integration: "fakeoauth", ...args }
        );
      const intentOf = async (r: Record<string, unknown>) => (await getPending(r.connectionId as string))?.intent;

      beforeEach(() => fresh(true));

      it("with no account yet, or one account and nothing said, it is exactly today's link", async () => {
        expect(await intentOf(await connect({}))).toBeUndefined();
        await storeToken("u1", "fakeoauth", { accessToken: "a", scopes: "" }, { account: "default" });
        expect(await intentOf(await connect({}))).toBeUndefined();
      });

      it("mode add and mode reconnect resolve to an intent", async () => {
        await storeToken("u1", "fakeoauth", { accessToken: "a", scopes: "" }, { account: "default" });
        const [one] = await listAccounts("u1", "fakeoauth");
        expect(await intentOf(await connect({ mode: "add" }))).toBe("add");
        expect(await intentOf(await connect({ mode: "reconnect" }))).toBe(`reconnect:${one.id}`);
      });

      it("two accounts and nothing said answers ACCOUNT_REQUIRED with the aliases and labels", async () => {
        await storeToken("u1", "fakeoauth", { accessToken: "a", scopes: "" }, { account: "work", label: "Work" });
        await storeToken("u1", "fakeoauth", { accessToken: "b", scopes: "" }, { account: "home", label: "Home" });
        const r = await connect({});
        expect(r.error).toBe("ACCOUNT_REQUIRED");
        expect(r.accounts).toEqual([
          { account: "work", label: "Work", default: true },
          { account: "home", label: "Home", default: false },
        ]);
        const named = await connect({ account: "home" });
        const home = (await listAccounts("u1", "fakeoauth")).find((a) => a.account === "home")!;
        expect(await intentOf(named)).toBe(`reconnect:${home.id}`);
        expect((await connect({ account: "nope" })).error).toBe("ACCOUNT_NOT_FOUND");
        expect(await intentOf(await connect({ mode: "add" }))).toBe("add");
      });

      it("flag off: the parameters are ignored", async () => {
        flag.MULTI_ACCOUNT_ENABLED = false;
        await storeToken("u1", "fakeoauth", { accessToken: "a", scopes: "" });
        const r = await connect({ mode: "add", account: "x" });
        expect(r.error).toBeUndefined();
        expect(await intentOf(r)).toBeUndefined();
      });

      it("wait_for_connection reports the account once connected", async () => {
        const r = await connect({});
        await markConnected("u1", "fakeoauth", r.connectionId as string, { account: "work", label: "Work" });
        const wait = metaTools.find((t) => t.name === "wait_for_connection") as unknown as {
          handler: (c: unknown, a: unknown) => Promise<unknown>;
        };
        expect(await wait.handler({ userId: "u1" }, { connectionId: r.connectionId, timeoutSec: 1 })).toEqual({
          status: "CONNECTED",
          account: "work",
          label: "Work",
        });
      });
    });
  });
}

describe("connect binding cookie keyed by state", () => {
  const req = (cookie: string) => ({ headers: { cookie } }) as never;

  it("two concurrent flows of one integration keep their own bindings", () => {
    const cookie = `awb_connect_binding_${stateBindingKey("state-1")}=b1; awb_connect_binding_${stateBindingKey("state-2")}=b2`;
    expect(readConnectBindingForState(req(cookie), "state-1", "slack")).toBe("b1");
    expect(readConnectBindingForState(req(cookie), "state-2", "slack")).toBe("b2");
  });

  it("falls back to the old per-integration cookie for a flow already in flight", () => {
    expect(readConnectBindingForState(req("awb_connect_binding_slack=legacy"), "state-9", "slack")).toBe("legacy");
  });

  it("the state key does not reveal the state", () => {
    expect(stateBindingKey("secret-state")).not.toContain("secret");
    expect(stateBindingKey("a")).not.toBe(stateBindingKey("b"));
  });
});
