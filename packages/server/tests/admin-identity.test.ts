import { describe, it, expect, beforeEach, vi } from "vitest";
import Fastify from "fastify";

vi.mock("../src/config", () => ({
  config: {
    SESSION_SECRET: "test-session-secret-32-chars-long!!",
    ENCRYPTION_KEY: "0000000000000000000000000000000000000000000000000000000000000000",
    NODE_ENV: "test",
    DATABASE_URL: process.env.DATABASE_URL, // pinned to a temp dir by vitest.config.ts
    ADMIN_EMAILS: ["admin@example.com"],
    AUDIT_LOG_DEST: "db",
    CLUSTER_ENABLED: false,
  },
}));

vi.mock("../src/auth/session", () => ({
  verifySession: vi.fn((token: string) => {
    if (token === "admin-jwt") return { userId: "user-admin", email: "admin@example.com" };
    if (token === "dev-jwt") return { userId: "user-dev", email: "dev@example.com" };
    throw new Error("Invalid token");
  }),
}));

vi.mock("../src/auth/users", async (orig) => ({
  ...(await orig<typeof import("../src/auth/users")>()),
  verifyApiKey: vi.fn(async (key: string) => (key === "admin-key" ? "user-admin" : null)),
  getUserById: vi.fn(async (id: string) => {
    if (id === "user-admin") return { id, email: "admin@example.com" };
    if (id === "user-dev") return { id, email: "dev@example.com" };
    return null;
  }),
}));

import { registerAdminRoutes } from "../src/api/admin-routes";
import { db } from "../src/db";
import { buildViewerIdentity } from "../src/identity/viewer";
import { replaceIdpIdentity } from "../src/identity/store";

const ADMIN = { authorization: "Bearer admin-jwt" };
const DEV = { authorization: "Bearer dev-jwt" };
const ATTR = "/api/admin/identity/attributes";
const USER = "/api/admin/users/user-dev/identity";

async function call(method: "GET" | "PUT" | "DELETE", url: string, headers: Record<string, string> = ADMIN, payload?: unknown) {
  const app = Fastify();
  await registerAdminRoutes(app);
  return app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
}

const audit = () =>
  db.all<{ user_id: string; action: string; tool: string; success: boolean | number }>(
    "SELECT user_id, action, tool, success FROM audit_log ORDER BY id"
  );

const dept = { label: "Department", type: "string", allowed_values: ["sales", "ops"], idp_claim: "department" };

beforeEach(async () => {
  for (const t of ["audit_log", "users", "identity_attributes", "user_groups", "user_attributes"]) {
    await db.exec(`DELETE FROM ${t}`);
  }
  await db.run("INSERT INTO users (id, email) VALUES (?, ?)", ["user-admin", "admin@example.com"]);
  await db.run("INSERT INTO users (id, email) VALUES (?, ?)", ["user-dev", "dev@example.com"]);
});

const ROUTES = [
  ["GET", ATTR, undefined],
  ["PUT", `${ATTR}/department`, dept],
  ["DELETE", `${ATTR}/department`, undefined],
  ["GET", USER, undefined],
  ["PUT", USER, { groups: ["x"], attributes: {} }],
] as const;

describe.each(ROUTES)("%s %s gate", (method, url, payload) => {
  it("403 for a signed-in non-admin, nothing changes", async () => {
    expect((await call(method, url, DEV, payload)).statusCode).toBe(403);
    expect(await audit()).toEqual([]);
    expect(await db.all("SELECT * FROM identity_attributes")).toEqual([]);
    expect(await db.all("SELECT * FROM user_groups")).toEqual([]);
  });
  it("401 for an admin's API key: the gate is session-only", async () => {
    expect((await call(method, url, { "x-workbench-api-key": "admin-key" }, payload)).statusCode).toBe(401);
    expect((await call(method, url, { authorization: "Bearer admin-key" }, payload)).statusCode).toBe(401);
    expect(await db.all("SELECT * FROM identity_attributes")).toEqual([]);
  });
  it("401 with no credential", async () => {
    expect((await call(method, url, {}, payload)).statusCode).toBe(401);
  });
});

