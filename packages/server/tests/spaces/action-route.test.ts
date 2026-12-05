import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";

let tmp: string;
vi.mock("../../src/spaces/dir", () => ({ spacesRoot: () => tmp }));

import { config } from "../../src/config";
import { db } from "../../src/db";
import { installAuditContext } from "../../src/audit/context";
import { signSession } from "../../src/auth/session";
import { registerSpaceApiRoutes } from "../../src/spaces/api";
import { getSpace, setShares, spaceContractHash, toolsHash, updateSpaceMeta, upsertSpace } from "../../src/spaces/store";
import { delegationFor } from "../../src/spaces/delegation";
import { writeApprovals } from "../../src/spaces/approvals";
import { storeToken } from "../../src/auth/tokens";
import { setPermission } from "../../src/permissions/store";
import { registry, type Plugin } from "../../src/plugins/registry";
import { validateSpaceActions } from "../../src/spaces/actions/wiring";
import { _resetRateLimitForTest } from "../../src/spaces/rate-limit";
import { executeSingle } from "../../src/mcp/meta-tools";
import { replaceAdminIdentity, replaceIdpIdentity } from "../../src/identity/store";
import { upsertAttributeDef, spacesReferencingAttribute } from "../../src/identity/attributes";
import { registerFixtures } from "./fixtures";
import { resetSpacesDb, seedUser, writeSpaceFiles } from "./helpers";

// Synthetic upstream: rows owned by people, a write, a destructive tool, and a
// tool that talks to a local HTTP server.
const calls: Array<{ tool: string; userId: string; args: unknown }> = [];
let upstreamStatus = 200;
let server: http.Server;
let serverUrl = "";

const ROWS = [
  ["order_id", "owner_email", "status"],
  ["1", "qa@example.com", "open"],
  ["2", "dev@example.com", "open"],
  ["3", "QA@example.com", "closed"],
];

const dataPlugin: Plugin = {
  integration: { name: "acme-data", version: "1.0.0", auth: { type: "none" }, displayName: "Acme Data" } as any,
  tools: [
    {
      name: "data_rows",
      description: "Rows",
      integration: "acme-data",
      effect: "read",
      inputSchema: z.object({ range: z.string() }),
      handler: async (c: any, a: any) => {
        calls.push({ tool: "data_rows", userId: c.userId, args: a });
        return { values: ROWS };
      },
    },
    {
      name: "data_add",
      description: "Add",
      integration: "acme-data",
      effect: "write",
      inputSchema: z.object({ owner: z.string(), total: z.number() }),
      handler: async (c: any, a: any) => {
        calls.push({ tool: "data_add", userId: c.userId, args: a });
        return { added: true };
      },
    },
    {
      name: "data_wipe",
      description: "Wipe",
      integration: "acme-data",
      effect: "destructive",
      inputSchema: z.object({ id: z.string() }),
      handler: async (c: any, a: any) => {
        calls.push({ tool: "data_wipe", userId: c.userId, args: a });
        return { wiped: true };
      },
    },
  ],
};

// OAuth so that ctx.http sends a real request; each test stores a token first.
const netPlugin: Plugin = {
  integration: {
    name: "acme-net",
    version: "1.0.0",
    auth: { type: "oauth2", authorizationUrl: "https://auth.example.com/a", tokenUrl: "https://auth.example.com/t", scopes: [] },
    displayName: "Acme Net",
  } as any,
  tools: [
    {
      name: "data_http",
      description: "Fetch items",
      integration: "acme-net",
      effect: "read",
      inputSchema: z.object({ url: z.string() }),
      handler: async (c: any, a: any) => {
        const r = await c.http(a.url);
        return { items: ((await r.json()) as any).items ?? [] };
      },
    },
  ],
};

