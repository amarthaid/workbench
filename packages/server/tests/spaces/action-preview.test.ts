import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";

let tmp: string;
vi.mock("../../src/spaces/dir", () => ({ spacesRoot: () => tmp }));

import { config } from "../../src/config";
import { db } from "../../src/db";
import { installAuditContext } from "../../src/audit/context";
import { signSession } from "../../src/auth/session";
import { registerSpaceApiRoutes } from "../../src/spaces/api";
import { getSpace, setShares, upsertSpace } from "../../src/spaces/store";
import { registry, type Plugin } from "../../src/plugins/registry";
import { validateSpaceActions } from "../../src/spaces/actions/wiring";
import { RATE_CAPACITY, _resetRateLimitForTest, takeToken } from "../../src/spaces/rate-limit";
import { replaceAdminIdentity } from "../../src/identity/store";
import { upsertAttributeDef } from "../../src/identity/attributes";
import { registerFixtures } from "./fixtures";
import { resetSpacesDb, seedUser, writeSpaceFiles } from "./helpers";

const LONG = "x".repeat(300);
// The "owner" column holds a display name, not an email: the case the preview exists to expose.
const PEOPLE = [
  { id: "1", owner: "Dev Person", email: "dev@example.com" },
  { id: "2", owner: "QA Person", email: "qa@example.com" },
  { id: "3", owner: LONG, email: "qa@example.com" },
  { id: "4", owner: "d", email: "x@example.com" },
  { id: "5", owner: "e", email: "y@example.com" },
  { id: "6", owner: "f", email: "z@example.com" },
];
const calls: Array<{ tool: string; userId: string; args: Record<string, unknown> }> = [];

const plugin: Plugin = {
  integration: { name: "acme-prev", version: "1.0.0", auth: { type: "none" }, displayName: "Acme Preview" } as any,
  tools: [
    {
      name: "pv_people",
      description: "People",
      integration: "acme-prev",
      effect: "read",
      inputSchema: z.object({ q: z.string().optional() }),
      handler: async (c: any, a: any) => {
        calls.push({ tool: "pv_people", userId: c.userId, args: a });
        return { items: PEOPLE };
      },
    },
    {
      name: "pv_mine",
      description: "Query scoped",
      integration: "acme-prev",
      effect: "read",
      inputSchema: z.object({ owner: z.string() }),
      handler: async (c: any, a: any) => {
        calls.push({ tool: "pv_mine", userId: c.userId, args: a });
        return { items: PEOPLE.filter((p) => p.email === a.owner) };
      },
    },
    {
      name: "pv_add",
      description: "Write",
      integration: "acme-prev",
      effect: "write",
      inputSchema: z.object({ owner: z.string() }),
      handler: async () => ({ added: true }),
    },
  ],
};

const ACTIONS = {
  by_email: {
    description: "Rows matched on email",
    steps: [{ tool: "pv_people", args: {} }],
    scope: "result",
    result: {
      rows: "items",
      fields: { id: "id", owner: "owner", email: { path: "email", type: "email" } },
      where: { left: { $field: "email" }, op: "eq", right: { $viewer: "email" } },
      select: ["id"],
    },
  },
  by_name: {
    description: "Rows matched on a display name (wrong)",
    steps: [{ tool: "pv_people", args: {} }],
    scope: "result",
    result: {
      rows: "items",
      fields: { id: "id", owner: "owner" },
      where: { left: { $field: "owner" }, op: "eq", right: { $viewer: "email" } },
      select: ["id"],
    },
  },
  mine: {
    description: "Query scoped",
    steps: [{ tool: "pv_mine", args: { owner: { $viewer: "email" } } }],
    scope: "query",
    result: { rows: "items", fields: { id: "id" }, select: ["id"] },
  },
  ops_only: {
    description: "Ops only",
    when: { left: { $viewer: "groups" }, op: "contains", right: "wb:ops" },
    steps: [{ tool: "pv_people", args: {} }],
    scope: "all_viewers",
    result: { rows: "items", fields: { id: "id" }, select: ["id"] },
  },
  by_region: {
    description: "Rows for the viewer's region",
    steps: [{ tool: "pv_people", args: {} }],
    scope: "result",
    result: {
      rows: "items",
      fields: { id: "id", owner: "owner" },
      where: { left: { $field: "owner" }, op: "eq", right: { $viewer: "attrs.region" } },
      select: ["id"],
    },
  },
  add: {
    description: "Write",
    steps: [{ tool: "pv_add", args: { owner: { $viewer: "email" } } }],
  },
};