describe("attribute declarations", () => {
  it("PUT creates, GET lists, audited", async () => {
    const put = await call("PUT", `${ATTR}/department`, ADMIN, dept);
    expect(put.statusCode).toBe(200);
    expect(JSON.parse(put.body).attribute).toMatchObject({
      key: "department",
      label: "Department",
      type: "string",
      allowed_values: ["sales", "ops"],
      idp_claim: "department",
      created_by: "user-admin",
    });
    const list = JSON.parse((await call("GET", ATTR)).body);
    expect(list.attributes.map((a: { key: string }) => a.key)).toEqual(["department"]);
    const rows = await audit();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: "user-admin", action: "ADMIN_IDENTITY_ATTR_SET", tool: "admin.identity.attribute.set → department" });
  });
  it("400 for a bad key, label, type, allowed_values or claim", async () => {
    expect((await call("PUT", `${ATTR}/Bad-Key`, ADMIN, dept)).statusCode).toBe(400);
    const bad = async (over: object) => JSON.parse((await call("PUT", `${ATTR}/department`, ADMIN, { ...dept, ...over })).body).error;
    expect(await bad({ label: "" })).toBe("invalid_label");
    expect(await bad({ type: "number" })).toBe("invalid_type");
    expect(await bad({ allowed_values: [] })).toBe("invalid_allowed_values");
    expect(await bad({ idp_claim: "a..b" })).toBe("invalid_idp_claim");
    expect(await audit()).toEqual([]);
  });
  it("the type cannot change once any value exists (409), but can before", async () => {
    await call("PUT", `${ATTR}/department`, ADMIN, dept);
    expect((await call("PUT", `${ATTR}/department`, ADMIN, { ...dept, type: "string[]" })).statusCode).toBe(200);
    await call("PUT", USER, ADMIN, { groups: [], attributes: { department: ["sales"] } });
    const res = await call("PUT", `${ATTR}/department`, ADMIN, { ...dept, type: "string" });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toBe("ATTRIBUTE_TYPE_LOCKED");
    // Same type, new label: fine.
    expect((await call("PUT", `${ATTR}/department`, ADMIN, { ...dept, type: "string[]", label: "Dept" })).statusCode).toBe(200);
  });
  it("DELETE removes the attribute and its values, audited; 404 when unknown", async () => {
    expect((await call("DELETE", `${ATTR}/department`)).statusCode).toBe(404);
    await call("PUT", `${ATTR}/department`, ADMIN, dept);
    await call("PUT", USER, ADMIN, { groups: [], attributes: { department: "sales" } });
    expect((await call("DELETE", `${ATTR}/department`)).statusCode).toBe(200);
    expect(await db.all("SELECT * FROM user_attributes")).toEqual([]);
    expect((await audit()).map((r) => r.action)).toEqual([
      "ADMIN_IDENTITY_ATTR_SET",
      "ADMIN_IDENTITY_SET",
      "ADMIN_IDENTITY_ATTR_DELETE",
    ]);
  });
  it("DELETE is refused with 409 ATTRIBUTE_IN_USE while a Space action references it", async () => {
    const cols = await db.all<{ name: string }>(
      "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'spaces'"
    );
    const had = cols.some((c) => c.name === "actions");
    if (!had) await db.exec("ALTER TABLE spaces ADD COLUMN actions TEXT");
    try {
      await call("PUT", `${ATTR}/department`, ADMIN, dept);
      await db.run(
        "INSERT INTO spaces (name, owner_id, title, tools, visibility, created_at, updated_at, actions) VALUES ('acme-dash', 'u1', 't', '[]', 'private', 1, 1, ?)",
        [JSON.stringify({ a: { steps: [{ args: { who: { $viewer: "attrs.department" } } }] } })]
      );
      const res = await call("DELETE", `${ATTR}/department`);
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body)).toEqual({ error: "ATTRIBUTE_IN_USE", spaces: ["acme-dash"] });
      expect(await db.all("SELECT key FROM identity_attributes")).toHaveLength(1);
      await db.exec("DELETE FROM spaces");
      expect((await call("DELETE", `${ATTR}/department`)).statusCode).toBe(200);
    } finally {
      await db.exec("DELETE FROM spaces");
      if (!had) await db.exec("ALTER TABLE spaces DROP COLUMN actions");
    }
  });
});