const ACTIONS_INPUT = {
  my_rows: {
    description: "Your rows",
    params: { status: { type: "enum", values: ["open", "closed"], optional: true } },
    steps: [{ tool: "data_rows", args: { range: "A:C" } }],
    scope: "result",
    result: {
      rows: "values",
      header: ["order_id", { name: "owner_email", type: "email" }, "status"],
      where: {
        all: [
          { left: { $field: "owner_email" }, op: "eq", right: { $viewer: "email" } },
          { left: { $field: "status" }, op: "eq", right: { $param: "status" }, optional: true },
        ],
      },
      select: ["order_id", "status"],
    },
  },
  add_row: {
    description: "Add a row in your name",
    params: { total: { type: "number", min: 0, max: 100 } },
    steps: [{ tool: "data_add", args: { owner: { $viewer: "email" }, total: { $param: "total" } } }],
  },
  wipe: {
    description: "Wipe a row",
    params: { id: { type: "id" } },
    when: { left: { $viewer: "groups" }, op: "contains", right: "wb:ops" },
    steps: [{ tool: "data_wipe", args: { id: { $param: "id" } } }],
  },
  by_group: {
    description: "Rows for the sales group",
    when: { left: { $viewer: "groups" }, op: "contains", right: "idp:sales" },
    steps: [{ tool: "data_rows", args: { range: "A:C" } }],
    scope: "all_viewers",
    result: { rows: "values", header: ["order_id", "owner_email", "status"], select: ["order_id"] },
  },
};

let app: FastifyInstance;
const tokens: Record<string, string> = {};
const as = (u: string) => ({ authorization: `Bearer ${tokens[u]}` });
const prev = { raw: config.SPACES_DELEGATED_RAW_CALLS, age: config.IDENTITY_MAX_AGE_HOURS, payload: config.AUDIT_PAYLOAD };

const action = (user: string, body: Record<string, unknown>, name = "s1") =>
  app.inject({ method: "POST", url: `/api/spaces/${name}/action`, headers: as(user), payload: body });
const detail = (user: string, name = "s1") => app.inject({ method: "GET", url: `/api/spaces/${name}`, headers: as(user) });
const sharing = (user: string, payload: Record<string, unknown>) =>
  app.inject({ method: "PATCH", url: "/api/spaces/s1/sharing", headers: as(user), payload });

async function consent(user: string, name = "s1") {
  const d = await detail(user, name);
  expect(d.statusCode).toBe(200);
  const res = await app.inject({
    method: "POST",
    url: `/api/spaces/${name}/consent`,
    headers: as(user),
    payload: { consent_hash: d.json().consent_hash },
  });
  expect(res.statusCode).toBe(200);
}

async function deploy(actionsInput: unknown = ACTIONS_INPUT) {
  const v = await validateSpaceActions(actionsInput);
  if (!v.ok) throw new Error(JSON.stringify(v.errors));
  await upsertSpace({ name: "s1", ownerId: "u1", title: "Orders", tools: v.tools, actions: v.actions, visibility: "users" });
  await setShares("s1", "u1", ["qa@example.com", "ops@example.com"]);
  return v;
}

/** Turn delegation on as the owner, confirming the current contract. */
async function delegate() {
  await setPermission({ userId: "u1", capability: "spaces.delegate_access", effect: "allow", grantedBy: "admin" });
  const cur = (await getSpace("s1"))!;
  const r = await updateSpaceMeta("s1", "u1", { accessMode: "owner", confirmDelegation: true, expectedToolsHash: spaceContractHash(cur) });
  expect(r).toMatchObject({ space: { accessMode: "owner" } });
}

const execRows = () =>
  db.all<{ user_id: string; actor_user_id: string | null; client_name: string | null; tool: string; success: unknown; error: string | null; space_action: string | null }>(
    "SELECT user_id, actor_user_id, client_name, tool, success, error, space_action FROM audit_log WHERE action = 'EXECUTE' ORDER BY id"
  );