let app: FastifyInstance;
const tokens: Record<string, string> = {};
const preview = (user: string, payload: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/api/spaces/s1/actions/preview", headers: { authorization: `Bearer ${tokens[user]}` }, payload });

beforeAll(() => {
  registerFixtures();
  registry.register(plugin);
});

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spaces-preview-"));
  calls.length = 0;
  await resetSpacesDb();
  for (const t of ["user_groups", "user_attributes", "identity_attributes", "audit_payload"]) await db.exec(`DELETE FROM ${t}`);
  _resetRateLimitForTest();
  for (const [id, email] of [
    ["u1", "dev@example.com"],
    ["u2", "qa@example.com"],
    ["u3", "ops@example.com"],
  ]) {
    await seedUser(id, email);
    tokens[id] = await signSession({ userId: id, email });
  }
  writeSpaceFiles(tmp, "s1", { "index.html": "<p>s1</p>" });
  await upsertAttributeDef("region", { label: "Region", type: "string", allowedValues: null, idpClaim: null }, "admin");
  await upsertAttributeDef("secret", { label: "Secret", type: "string", allowedValues: null, idpClaim: null }, "admin");
  const v = await validateSpaceActions(ACTIONS);
  if (!v.ok) throw new Error(JSON.stringify(v.errors));
  await upsertSpace({ name: "s1", ownerId: "u1", title: "People", tools: v.tools, actions: v.actions, visibility: "users" });
  await setShares("s1", "u1", ["qa@example.com"]);
  app = Fastify();
  installAuditContext(app);
  await registerSpaceApiRoutes(app);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("POST /:name/actions/preview", () => {
  it("is owner only: a viewer gets 403, a person who cannot open the Space gets 404", async () => {
    const viewer = await preview("u2", { action: "by_email", as: "qa@example.com" });
    expect(viewer.statusCode).toBe(403);
    expect(viewer.json().code).toBe("FORBIDDEN");
    const outsider = await preview("u3", { action: "by_email", as: "qa@example.com" });
    expect(outsider.statusCode).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it("404 USER_NOT_FOUND for an email nobody has, and matches case-insensitively otherwise", async () => {
    const none = await preview("u1", { action: "by_email", as: "nobody@example.com" });
    expect(none.statusCode).toBe(404);
    expect(none.json()).toEqual({ code: "USER_NOT_FOUND", message: "No one with that email can open this Space." });
    const upper = await preview("u1", { action: "by_email", as: "  QA@Example.com " });
    expect(upper.statusCode).toBe(200);
  });

  it("`as` must be someone who can open the Space: the owner or a listed person, else the same 404 as an unknown email", async () => {
    const outsider = await preview("u1", { action: "by_email", as: "ops@example.com" });
    const unknown = await preview("u1", { action: "by_email", as: "nobody@example.com" });
    expect(outsider.statusCode).toBe(404);
    expect(outsider.json()).toEqual(unknown.json());
    expect(calls).toHaveLength(0);
    expect((await preview("u1", { action: "by_email", as: "dev@example.com" })).statusCode).toBe(200);
    expect((await preview("u1", { action: "by_email", as: "qa@example.com" })).statusCode).toBe(200);
    // An org-wide Space is open to anyone signed in.
    await upsertSpace({ name: "s1", ownerId: "u1", title: "People", tools: ["pv_people"], actions: (await getSpace("s1"))!.actions, visibility: "org" });
    expect((await preview("u1", { action: "by_email", as: "ops@example.com" })).statusCode).toBe(200);
  });

  it("404 ACTION_NOT_FOUND for an unknown action", async () => {
    const res = await preview("u1", { action: "nope", as: "qa@example.com" });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe("ACTION_NOT_FOUND");
  });

  it("400 PREVIEW_READ_ONLY for a write tool, and nothing runs", async () => {
    const res = await preview("u1", { action: "add", as: "qa@example.com" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "PREVIEW_READ_ONLY", message: "Preview runs read actions only." });
    expect(calls).toHaveLength(0);
  });

  it("400 for a malformed body", async () => {
    expect((await preview("u1", { action: "by_email" })).statusCode).toBe(400);
    expect((await preview("u1", { action: "by_email", as: "qa@example.com", params: [] })).statusCode).toBe(400);
  });

  it("returns the shaped rows, the counts and the viewer, running as the owner", async () => {
    const res = await preview("u1", { action: "by_email", as: "qa@example.com" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.outcome).toEqual({ ok: true, body: { rows: [{ id: "2" }, { id: "3" }] } });
    expect(body.stats).toEqual({ scanned: 6, returned: 2 });
    expect(body.viewer).toEqual({ email: "qa@example.com", attrs: {} });
    expect(calls).toEqual([{ tool: "pv_people", userId: "u1", args: {} }]);
  });

  it("shows the compared values of the first 5 rows, each cut to 200 characters", async () => {
    const res = await preview("u1", { action: "by_name", as: "qa@example.com" });
    const body = res.json();
    expect(body.outcome).toEqual({ ok: true, body: { rows: [] } });
    expect(body.stats).toEqual({ scanned: 6, returned: 0 });
    expect(body.compared).toHaveLength(5);
    expect(body.compared[0]).toEqual({ field: "owner", row_value: "Dev Person", viewer_value: "qa@example.com", matches: false });
    expect(body.compared[2].row_value).toHaveLength(200);
  });

  it("each compared entry says whether the filter matched, by the same typed comparison", async () => {
    const res = await preview("u1", { action: "by_email", as: "qa@example.com" });
    expect(res.json().compared.map((c: any) => c.matches)).toEqual([false, true, true, false, false]);
    const byName = await preview("u1", { action: "by_name", as: "qa@example.com" });
    expect(byName.json().compared.every((c: any) => c.matches === false)).toBe(true);
  });

  it("returns only the viewer values the action references", async () => {
    await replaceAdminIdentity("u2", ["ops"], { region: "emea", secret: "hide" } as any);
    const noGroups = await preview("u1", { action: "by_email", as: "qa@example.com" });
    expect(noGroups.json().viewer).toEqual({ email: "qa@example.com", attrs: {} });
    const withGroups = await preview("u1", { action: "ops_only", as: "qa@example.com" });
    const v = withGroups.json().viewer;
    expect(v.email).toBe("qa@example.com");
    expect(v.groups).toContain("wb:ops");
    expect(v.attrs).toEqual({});
    const withAttr = await preview("u1", { action: "by_region", as: "qa@example.com" });
    expect(withAttr.json().viewer).toEqual({ email: "qa@example.com", attrs: { region: "emea" } });
  });

  it("does not compare for a query-scoped action, and runs the query with the viewer", async () => {
    const res = await preview("u1", { action: "mine", as: "qa@example.com" });
    const body = res.json();
    expect(body.outcome).toEqual({ ok: true, body: { rows: [{ id: "2" }, { id: "3" }] } });
    expect(body.compared).toBeUndefined();
    expect(calls[0].args).toEqual({ owner: "qa@example.com" });
  });

  it("evaluates `when` for the chosen user", async () => {
    const res = await preview("u1", { action: "ops_only", as: "qa@example.com" });
    expect(res.statusCode).toBe(200);
    expect(res.json().outcome).toMatchObject({ ok: false, code: "ACTION_DENIED" });
    expect(res.json().stats).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("audits the preview and marks the underlying call", async () => {
    await preview("u1", { action: "by_email", as: "qa@example.com" });
    await preview("u1", { action: "ops_only", as: "qa@example.com" });
    const pv = await db.all<{ user_id: string; tool: string; success: unknown; integration: string }>(
      "SELECT user_id, tool, success, integration FROM audit_log WHERE action = 'SPACE_ACTION_PREVIEW' ORDER BY id"
    );
    expect(pv.map((r) => [r.user_id, r.tool, Boolean(r.success)])).toEqual([
      ["u1", "space.action.preview → s1/by_email as qa@example.com", true],
      ["u1", "space.action.preview → s1/ops_only as qa@example.com", false],
    ]);
    const ex = await db.all<{ user_id: string; client_name: string | null; space_action: string | null }>(
      "SELECT user_id, client_name, space_action FROM audit_log WHERE action = 'EXECUTE'"
    );
    expect(ex).toEqual([{ user_id: "u1", client_name: "space:s1", space_action: "by_email (preview)" }]);
  });

  it("is rate limited on the owner's viewer bucket", async () => {
    for (let i = 0; i < RATE_CAPACITY; i++) takeToken("u1", "s1");
    const res = await preview("u1", { action: "by_email", as: "qa@example.com" });
    expect(res.statusCode).toBe(429);
    expect(res.json().code).toBe("RATE_LIMITED");
  });

  it("the public action route never returns stats or compared values", async () => {
    const d = await app.inject({ method: "GET", url: "/api/spaces/s1", headers: { authorization: `Bearer ${tokens.u2}` } });
    await app.inject({ method: "POST", url: "/api/spaces/s1/consent", headers: { authorization: `Bearer ${tokens.u2}` }, payload: { consent_hash: d.json().consent_hash } });
    const res = await app.inject({ method: "POST", url: "/api/spaces/s1/action", headers: { authorization: `Bearer ${tokens.u2}` }, payload: { action: "by_name" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ rows: [] });
  });
});
