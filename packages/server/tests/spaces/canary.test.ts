import { describe, it, expect, beforeEach, afterEach, beforeAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { vi } from "vitest";

let tmp: string;
vi.mock("../../src/spaces/dir", () => ({ spacesRoot: () => tmp }));

import { config } from "../../src/config";
import { db } from "../../src/db";
import { installAuditContext } from "../../src/audit/context";
import { signSession } from "../../src/auth/session";
import { registerSpaceApiRoutes } from "../../src/spaces/api";
import { getSpace, setShares, spaceContractHash, upsertSpace } from "../../src/spaces/store";
import { setPermission } from "../../src/permissions/store";
import { registry, type Plugin } from "../../src/plugins/registry";
import { validateSpaceActions } from "../../src/spaces/actions/wiring";
import { _resetRateLimitForTest } from "../../src/spaces/rate-limit";
import { upsertAttributeDef } from "../../src/identity/attributes";
import { runCanary, _setCanaryTimeoutForTest } from "../../src/spaces/actions/canary";
import { registerFixtures } from "./fixtures";
import { resetSpacesDb, seedUser, writeSpaceFiles } from "./helpers";

const ITEMS = [
  { id: "1", owner: "qa@example.com" },
  { id: "2", owner: "dev@example.com" },
  { id: "3", owner: "qa@example.com" },
];
const calls: Array<{ tool: string; userId: string; args: Record<string, unknown> }> = [];

const input = z.object({ owner: z.string(), region: z.string().optional(), n: z.number().optional(), day: z.string().optional(), kind: z.string().optional() });
const mk = (name: string, handler: (a: any) => Promise<unknown>) => ({
  name,
  description: name,
  integration: "acme-canary",
  effect: "read" as const,
  inputSchema: input,
  handler: async (c: any, a: any) => {
    calls.push({ tool: name, userId: c.userId, args: a });
    return handler(a);
  },
});
const canaryPlugin: Plugin = {
  integration: { name: "acme-canary", version: "1.0.0", auth: { type: "none" }, displayName: "Acme Canary" } as any,
  tools: [
    // Ignores the query value: returns everything.
    mk("cn_leak", async () => ({ items: ITEMS })),
    // Honours the query value.
    mk("cn_scoped", async (a) => ({ items: ITEMS.filter((i) => i.owner === a.owner) })),
    mk("cn_boom", async () => {
      throw new Error("upstream exploded");
    }),
    mk("cn_slow", async () => {
      await new Promise((r) => setTimeout(r, 300));
      return { items: [] };
    }),
    mk("cn_pick", async () => ({ first: { id: "1" } })),
  ],
};

const rowsResult = { rows: "items", fields: { id: "id" }, select: ["id"] };
const act = (tool: string, args: Record<string, unknown> = { owner: { $viewer: "email" } }, extra: Record<string, unknown> = {}) => ({
  description: tool,
  steps: [{ tool, args }],
  scope: "query",
  result: rowsResult,
  ...extra,
});

let app: FastifyInstance;
let token = "";
const sharing = (payload: Record<string, unknown>) =>
  app.inject({ method: "PATCH", url: "/api/spaces/s1/sharing", headers: { authorization: `Bearer ${token}` }, payload });

async function deploy(actionsInput: unknown) {
  const v = await validateSpaceActions(actionsInput);
  if (!v.ok) throw new Error(JSON.stringify(v.errors));
  await upsertSpace({ name: "s1", ownerId: "u1", title: "Orders", tools: v.tools, actions: v.actions, visibility: "users" });
  await setShares("s1", "u1", ["qa@example.com"]);
}
const enable = async () => sharing({ delegate_access: true, tools_hash: spaceContractHash((await getSpace("s1"))!) });
const mode = async () => (await getSpace("s1"))!.accessMode;

beforeAll(() => {
  registerFixtures();
  registry.register(canaryPlugin);
});

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spaces-canary-"));
  calls.length = 0;
  _setCanaryTimeoutForTest(null);
  await resetSpacesDb();
  for (const t of ["user_groups", "user_attributes", "identity_attributes", "audit_payload"]) await db.exec(`DELETE FROM ${t}`);
  _resetRateLimitForTest();
  config.SPACES_DELEGATED_RAW_CALLS = false;
  await seedUser("u1", "dev@example.com");
  await seedUser("u2", "qa@example.com");
  token = await signSession({ userId: "u1", email: "dev@example.com" });
  await setPermission({ userId: "u1", capability: "spaces.delegate_access", effect: "allow", grantedBy: "admin" });
  writeSpaceFiles(tmp, "s1", { "index.html": "<p>s1</p>" });
  app = Fastify();
  installAuditContext(app);
  await registerSpaceApiRoutes(app);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  _setCanaryTimeoutForTest(null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("canary at enable", () => {
  it("blocks enabling when a query-scoped action returns rows for a viewer who does not exist", async () => {
    await deploy({ leaky: act("cn_leak") });
    const res = await enable();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      code: "CANARY_FAILED",
      message: "These actions returned rows for a viewer who does not exist: leaky. Their query does not restrict rows to the viewer.",
      actions: [{ action: "leaky", rows: 3 }],
    });
    expect(await mode()).toBe("viewer");
    const audits = await db.all<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'SPACE_DELEGATION%'");
    expect(audits).toEqual([]);
  });

  it("passes when the tool filters by the query value, and reports it as checked", async () => {
    await deploy({ scoped: act("cn_scoped") });
    const res = await enable();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ delegate_access: true, canary: { checked: ["scoped"], unchecked: [] } });
    expect(await mode()).toBe("owner");
    // The synthetic viewer, run as the owner.
    expect(calls).toHaveLength(1);
    expect(calls[0].userId).toBe("u1");
    expect(calls[0].args.owner).toMatch(/^canary-[0-9a-f]{16}@canary\.invalid$/);
  });

  it("audits the canary call as the owner's row for the Space, marked as a canary", async () => {
    await deploy({ scoped: act("cn_scoped") });
    expect((await enable()).statusCode).toBe(200);
    const rows = await db.all<{ user_id: string; client_name: string | null; space_action: string | null; tool: string }>(
      "SELECT user_id, client_name, space_action, tool FROM audit_log WHERE action = 'EXECUTE'"
    );
    expect(rows).toEqual([{ user_id: "u1", client_name: "space:s1", space_action: "scoped (canary)", tool: "cn_scoped" }]);
  });

  it("reports an action that errors as unchecked with the outcome code, and does not block", async () => {
    await deploy({ scoped: act("cn_scoped"), broken: act("cn_boom") });
    const res = await enable();
    expect(res.statusCode).toBe(200);
    expect(res.json().canary).toEqual({ checked: ["scoped"], unchecked: [{ action: "broken", reason: "UPSTREAM_ERROR" }] });
  });

  it("reports a pick result as unchecked", async () => {
    await deploy({
      one: { ...act("cn_pick"), result: { pick: { id: "first.id" } } },
    });
    const res = await enable();
    expect(res.statusCode).toBe(200);
    expect(res.json().canary).toEqual({ checked: [], unchecked: [{ action: "one", reason: "returns a single result, not rows" }] });
  });

  it("reports a call that takes too long as TIMEOUT", async () => {
    _setCanaryTimeoutForTest(40);
    await deploy({ slow: act("cn_slow") });
    const res = await enable();
    expect(res.statusCode).toBe(200);
    expect(res.json().canary.unchecked).toEqual([{ action: "slow", reason: "TIMEOUT" }]);
  });

  it("runs no calls for a Space without a query-scoped read action", async () => {
    await deploy({
      all: { description: "all", steps: [{ tool: "cn_leak", args: { owner: "x" } }], scope: "all_viewers", result: rowsResult },
    });
    const res = await enable();
    expect(res.statusCode).toBe(200);
    expect(res.json().canary).toEqual({ checked: [], unchecked: [] });
    expect(calls).toHaveLength(0);
  });

  it("also runs when the owner confirms again after a contract change", async () => {
    await deploy({ scoped: act("cn_scoped") });
    expect((await enable()).statusCode).toBe(200);
    await deploy({ leaky: act("cn_leak") });
    const again = await enable();
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe("CANARY_FAILED");
  });

  it("does not run for turning delegation off", async () => {
    await deploy({ scoped: act("cn_scoped") });
    expect((await enable()).statusCode).toBe(200);
    calls.length = 0;
    const off = await sharing({ delegate_access: false });
    expect(off.statusCode).toBe(200);
    expect(off.json().canary).toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});