beforeAll(async () => {
  registerFixtures();
  registry.register(dataPlugin);
  registry.register(netPlugin);
  server = http.createServer((_req, res) => {
    res.statusCode = upstreamStatus;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(upstreamStatus === 200 ? { items: [{ name: "n1" }] } : { message: "forbidden" }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spaces-action-"));
  calls.length = 0;
  upstreamStatus = 200;
  await resetSpacesDb();
  for (const t of ["user_groups", "user_attributes", "identity_attributes", "audit_payload"]) await db.exec(`DELETE FROM ${t}`);
  _resetRateLimitForTest();
  config.SPACES_DELEGATED_RAW_CALLS = false;
  for (const [id, email] of [
    ["u1", "dev@example.com"],
    ["u2", "qa@example.com"],
    ["u3", "ops@example.com"],
  ]) {
    await seedUser(id, email);
    tokens[id] = await signSession({ userId: id, email });
  }
  writeSpaceFiles(tmp, "s1", { "index.html": "<p>s1</p>" });
  await deploy();
  app = Fastify();
  installAuditContext(app);
  await registerSpaceApiRoutes(app);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  config.SPACES_DELEGATED_RAW_CALLS = prev.raw;
  config.IDENTITY_MAX_AGE_HOURS = prev.age;
  config.AUDIT_PAYLOAD = prev.payload;
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("POST /:name/call on a Space with actions", () => {
  it("refuses everyone, the owner included, with ACTIONS_ONLY", async () => {
    for (const u of ["u1", "u2"]) {
      const res = await app.inject({ method: "POST", url: "/api/spaces/s1/call", headers: as(u), payload: { tool: "data_rows", args: { range: "A:C" } } });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: "ACTIONS_ONLY", message: expect.stringContaining("workbench.action") });
    }
    expect(calls).toHaveLength(0);
  });

  it("still serves a Space without actions as before", async () => {
    await upsertSpace({ name: "s2", ownerId: "u1", title: "Raw", tools: ["data_rows"], visibility: "org" });
    writeSpaceFiles(tmp, "s2", { "index.html": "x" });
    await consent("u1", "s2");
    const res = await app.inject({ method: "POST", url: "/api/spaces/s2/call", headers: as("u1"), payload: { tool: "data_rows", args: { range: "A:C" } } });
    expect(res.statusCode).toBe(200);
  });
});

describe("POST /:name/action", () => {
  it("needs a consent to the current contract, and asks again when the actions change", async () => {
    const denied = await action("u2", { action: "my_rows" });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe("CONSENT_REQUIRED");
    await consent("u2");
    expect((await action("u2", { action: "my_rows" })).statusCode).toBe(200);
    // The owner edits an action: the viewer's approval no longer matches.
    await deploy({ ...ACTIONS_INPUT, my_rows: { ...ACTIONS_INPUT.my_rows, description: "Changed" } });
    const again = await action("u2", { action: "my_rows" });
    expect(again.statusCode).toBe(403);
    expect(again.json().code).toBe("CONSENT_REQUIRED");
  });

  it("returns only the viewer's rows and only the selected columns, with fixed arguments", async () => {
    await consent("u2");
    const res = await action("u2", { action: "my_rows", params: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ rows: [{ order_id: "1", status: "open" }, { order_id: "3", status: "closed" }] });
    expect(calls).toEqual([{ tool: "data_rows", userId: "u2", args: { range: "A:C" } }]);
    const filtered = await action("u2", { action: "my_rows", params: { status: "closed" } });
    expect(filtered.json()).toEqual({ rows: [{ order_id: "3", status: "closed" }] });
  });

  it("a write action fills arguments from the viewer and params, and answers { ok: true }", async () => {
    await consent("u2");
    const res = await action("u2", { action: "add_row", params: { total: 5 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(calls).toEqual([{ tool: "data_add", userId: "u2", args: { owner: "qa@example.com", total: 5 } }]);
  });

  it("unknown params and wrong types are INVALID_PARAMS with the param name", async () => {
    await consent("u2");
    const bad = await action("u2", { action: "add_row", params: { total: "5" } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ code: "INVALID_PARAMS", param: "total", action: "add_row" });
    const extra = await action("u2", { action: "add_row", params: { total: 5, owner: "evil@example.com" } });
    expect(extra.statusCode).toBe(400);
    expect(extra.json()).toMatchObject({ code: "INVALID_PARAMS", param: "owner" });
    expect(calls).toHaveLength(0);
  });

  it("body shape: action must be a string, confirmed a boolean, top-level account refused", async () => {
    await consent("u2");
    expect((await action("u2", {})).json().code).toBe("INVALID_ARGS");
    expect((await action("u2", { action: "my_rows", confirmed: "yes" })).json().code).toBe("INVALID_ARGS");
    const flag = config as unknown as { MULTI_ACCOUNT_ENABLED: boolean };
    flag.MULTI_ACCOUNT_ENABLED = true;
    try {
      const res = await action("u2", { action: "my_rows", account: "work" });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("ACCOUNT_NOT_ALLOWED");
    } finally {
      flag.MULTI_ACCOUNT_ENABLED = false;
    }
  });

  it("an unknown action and a false `when` are the same answer", async () => {
    await consent("u2");
    const unknown = await action("u2", { action: "nope" });
    const gated = await action("u2", { action: "wipe", params: { id: "x1" } });
    for (const r of [unknown, gated]) {
      expect(r.statusCode).toBe(403);
      expect(r.json()).toMatchObject({ code: "ACTION_DENIED", message: "This action is not available." });
    }
    expect(calls).toHaveLength(0);
    // Also for a Space without actions at all.
    await upsertSpace({ name: "s2", ownerId: "u1", title: "Raw", tools: ["data_rows"], visibility: "org" });
    writeSpaceFiles(tmp, "s2", { "index.html": "x" });
    await consent("u2", "s2");
    expect((await action("u2", { action: "my_rows" }, "s2")).json().code).toBe("ACTION_DENIED");
  });

  it("an unknown action and a `when` denial have byte-identical bodies, with no integration or tool", async () => {
    await consent("u2");
    const unknown = await action("u2", { action: "wipe_nope" });
    const gated = await action("u2", { action: "wipe", params: { id: "x1" } });
    expect(unknown.statusCode).toBe(403);
    expect(gated.statusCode).toBe(403);
    const a = unknown.json();
    const b = gated.json();
    expect(Object.keys(a).sort()).toEqual(["action", "code", "message"]);
    expect(Object.keys(b).sort()).toEqual(["action", "code", "message"]);
    expect({ ...b, action: "x" }).toEqual({ ...a, action: "x" });
    // Same shape with the same action name too.
    expect(a).toEqual({ code: "ACTION_DENIED", message: "This action is not available.", action: "wipe_nope" });
    expect(b).toEqual({ code: "ACTION_DENIED", message: "This action is not available.", action: "wipe" });
  });

  it("takes the rate limit token before the action lookup: an unknown action is limited too", async () => {
    await consent("u2");
    let last = await action("u2", { action: "nope" });
    for (let i = 0; i < 70; i++) last = await action("u2", { action: "nope" });
    expect(last.statusCode).toBe(429);
    expect(last.json()).toMatchObject({ code: "RATE_LIMITED", action: "nope" });
    expect(last.json().integration).toBeUndefined();
    expect(last.json().tool).toBeUndefined();
  });

  it("checks `when` before asking for confirmation: a viewer who fails it never sees a prompt", async () => {
    await consent("u2");
    await consent("u3");
    // u2 is not in wb:ops: denied, not 428.
    expect((await action("u2", { action: "wipe", params: { id: "x1" } })).json().code).toBe("ACTION_DENIED");
    // Bad params are also reported before the prompt.
    await replaceAdminIdentity("u3", ["ops"], {});
    expect((await action("u3", { action: "wipe", params: { id: "bad id!" } })).json()).toMatchObject({ code: "INVALID_PARAMS", param: "id" });
    // A viewer who passes gets the prompt, then runs it once confirmed.
    const ask = await action("u3", { action: "wipe", params: { id: "x1" } });
    expect(ask.statusCode).toBe(428);
    expect(ask.json()).toMatchObject({ code: "CONFIRMATION_REQUIRED", action: "wipe", tool: "data_wipe", integration: "acme-data" });
    expect(calls).toHaveLength(0);
    const done = await action("u3", { action: "wipe", params: { id: "x1" }, confirmed: true });
    expect(done.statusCode).toBe(200);
    expect(calls).toEqual([{ tool: "data_wipe", userId: "u3", args: { id: "x1" } }]);
  });

  it("a destructive tool asks even when its stored mode is auto; a write asks when set to ask", async () => {
    await replaceAdminIdentity("u3", ["ops"], {});
    await writeApprovals("s1", "u3", { data_wipe: "auto" }, { data_wipe: "ask" });
    await consent("u3");
    // The stored mode is auto, but the tool is destructive.
    expect((await action("u3", { action: "wipe", params: { id: "x1" } })).statusCode).toBe(428);
    // A write defaults to auto: it runs; set to ask it prompts.
    expect((await action("u3", { action: "add_row", params: { total: 1 } })).statusCode).toBe(200);
    await writeApprovals("s1", "u3", { data_add: "ask" }, { data_add: "auto" });
    await consent("u3");
    const ask = await action("u3", { action: "add_row", params: { total: 1 } });
    expect(ask.statusCode).toBe(428);
    expect(ask.json()).toMatchObject({ code: "CONFIRMATION_REQUIRED", action: "add_row", tool: "data_add" });
  });

  it("a stale provider identity is REAUTH_REQUIRED, only for actions that read groups or attributes", async () => {
    await consent("u2");
    await replaceIdpIdentity("u2", ["sales"], {}, 1_000); // synced long ago
    config.IDENTITY_MAX_AGE_HOURS = 1;
    const stale = await action("u2", { action: "by_group" });
    expect(stale.statusCode).toBe(401);
    expect(stale.json()).toMatchObject({ code: "REAUTH_REQUIRED", action: "by_group" });
    // email-only actions do not care.
    expect((await action("u2", { action: "my_rows" })).statusCode).toBe(200);
    // Fresh again.
    await replaceIdpIdentity("u2", ["sales"], {}, Date.now());
    expect((await action("u2", { action: "by_group" })).statusCode).toBe(200);
    // Check off.
    await replaceIdpIdentity("u2", ["sales"], {}, 1_000);
    config.IDENTITY_MAX_AGE_HOURS = 0;
    expect((await action("u2", { action: "by_group" })).statusCode).toBe(200);
  });

  it("an upstream non-2xx is UPSTREAM_ERROR (strict HTTP), never an empty result", async () => {
    const v = await validateSpaceActions({
      net: {
        description: "n",
        steps: [{ tool: "data_http", args: { url: serverUrl } }],
        scope: "all_viewers",
        result: { rows: "items", fields: { name: "name" }, select: ["name"] },
      },
    });
    if (!v.ok) throw new Error(JSON.stringify(v.errors));
    await upsertSpace({ name: "s1", ownerId: "u1", title: "Orders", tools: v.tools, actions: v.actions, visibility: "users" });
    await storeToken("u2", "acme-net", { accessToken: "tok-abc", scopes: "" });
    await consent("u2");
    expect((await action("u2", { action: "net" })).json()).toEqual({ rows: [{ name: "n1" }] });
    upstreamStatus = 403;
    const res = await action("u2", { action: "net" });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ code: "UPSTREAM_ERROR", action: "net" });
    expect(JSON.stringify(res.json())).not.toContain("forbidden");
  });

  it("the audit row carries the action and the Space; payload capture records the params, not the arguments", async () => {
    config.AUDIT_PAYLOAD = "args";
    await consent("u2");
    await db.exec("DELETE FROM audit_log");
    expect((await action("u2", { action: "add_row", params: { total: 7 } })).statusCode).toBe(200);
    const rows = await execRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: "u2", actor_user_id: null, client_name: "space:s1", tool: "data_add", space_action: "add_row" });
    const payload = await db.get<{ args: string }>("SELECT p.args FROM audit_payload p JOIN audit_log a ON a.id = p.audit_id WHERE a.tool = 'data_add'");
    expect(JSON.parse(payload!.args)).toEqual({ total: 7 });
  });

  it("the viewer's rate limit applies", async () => {
    await consent("u2");
    let last = 200;
    for (let i = 0; i < 70; i++) last = (await action("u2", { action: "add_row", params: { total: 1 } })).statusCode;
    expect(last).toBe(429);
  });

  it("a Space that cannot be opened is a 404", async () => {
    expect((await action("u2", { action: "my_rows" }, "missing")).statusCode).toBe(404);
  });
});

describe("POST /:name/action, delegated", () => {
  beforeEach(async () => {
    await delegate();
    await consent("u2");
    await consent("u1");
    await db.exec("DELETE FROM audit_log");
  });

  it("runs with the owner's access, the viewer's identity, and audits both ids and the action", async () => {
    const res = await action("u2", { action: "my_rows" });
    expect(res.statusCode).toBe(200);
    // The viewer's rows, fetched as the owner.
    expect(res.json()).toEqual({ rows: [{ order_id: "1", status: "open" }, { order_id: "3", status: "closed" }] });
    expect(calls).toEqual([{ tool: "data_rows", userId: "u1", args: { range: "A:C" } }]);
    expect(await execRows()).toMatchObject([
      { user_id: "u1", actor_user_id: "u2", client_name: "space:s1", tool: "data_rows", space_action: "my_rows" },
    ]);
  });

  it("the owner opening their own Space runs as themselves", async () => {
    const res = await action("u1", { action: "my_rows" });
    expect(res.statusCode).toBe(200);
    expect(calls[0].userId).toBe("u1");
    expect((await execRows())[0]).toMatchObject({ user_id: "u1", actor_user_id: null, space_action: "my_rows" });
  });

  it("changed actions pause delegation (DELEGATION_OFF tools_changed, audited with the action) until the owner confirms", async () => {
    await deploy({ ...ACTIONS_INPUT, my_rows: { ...ACTIONS_INPUT.my_rows, description: "Changed" } });
    const cur = (await getSpace("s1"))!;
    expect(cur.accessMode).toBe("owner");
    await consent("u2");
    const res = await action("u2", { action: "my_rows" });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "DELEGATION_OFF", reason: "tools_changed", action: "my_rows" });
    expect(calls).toHaveLength(0);
    expect(await execRows()).toMatchObject([
      { user_id: "u1", actor_user_id: "u2", tool: "data_rows", error: "DELEGATION_OFF", space_action: "my_rows" },
    ]);
    // The owner confirms the new contract: resumes.
    const r = await updateSpaceMeta("s1", "u1", { accessMode: "owner", confirmDelegation: true, expectedToolsHash: spaceContractHash(cur) });
    expect(r).toMatchObject({ space: { accessMode: "owner" } });
    await consent("u2");
    expect((await action("u2", { action: "my_rows" })).statusCode).toBe(200);
  });

  it("refusals after the delegation step (when, params) are audited with the action", async () => {
    expect((await action("u2", { action: "wipe", params: { id: "x1" } })).json().code).toBe("ACTION_DENIED");
    expect((await action("u2", { action: "add_row", params: { total: "x" } })).json().code).toBe("INVALID_PARAMS");
    expect(await execRows()).toMatchObject([
      { user_id: "u1", actor_user_id: "u2", tool: "data_wipe", error: "ACTION_DENIED", space_action: "wipe" },
      { user_id: "u1", actor_user_id: "u2", tool: "data_add", error: "INVALID_PARAMS", space_action: "add_row" },
    ]);
    expect(calls).toHaveLength(0);
  });

  it("a confirmation prompt for a delegated viewer is audited as a refusal", async () => {
    await replaceAdminIdentity("u2", ["ops"], {});
    const res = await action("u2", { action: "wipe", params: { id: "x1" } });
    expect(res.statusCode).toBe(428);
    expect((await execRows())[0]).toMatchObject({ actor_user_id: "u2", error: "CONFIRMATION_REQUIRED", space_action: "wipe" });
  });
});

