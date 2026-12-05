import { describe, it, expect, beforeEach } from "vitest";
import { db } from "../../src/db";
import { config } from "../../src/config";
import { upsertAttributeDef } from "../../src/identity/attributes";
import { replaceAdminIdentity, readStoredIdentity } from "../../src/identity/store";
import { claimAt, groupsFromClaim, syncIdpIdentity } from "../../src/identity/sync";

beforeEach(async () => {
  for (const t of ["identity_attributes", "user_groups", "user_attributes", "users"]) await db.exec(`DELETE FROM ${t}`);
  await db.run("INSERT INTO users (id, email) VALUES (?, ?)", ["u1", "dev@example.com"]);
});

describe("claimAt", () => {
  it("follows dot paths through own properties only", () => {
    const c = { a: { b: { c: 1 } }, "x.y": 2 };
    expect(claimAt(c, "a.b.c")).toBe(1);
    expect(claimAt(c, "a.b")).toEqual({ c: 1 });
    expect(claimAt(c, "a.z")).toBeUndefined();
    expect(claimAt(c, "toString")).toBeUndefined();
    expect(claimAt(c, "a.constructor")).toBeUndefined();
    expect(claimAt(c, "__proto__")).toBeUndefined();
    expect(claimAt(c, "a.b.c.d")).toBeUndefined();
    expect(claimAt([1], "0")).toBeUndefined();
  });
});

describe("groupsFromClaim", () => {
  it("strips one leading slash, ignores non-strings and invalid names, de-duplicates", () => {
    const claims = { groups: ["/sales", "ops", 5, null, { a: 1 }, "", "bad\nname", "/sales", "//deep"] };
    expect(groupsFromClaim(claims, "groups")).toEqual(["sales", "ops", "/deep"]);
  });
  it("a missing or non-list claim yields none", () => {
    expect(groupsFromClaim({}, "groups")).toEqual([]);
    expect(groupsFromClaim({ groups: "sales" }, "groups")).toEqual([]);
  });
  it("reads the claim named by the argument, with a dot path", () => {
    expect(groupsFromClaim({ realm: { teams: ["/a"] } }, "realm.teams")).toEqual(["a"]);
  });
});

describe("syncIdpIdentity", () => {
  it("defaults the groups claim to groups", () => {
    expect(config.KEYCLOAK_GROUPS_CLAIM).toBe("groups");
  });
  it("replaces provider rows, keeps admin rows, stamps the time", async () => {
    await upsertAttributeDef("department", { label: "Dept", type: "string", allowedValues: null, idpClaim: "department" }, "a");
    await replaceAdminIdentity("u1", ["pilot"], { department: "admin-dept" });
    await syncIdpIdentity("u1", { groups: ["/sales", "ops"], department: "sales" }, 1111);
    let s = await readStoredIdentity("u1");
    expect(s.groups).toEqual([
      { name: "ops", source: "idp" },
      { name: "pilot", source: "admin" },
      { name: "sales", source: "idp" },
    ]);
    expect(s.attributes).toEqual([
      { key: "department", value: "admin-dept", source: "admin" },
      { key: "department", value: "sales", source: "idp" },
    ]);
    expect(s.syncedAt).toBe(1111);

    // Absent claims mean removed.
    await syncIdpIdentity("u1", {}, 2222);
    s = await readStoredIdentity("u1");
    expect(s.groups).toEqual([{ name: "pilot", source: "admin" }]);
    expect(s.attributes).toEqual([{ key: "department", value: "admin-dept", source: "admin" }]);
    expect(s.syncedAt).toBe(2222);
  });
  it("only declared attributes with an idp_claim are synced", async () => {
    await upsertAttributeDef("department", { label: "Dept", type: "string", allowedValues: null, idpClaim: null }, "a");
    await syncIdpIdentity("u1", { department: "sales", other: "x" }, 1);
    expect((await readStoredIdentity("u1")).attributes).toEqual([]);
  });
  it("a string claim for a string[] attribute becomes a one-element list; a list for a string attribute is ignored", async () => {
    await upsertAttributeDef("roles", { label: "Roles", type: "string[]", allowedValues: null, idpClaim: "roles" }, "a");
    await upsertAttributeDef("department", { label: "Dept", type: "string", allowedValues: null, idpClaim: "department" }, "a");
    await syncIdpIdentity("u1", { roles: "admin", department: ["sales"] }, 1);
    expect((await readStoredIdentity("u1")).attributes).toEqual([{ key: "roles", value: ["admin"], source: "idp" }]);
  });
  it("reads nested claim paths", async () => {
    await upsertAttributeDef("roles", { label: "Roles", type: "string[]", allowedValues: null, idpClaim: "resource_access.app.roles" }, "a");
    await syncIdpIdentity("u1", { resource_access: { app: { roles: ["r1", "r2"] } } }, 1);
    expect((await readStoredIdentity("u1")).attributes).toEqual([{ key: "roles", value: ["r1", "r2"], source: "idp" }]);
  });
  it("drops a value outside allowed_values", async () => {
    await upsertAttributeDef("department", { label: "Dept", type: "string", allowedValues: ["sales"], idpClaim: "department" }, "a");
    await syncIdpIdentity("u1", { department: "legal" }, 1);
    expect((await readStoredIdentity("u1")).attributes).toEqual([]);
  });
  it("ignores ill-typed claim values (numbers, objects, mixed lists)", async () => {
    await upsertAttributeDef("department", { label: "Dept", type: "string", allowedValues: null, idpClaim: "department" }, "a");
    await upsertAttributeDef("roles", { label: "Roles", type: "string[]", allowedValues: null, idpClaim: "roles" }, "a");
    await syncIdpIdentity("u1", { department: 5, roles: ["a", 1] }, 1);
    expect((await readStoredIdentity("u1")).attributes).toEqual([]);
  });
  it("honours KEYCLOAK_GROUPS_CLAIM", async () => {
    const saved = config.KEYCLOAK_GROUPS_CLAIM;
    config.KEYCLOAK_GROUPS_CLAIM = "teams";
    try {
      await syncIdpIdentity("u1", { groups: ["no"], teams: ["/yes"] }, 1);
      expect((await readStoredIdentity("u1")).groups).toEqual([{ name: "yes", source: "idp" }]);
    } finally {
      config.KEYCLOAK_GROUPS_CLAIM = saved;
    }
  });
});
