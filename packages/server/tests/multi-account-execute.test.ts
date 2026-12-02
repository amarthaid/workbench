/**
 * Tool execution with `account`: selection rules, sibling placement, REST
 * spelling, custom apps, delegated calls, discovery, audit and curl pinning.
 * SQLite always; PostgreSQL when TEST_POSTGRES_URL is set.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import Fastify from "fastify";
import { z } from "zod";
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
vi.mock("../src/auth/oauth-server/resolve", () => ({ resolveMcpUser: vi.fn(async () => "u1") }));
const customTool = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("../src/custom-apps/index", async (orig) => ({
  ...(await orig<typeof import("../src/custom-apps/index")>()),
  getToolForUser: vi.fn(async (_u: string, name: string) => (name === "custom_tool" ? customTool.current : undefined)),
  ensureIndex: vi.fn(async () => []),
}));

import { applySchema, createDb } from "../src/db";
import { config } from "../src/config";
import { registry } from "../src/plugins/registry";
import { storeToken, listAccounts, setDefaultAccount } from "../src/auth/tokens";
import { executeSingle, executeMany, composeTools, executeDelegated, metaTools } from "../src/mcp/meta-tools";
import { registerRestRoutes } from "../src/api/rest-routes";
import { verifyCurlToken } from "../src/auth/curl-session";
import { selectAccount } from "../src/mcp/account-select";

const PG_URL = process.env.TEST_POSTGRES_URL;
const flag = config as unknown as { MULTI_ACCOUNT_ENABLED: boolean };

const handler = async (ctx: unknown) => {
  const c = ctx as { getToken(): Promise<string>; account?: string; accountLabel?: string | null };
  return { token: await c.getToken(), account: c.account, label: c.accountLabel };
};
const mk = (integration: string, name: string, effect?: "read" | "write" | "destructive") => ({
  name,
  description: `${name} desc`,
  integration,
  inputSchema: z.object({}),
  ...(effect ? { effect } : {}),
  handler,
});
const oauth = { type: "oauth2" as const, authorizationUrl: "https://i.example.com/a", tokenUrl: "https://i.example.com/t", scopes: [] };
registry.register({
  integration: { name: "fakemulti", version: "1", auth: oauth, proxy: { baseUrl: "https://api.example.com" } } as never,
  tools: [mk("fakemulti", "fm_read", "read"), mk("fakemulti", "fm_write", "write"), mk("fakemulti", "fm_delete", "destructive"), mk("fakemulti", "fm_unlabelled")],
  dir: "/x",
});
registry.register({
  integration: { name: "fakesolo", version: "1", auth: oauth, multiAccount: false } as never,
  tools: [mk("fakesolo", "fs_write", "write")],
  dir: "/x",
});

const backends = [
  { name: "sqlite", enabled: true },
  { name: "postgres", enabled: !!PG_URL },
];

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`execute with account (${backend.name})`, () => {
    let dir: string;
    let adapter: DbAdapter;

    const add = (integration: string, account: string, label: string, tok = `tok-${account}`) =>
      storeToken("u1", integration, { accessToken: tok, scopes: "" }, { account, label, remoteId: `r-${integration}-${account}` });
    const run = (tool: string, account?: string) => executeSingle("u1", tool, {}, undefined, { account });
    const two = async (integration = "fakemulti") => {
      await add(integration, "work", "Work");
      await add(integration, "home", "Home");
    };

    beforeAll(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-mae-"));
      adapter = backend.name === "sqlite" ? createDb(path.join(dir, "t.db")) : createDb(PG_URL as string);
      target.current = adapter;
      await adapter.exec("DROP TABLE IF EXISTS connections");
      await applySchema(adapter, { multiAccount: true });
    });
    beforeEach(async () => {
      await adapter.run("DELETE FROM connections");
      await adapter.run("DELETE FROM audit_log");
      flag.MULTI_ACCOUNT_ENABLED = true;
    });
    afterEach(() => {
      flag.MULTI_ACCOUNT_ENABLED = false;
    });
    afterAll(async () => {
      target.current = null;
      await adapter.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    describe("selection matrix", () => {
      it("one account: `account` is ignored entirely, no error, and no account in the result", async () => {
        await add("fakemulti", "work", "Work");
        for (const tool of ["fm_read", "fm_write", "fm_delete"]) {
          expect(await run(tool)).toEqual({ result: { token: "tok-work", account: "work", label: "Work" } });
          expect(await run(tool, "does-not-exist")).toEqual({ result: { token: "tok-work", account: "work", label: "Work" } });
        }
      });

      it("two or more: an unknown alias answers ACCOUNT_NOT_FOUND with the choices", async () => {
        await two();
        const r = (await run("fm_read", "nope")) as Record<string, unknown>;
        expect(r.error).toBe("ACCOUNT_NOT_FOUND");
        expect(r.accounts).toEqual([
          { account: "work", label: "Work", default: true },
          { account: "home", label: "Home", default: false },
        ]);
      });

      it("two or more: a named account runs as that row, for every effect, and the result names it", async () => {
        await two();
        for (const tool of ["fm_read", "fm_write", "fm_delete", "fm_unlabelled"]) {
          expect(await run(tool, "home")).toEqual({ result: { token: "tok-home", account: "home", label: "Home" }, account: "home" });
        }
      });

      it("two or more, omitted: a read uses the default account", async () => {
        await two();
        expect(await run("fm_read")).toEqual({ result: { token: "tok-work", account: "work", label: "Work" }, account: "work" });
      });

      it("two or more, omitted: write, destructive and unlabelled tools answer ACCOUNT_REQUIRED and run nothing", async () => {
        await two();
        for (const tool of ["fm_write", "fm_delete", "fm_unlabelled"]) {
          const r = (await run(tool)) as Record<string, unknown>;
          expect(r.error).toBe("ACCOUNT_REQUIRED");
          expect(r.accounts).toEqual([
            { account: "work", label: "Work", default: true },
            { account: "home", label: "Home", default: false },
          ]);
        }
      });

      it("two or more with no default: a read answers ACCOUNT_REQUIRED too", async () => {
        await two();
        await deleteDefault();
        await add("fakemulti", "third", "Third");
        const r = (await run("fm_read")) as Record<string, unknown>;
        expect(r.error).toBe("ACCOUNT_REQUIRED");
        expect(await run("fm_read", "third")).toMatchObject({ account: "third" });
      });

      it("flag off: `account` is ignored even with several rows, and nothing asks to choose", async () => {
        await two();
        flag.MULTI_ACCOUNT_ENABLED = false;
        expect(await run("fm_write", "home")).toEqual({ result: { token: "tok-work", account: undefined, label: undefined } });
        expect(await run("fm_delete")).toEqual({ result: { token: "tok-work", account: undefined, label: undefined } });
      });

      it("an integration that declares multiAccount: false always uses the default row", async () => {
        await two("fakesolo");
        expect(await run("fs_write", "home")).toEqual({ result: { token: "tok-work", account: undefined, label: undefined } });
        expect(await run("fs_write")).toMatchObject({ result: { token: "tok-work" } });
      });

      it("cookie and no-auth integrations never select an account", async () => {
        const cookie = { auth: { type: "cookie" } } as never;
        const none = { auth: { type: "none" } } as never;
        expect(await selectAccount("u1", cookie, "x", "write", { requested: "work" })).toEqual({ ok: true, multi: false });
        expect(await selectAccount("u1", none, "x", "write", { requested: "work" })).toEqual({ ok: true, multi: false });
      });

      it("a person's other integrations and other people are unaffected", async () => {
        await two();
        await storeToken("u2", "fakemulti", { accessToken: "tok-u2", scopes: "" });
        expect(await executeSingle("u2", "fm_write", {})).toMatchObject({ result: { token: "tok-u2" } });
      });

      async function deleteDefault() {
        await adapter.run("UPDATE connections SET is_default = ? WHERE user_id = 'u1'", [false]);
      }
    });

    describe("where `account` sits", () => {
      it("is a sibling of tool and args on each execution, in batches", async () => {
        await two();
        const { results } = await executeMany("u1", [
          { tool: "fm_write", account: "home" },
          { tool: "fm_write" },
          { tool: "fm_read" },
        ]);
        expect(results[0]).toMatchObject({ account: "home" });
        expect((results[1] as { error: string }).error).toBe("ACCOUNT_REQUIRED");
        expect(results[2]).toMatchObject({ account: "work" });
      });

      it("compose carries it per step, and it is never template-resolved", async () => {
        await two();
        const ok = await composeTools(
          "u1",
          [
            { ref_id: "a", tool: "fm_read", account: "home" },
            { ref_id: "b", tool: "fm_write", account: "work" },
          ],
          { first: "{{step:a.token}}", second: "{{step:b.token}}" }
        );
        expect(ok).toEqual({ result: { first: "tok-home", second: "tok-work" } });
        // A step output that looks like an alias, or a template in `account`, is never expanded.
        const templated = await composeTools(
          "u1",
          [
            { ref_id: "a", tool: "fm_read", account: "home" },
            { ref_id: "b", tool: "fm_write", account: "{{step:a.account}}" },
          ],
          undefined
        );
        expect(templated).toMatchObject({ error: "ACCOUNT_NOT_FOUND", ref_id: "b" });
        const vaulted = await composeTools("u1", [{ ref_id: "a", tool: "fm_write", account: "{{vault:x}}" }], undefined);
        expect(vaulted).toMatchObject({ error: "ACCOUNT_NOT_FOUND" });
      });

      it("the execute_tools wire schema accepts it, caps it at 64 characters, and documents it", () => {
        const t = metaTools.find((m) => m.name === "execute_tools")!;
        const ok = t.inputSchema.safeParse({ executions: [{ tool: "x", account: "work" }] });
        expect(ok.success).toBe(true);
        expect(t.inputSchema.safeParse({ executions: [{ tool: "x", account: "a".repeat(65) }] }).success).toBe(false);
        expect(t.description).toMatch(/`account`/);
      });
    });

    describe("REST", () => {
      const post = async (url: string, body: unknown, headers: Record<string, string> = {}) => {
        const app = Fastify();
        await registerRestRoutes(app);
        await app.ready();
        return app.inject({ method: "POST", url, payload: body as never, headers });
      };

      it("?account= and the X-Workbench-Account header select the account", async () => {
        await two();
        const q = await post("/rest/fakemulti?account=home", { tool: "fm_write" });
        expect(q.statusCode).toBe(200);
        expect(q.json()).toMatchObject({ result: { token: "tok-home" }, account: "home" });
        const h = await post("/rest/fakemulti", { tool: "fm_write" }, { "x-workbench-account": "home" });
        expect(h.json()).toMatchObject({ result: { token: "tok-home" }, account: "home" });
      });

      it("omitted on a write is 409 ACCOUNT_REQUIRED; an unknown alias is 404; a long one is 400", async () => {
        await two();
        const none = await post("/rest/fakemulti", { tool: "fm_write" });
        expect(none.statusCode).toBe(409);
        expect(none.json().error).toBe("ACCOUNT_REQUIRED");
        expect((await post("/rest/fakemulti?account=nope", { tool: "fm_write" })).statusCode).toBe(404);
        expect((await post(`/rest/fakemulti?account=${"a".repeat(65)}`, { tool: "fm_write" })).statusCode).toBe(400);
      });

      it("a flat-body `account` key is a tool argument, never the selector", async () => {
        await two();
        const r = await post("/rest/fakemulti", { tool: "fm_write", account: "home" });
        expect(r.statusCode).toBe(409);
        expect(r.json().error).toBe("ACCOUNT_REQUIRED");
      });

      it("batch items may carry their own account, which beats the request-wide one", async () => {
        await two();
        const r = await post("/rest/fakemulti?account=work", { executions: [{ tool: "fm_write" }, { tool: "fm_write", account: "home" }] });
        expect(r.json().results.map((x: { account: string }) => x.account)).toEqual(["work", "home"]);
      });

      it("one account: the selector is ignored", async () => {
        await add("fakemulti", "work", "Work");
        const r = await post("/rest/fakemulti?account=ghost", { tool: "fm_write" });
        expect(r.statusCode).toBe(200);
        expect(r.json().account).toBeUndefined();
      });
    });

    describe("custom apps", () => {
      beforeEach(() => {
        customTool.current = { name: "custom_tool", integration: "custom:abc", appId: "abc", remoteName: "t", description: "", inputSchema: {} };
      });

      it("refuses `account` with ACCOUNT_NOT_SUPPORTED before anything goes upstream", async () => {
        const r = (await run("custom_tool", "work")) as Record<string, unknown>;
        expect(r.error).toBe("ACCOUNT_NOT_SUPPORTED");
      });

      it("flag off: ignored as today (the call proceeds)", async () => {
        flag.MULTI_ACCOUNT_ENABLED = false;
        expect(((await run("custom_tool", "work")) as { error: string }).error).not.toBe("ACCOUNT_NOT_SUPPORTED");
      });
    });

    describe("delegated calls", () => {
      it("never reveal the owner's aliases or labels and ignore a caller-supplied account", async () => {
        await two();
        await adapter.run("UPDATE connections SET is_default = ? WHERE user_id = 'u1'", [false]);
        const r = await executeDelegated("u1", "viewer", "fm_write", {});
        const text = JSON.stringify(r);
        expect(r).toMatchObject({ error: "NOT_CONNECTED" });
        for (const secret of ["work", "home", "Work", "Home"]) expect(text).not.toContain(secret);
      });

      it("run as the owner's default when nothing is pinned, without naming the account", async () => {
        await two();
        const r = (await executeDelegated("u1", "viewer", "fm_write", {})) as Record<string, unknown>;
        expect((r.result as { token: string }).token).toBe("tok-work");
        expect(r.account).toBeUndefined();
      });

      it("run as the pinned connection id when the caller supplies one", async () => {
        await two();
        const home = (await listAccounts("u1", "fakemulti")).find((a) => a.account === "home")!;
        const r = (await executeDelegated("u1", "viewer", "fm_write", {}, { connectionId: home.id })) as Record<string, unknown>;
        expect((r.result as { token: string }).token).toBe("tok-home");
        expect(r.account).toBeUndefined();
        const gone = JSON.stringify(await executeDelegated("u1", "viewer", "fm_write", {}, { connectionId: 99999 }));
        expect(gone).toContain("NOT_CONNECTED");
        expect(gone).not.toMatch(/work|home/);
      });
    });

    describe("discovery", () => {
      const meta = (name: string) =>
        (metaTools.find((m) => m.name === name) as unknown as { handler: (c: unknown, a: unknown) => Promise<Record<string, unknown>> }).handler;

      it("appears only with two or more accounts", async () => {
        await add("fakemulti", "work", "Work");
        const one = await meta("get_tool_schema")({ userId: "u1" }, { tool: "fm_write" });
        expect(one.accounts).toBeUndefined();
        expect(one.accountHint).toBeUndefined();
        const li1 = (await meta("list_integrations")({ userId: "u1" }, {})) as { integrations: Array<Record<string, unknown>> };
        expect(li1.integrations.find((i) => i.name === "fakemulti")!.accounts).toBeUndefined();
        await add("fakemulti", "home", "Home");

        const two = await meta("get_tool_schema")({ userId: "u1" }, { tool: "fm_write" });
        expect(two.accounts).toEqual([
          { account: "work", label: "Work", default: true },
          { account: "home", label: "Home", default: false },
        ]);
        expect(String(two.accountHint)).toMatch(/account/);
        const li2 = (await meta("list_integrations")({ userId: "u1" }, {})) as { integrations: Array<Record<string, unknown>> };
        expect(li2.integrations.find((i) => i.name === "fakemulti")!.accounts).toEqual([
          { account: "work", label: "Work", default: true, connected: true },
          { account: "home", label: "Home", default: false, connected: true },
        ]);
        const search = (await meta("search_tools")({ userId: "u1" }, { query: "fm_write", limit: 10 })) as { tools: Array<Record<string, unknown>> };
        const hit = search.tools.find((t) => t.name === "fm_write");
        expect(hit?.accounts).toBe(2);
      });

      it("flag off: none of it", async () => {
        await two();
        flag.MULTI_ACCOUNT_ENABLED = false;
        const s = await meta("get_tool_schema")({ userId: "u1" }, { tool: "fm_write" });
        expect(s.accounts).toBeUndefined();
        const li = (await meta("list_integrations")({ userId: "u1" }, {})) as { integrations: Array<Record<string, unknown>> };
        expect(li.integrations.find((i) => i.name === "fakemulti")!.accounts).toBeUndefined();
      });
    });

    describe("audit", () => {
      it("records the account on the audit row, for one account and for several", async () => {
        await add("fakemulti", "work", "Work");
        await run("fm_write");
        await add("fakemulti", "home", "Home");
        await run("fm_write", "home");
        await run("fm_write"); // ACCOUNT_REQUIRED: no row resolved
        const rows = await adapter.all<{ account: string | null; success: unknown; error: string | null }>(
          "SELECT account, success, error FROM audit_log WHERE tool = 'fm_write' ORDER BY id"
        );
        expect(rows.map((r) => r.account)).toEqual(["work", "home", null]);
        expect(rows[2].error).toBe("ACCOUNT_REQUIRED");
      });

      it("flag off writes no account", async () => {
        await add("fakemulti", "work", "Work");
        flag.MULTI_ACCOUNT_ENABLED = false;
        await run("fm_write");
        const row = await adapter.get<{ account: string | null }>("SELECT account FROM audit_log WHERE tool = 'fm_write'");
        expect(row?.account).toBeNull();
      });
    });

    describe("curl_session", () => {
      const mint = (integrations = ["fakemulti"]) =>
        (metaTools.find((m) => m.name === "curl_session") as unknown as { handler: (c: unknown, a: unknown) => Promise<Record<string, unknown>> }).handler(
          { userId: "u1" },
          { integrations, expiresInSeconds: 300 }
        );

      it("pins the default account's connection id in the token", async () => {
        await two();
        const t = (await mint()).token as string;
        const def = (await listAccounts("u1", "fakemulti")).find((a) => a.isDefault)!;
        expect((await verifyCurlToken(t)).conns).toEqual({ fakemulti: def.id });
        await setDefaultAccount("u1", "fakemulti", (await listAccounts("u1", "fakemulti")).find((a) => a.account === "home")!.id);
        expect((await verifyCurlToken(t)).conns).toEqual({ fakemulti: def.id }); // minted token is unchanged
      });

      it("refuses with ACCOUNT_REQUIRED when there are two or more accounts and no default", async () => {
        await two();
        await adapter.run("UPDATE connections SET is_default = ? WHERE user_id = 'u1'", [false]);
        const r = await mint();
        expect(String(r.error)).toContain("ACCOUNT_REQUIRED");
        expect(r.token).toBeUndefined();
      });

      it("a token with no pinned connections (an old token) still verifies", async () => {
        await add("fakemulti", "work", "Work");
        flag.MULTI_ACCOUNT_ENABLED = false;
        const t = (await mint()).token as string;
        expect((await verifyCurlToken(t)).conns).toBeUndefined();
      });
    });
  });
}

describe("clevertap", () => {
  it("declares multiAccount: false so `account` is ignored and the default row is used", async () => {
    const manifest = (await import("../../plugins/clevertap/manifest")).default;
    expect(manifest.multiAccount).toBe(false);
  });
});