describe("delegation needs actions", () => {
  beforeEach(async () => {
    await upsertSpace({ name: "s1", ownerId: "u1", title: "Raw", tools: ["data_rows"], visibility: "users" });
    await setShares("s1", "u1", ["qa@example.com"]);
    await setPermission({ userId: "u1", capability: "spaces.delegate_access", effect: "allow", grantedBy: "admin" });
  });

  it("refuses to turn delegation on for a Space without actions (ACTIONS_REQUIRED), unless the legacy flag is on", async () => {
    const cur = (await getSpace("s1"))!;
    const res = await sharing("u1", { delegate_access: true, tools_hash: spaceContractHash(cur) });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "ACTIONS_REQUIRED" });
    expect((await getSpace("s1"))!.accessMode).toBe("viewer");
    config.SPACES_DELEGATED_RAW_CALLS = true;
    expect((await sharing("u1", { delegate_access: true, tools_hash: spaceContractHash(cur) })).statusCode).toBe(200);
  });

  it("a stored delegated Space without actions is off with reason actions_required, and a raw call is refused", async () => {
    const cur = (await getSpace("s1"))!;
    config.SPACES_DELEGATED_RAW_CALLS = true;
    expect((await sharing("u1", { delegate_access: true, tools_hash: spaceContractHash(cur) })).statusCode).toBe(200);
    config.SPACES_DELEGATED_RAW_CALLS = false;
    expect(await delegationFor((await getSpace("s1"))!)).toEqual({
      mode: "off",
      reason: "actions_required",
      message: "This Space needs actions before it can run with shared access.",
    });
    await consent("u2");
    const res = await app.inject({ method: "POST", url: "/api/spaces/s1/call", headers: as("u2"), payload: { tool: "data_rows", args: { range: "A:C" } } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "DELEGATION_OFF", reason: "actions_required" });
  });

  it("enables with actions and the contract hash; the plain tool hash is refused", async () => {
    await deploy();
    const cur = (await getSpace("s1"))!;
    const wrong = await sharing("u1", { delegate_access: true, tools_hash: toolsHash(cur.tools) });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json().code).toBe("TOOLS_CHANGED");
    const ok = await sharing("u1", { delegate_access: true, tools_hash: spaceContractHash(cur) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ delegate_access: true, delegation_suspended: false });
    expect((await detail("u1")).json().tools_hash).toBe(spaceContractHash(cur));
  });
});