describe("runCanary samples", () => {
  it("gives every referenced attribute a random value, a list for string[], and samples required params only", async () => {
    await upsertAttributeDef("region", { label: "Region", type: "string", allowedValues: null, idpClaim: null }, "admin");
    await upsertAttributeDef("teams", { label: "Teams", type: "string[]", allowedValues: null, idpClaim: null }, "admin");
    await deploy({
      scoped: act(
        "cn_scoped",
        { owner: { $viewer: "email" }, region: { $viewer: "attrs.region" }, n: { $param: "n" }, day: { $param: "day" }, kind: { $param: "kind" } },
        {
          params: {
            n: { type: "integer", min: 7 },
            day: { type: "date" },
            kind: { type: "enum", values: ["b", "a"] },
            skipped: { type: "string", maxLength: 10, optional: true },
          },
          when: { left: { $viewer: "attrs.teams" }, op: "contains", right: "x" },
        }
      ),
    });
    const space = (await getSpace("s1"))!;
    const report = await runCanary(space, "u1");
    expect(report).toEqual({ checked: ["scoped"], unchecked: [], failed: [] });
    expect(calls).toHaveLength(1);
    const a = calls[0].args;
    expect(a.region).toMatch(/^canary_[0-9a-f]{16}$/);
    expect(a.n).toBe(7);
    expect(a.kind).toBe("b");
    expect(a.day).toBe(new Date().toISOString().slice(0, 10));
  });
});