describe("user identity", () => {
  beforeEach(async () => {
    await call("PUT", `${ATTR}/department`, ADMIN, dept);
    await call("PUT", `${ATTR}/roles`, ADMIN, { label: "Roles", type: "string[]" });
    await db.exec("DELETE FROM audit_log");
  });

  it("404 user_not_found for an unknown user", async () => {
    for (const method of ["GET", "PUT"] as const) {
      const res = await call(method, "/api/admin/users/user-ghost/identity", ADMIN, method === "PUT" ? { groups: [], attributes: {} } : undefined);
      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res.body)).toEqual({ error: "user_not_found" });
    }
  });
  it("GET on a user with nothing returns the definitions and a null sync time", async () => {
    const body = JSON.parse((await call("GET", USER)).body);
    expect(body.groups).toEqual([]);
    expect(body.attributes).toEqual([]);
    expect(body.synced_at).toBeNull();
    expect(body.definitions.map((d: { key: string }) => d.key)).toEqual(["department", "roles"]);
  });
  it("PUT replaces admin rows, GET shows both sources, provider rows are untouched", async () => {
    await replaceIdpIdentity("user-dev", ["sales"], { department: "sales" }, 1234);
    const put = await call("PUT", USER, ADMIN, { groups: ["pilot", "pilot", "beta"], attributes: { department: "ops", roles: ["a", "b"] } });
    expect(put.statusCode).toBe(200);
    expect(JSON.parse(put.body)).toEqual({ ok: true });
    const body = JSON.parse((await call("GET", USER)).body);
    expect(body.groups).toEqual([
      { name: "beta", source: "admin" },
      { name: "pilot", source: "admin" },
      { name: "sales", source: "idp" },
    ]);
    expect(body.attributes).toEqual([
      { key: "department", value: "ops", source: "admin" },
      { key: "department", value: "sales", source: "idp" },
      { key: "roles", value: ["a", "b"], source: "admin" },
    ]);
    expect(body.synced_at).toBe(1234);
    // Admin wins in the built identity.
    const v = await buildViewerIdentity("user-dev");
    expect(v!.attrs.department).toBe("ops");
    expect(v!.groups).toEqual(["idp:sales", "wb:beta", "wb:pilot"]);

    // A second PUT replaces, not merges.
    await call("PUT", USER, ADMIN, { groups: [], attributes: {} });
    const again = JSON.parse((await call("GET", USER)).body);
    expect(again.groups).toEqual([{ name: "sales", source: "idp" }]);
    expect(again.attributes).toEqual([{ key: "department", value: "sales", source: "idp" }]);
  });
  it("is audited once per write, with the target and counts but no values", async () => {
    await call("PUT", USER, ADMIN, { groups: ["pilot"], attributes: { department: "ops" } });
    const rows = await audit();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: "user-admin",
      action: "ADMIN_IDENTITY_SET",
      tool: "admin.identity.set → dev@example.com groups=1 attributes=1",
    });
  });
  it("an empty list clears a string[] attribute", async () => {
    await call("PUT", USER, ADMIN, { groups: [], attributes: { roles: ["a"] } });
    await call("PUT", USER, ADMIN, { groups: [], attributes: { roles: [] } });
    expect(await db.all("SELECT * FROM user_attributes")).toEqual([]);
  });
  it("400 and no write: unknown key, wrong type, outside allowed_values, bad group, bad body", async () => {
    await call("PUT", USER, ADMIN, { groups: ["keep"], attributes: {} });
    await db.exec("DELETE FROM audit_log");
    const err = async (payload: unknown) => {
      const res = await call("PUT", USER, ADMIN, payload);
      expect(res.statusCode).toBe(400);
      return JSON.parse(res.body);
    };
    expect(await err({ groups: [], attributes: { ghost: "x" } })).toEqual({ error: "unknown_attribute", key: "ghost" });
    expect(await err({ groups: [], attributes: { department: ["sales"] } })).toEqual({ error: "invalid_attribute_value", key: "department" });
    expect(await err({ groups: [], attributes: { roles: "a" } })).toEqual({ error: "invalid_attribute_value", key: "roles" });
    expect(await err({ groups: [], attributes: { department: "legal" } })).toEqual({ error: "invalid_attribute_value", key: "department" });
    expect((await err({ groups: ["ok", "bad\nname"], attributes: {} })).error).toBe("invalid_group");
    expect((await err({ groups: [""], attributes: {} })).error).toBe("invalid_group");
    expect((await err({ groups: ["g".repeat(129)], attributes: {} })).error).toBe("invalid_group");
    expect((await err({ groups: "x", attributes: {} })).error).toBe("invalid_body");
    expect((await err({ groups: [], attributes: [] })).error).toBe("invalid_body");
    expect(await audit()).toEqual([]);
    expect(JSON.parse((await call("GET", USER)).body).groups).toEqual([{ name: "keep", source: "admin" }]);
  });
});