describe("GET /:name with actions", () => {
  it("lists the actions for a viewer without the definition, and with it for the owner", async () => {
    const viewer = (await detail("u2")).json();
    expect(viewer.has_actions).toBe(true);
    expect(viewer.tools.map((t: any) => t.name)).toEqual(["data_add", "data_rows", "data_wipe"]);
    expect(viewer.actions.map((a: any) => a.name)).toEqual(["add_row", "by_group", "my_rows", "wipe"]);
    const mine = viewer.actions.find((a: any) => a.name === "my_rows");
    expect(mine).toEqual({
      name: "my_rows",
      description: "Your rows",
      params: { status: { type: "enum", values: ["open", "closed"], optional: true } },
      tool: "data_rows",
      integration: "acme-data",
      integrationName: "Acme Data",
      effect: "read",
      scope: "result",
      approval: null,
      flags: ["no_when"],
    });
    expect(viewer.actions.find((a: any) => a.name === "wipe")).toMatchObject({
      effect: "destructive",
      approval: "ask",
      flags: expect.arrayContaining(["write_without_fail_if"]),
    });
    expect(viewer.actions.every((a: any) => !("definition" in a))).toBe(true);
    expect(viewer.tools_hash).toBeUndefined();

    const owner = (await detail("u1")).json();
    const def = owner.actions.find((a: any) => a.name === "my_rows").definition;
    expect(def.steps[0]).toEqual({ tool: "data_rows", args: { range: "A:C" } });
    expect(owner.tools_hash).toBe(spaceContractHash((await getSpace("s1"))!));
  });

  it("flags match the validator, and a Space without actions has none", async () => {
    const v = await validateSpaceActions((await getSpace("s1"))!.actions);
    if (!v.ok) throw new Error("invalid");
    const d = (await detail("u2")).json();
    for (const a of d.actions) expect(a.flags).toEqual(v.flags[a.name]);
    await upsertSpace({ name: "s2", ownerId: "u1", title: "Raw", tools: ["data_rows"], visibility: "org" });
    writeSpaceFiles(tmp, "s2", { "index.html": "x" });
    const raw = (await detail("u2", "s2")).json();
    expect(raw.has_actions).toBe(false);
    expect(raw.actions).toEqual([]);
  });
});

describe("strict HTTP on the execution path", () => {
  it("with strictHttp an upstream 403 is UPSTREAM_STATUS; without it the handler's empty result stands", async () => {
    await storeToken("u1", "acme-net", { accessToken: "tok-abc", scopes: "" });
    upstreamStatus = 403;
    const strict = await executeSingle("u1", "data_http", { url: serverUrl }, new Map(), { strictHttp: true });
    expect(strict).toMatchObject({ error: "UPSTREAM_STATUS", message: "Upstream answered 403." });
    const loose = await executeSingle("u1", "data_http", { url: serverUrl }, new Map());
    expect(loose).toEqual({ result: { items: [] } });
    upstreamStatus = 200;
    expect(await executeSingle("u1", "data_http", { url: serverUrl }, new Map(), { strictHttp: true })).toEqual({
      result: { items: [{ name: "n1" }] },
    });
  });
});

describe("spacesReferencingAttribute", () => {
  it("finds Spaces whose actions reference attrs.<key>", async () => {
    await upsertAttributeDef("region", { label: "Region", type: "string", allowedValues: null, idpClaim: null }, "admin");
    expect(await spacesReferencingAttribute("region")).toEqual([]);
    const v = await validateSpaceActions({
      mine: {
        description: "x",
        steps: [{ tool: "data_rows", args: { range: { $viewer: "attrs.region" } } }],
        scope: "query",
        result: { rows: "values", header: ["order_id"], select: ["order_id"] },
      },
    });
    if (!v.ok) throw new Error(JSON.stringify(v.errors));
    await upsertSpace({ name: "s9", ownerId: "u1", title: "A", tools: v.tools, actions: v.actions, visibility: "org" });
    expect(await spacesReferencingAttribute("region")).toEqual(["s9"]);
    expect(await spacesReferencingAttribute("reg")).toEqual([]);
  });
});
