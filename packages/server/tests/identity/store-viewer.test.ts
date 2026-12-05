import { describe, it, expect, beforeEach } from "vitest";
import { db } from "../../src/db";
import { config } from "../../src/config";
import { upsertAttributeDef } from "../../src/identity/attributes";
import { readStoredIdentity, replaceAdminIdentity, replaceIdpIdentity } from "../../src/identity/store";
import { buildViewerIdentity, identityStale, normaliseEmail, type ViewerIdentity } from "../../src/identity/viewer";

beforeEach(async () => {
  for (const t of ["identity_attributes", "user_groups", "user_attributes", "users"]) await db.exec(`DELETE FROM ${t}`);
  await db.run("INSERT INTO users (id, email) VALUES (?, ?)", ["u1", "  Dev@Example.COM "]);
  await upsertAttributeDef("department", { label: "Department", type: "string", allowedValues: null, idpClaim: null }, "u-admin");
  await upsertAttributeDef("roles", { label: "Roles", type: "string[]", allowedValues: null, idpClaim: null }, "u-admin");
});

describe("store", () => {
  it("admin replace keeps provider rows, and provider replace keeps admin rows", async () => {
    await replaceIdpIdentity("u1", ["sales"], { department: "sales" }, 1000);
    await replaceAdminIdentity("u1", ["pilot"], { roles: ["a", "b"] });
    let s = await readStoredIdentity("u1");
    expect(s.groups).toEqual([
      { name: "pilot", source: "admin" },
      { name: "sales", source: "idp" },
    ]);
    expect(s.attributes).toEqual([
      { key: "department", value: "sales", source: "idp" },
      { key: "roles", value: ["a", "b"], source: "admin" },
    ]);
    expect(s.syncedAt).toBe(1000);

    await replaceAdminIdentity("u1", [], {});
    s = await readStoredIdentity("u1");
    expect(s.groups).toEqual([{ name: "sales", source: "idp" }]);
    expect(s.attributes).toEqual([{ key: "department", value: "sales", source: "idp" }]);

    await replaceIdpIdentity("u1", [], {}, 2000);
    s = await readStoredIdentity("u1");
    expect(s.groups).toEqual([]);
    expect(s.attributes).toEqual([]);
    expect(s.syncedAt).toBe(2000);
  });
  it("a failed admin replace changes nothing (one transaction)", async () => {
    await replaceAdminIdentity("u1", ["pilot"], {});
    await expect(replaceAdminIdentity("u1", ["x", "x"], {})).rejects.toThrow();
    expect((await readStoredIdentity("u1")).groups).toEqual([{ name: "pilot", source: "admin" }]);
  });
});

describe("buildViewerIdentity", () => {
  it("returns null for an unknown user", async () => {
    expect(await buildViewerIdentity("ghost")).toBeNull();
  });
  it("normalises the email and derives the domain", async () => {
    const v = await buildViewerIdentity("u1");
    expect(v).toMatchObject({ id: "u1", email: "dev@example.com", domain: "example.com", groups: [], attrs: {}, syncedAt: null });
  });
  it("email is NFC normalised", () => {
    expect(normaliseEmail("Café@Example.com")).toBe("café@example.com");
    expect(normaliseEmail("")).toBeNull();
    expect(normaliseEmail(null)).toBeNull();
  });
  it("null email gives null domain", async () => {
    await db.run("INSERT INTO users (id, email) VALUES (?, NULL)", ["u2"]);
    expect(await buildViewerIdentity("u2")).toMatchObject({ email: null, domain: null });
  });
  it("prefixes groups by source and sorts them; the two never merge", async () => {
    await replaceIdpIdentity("u1", ["sales", "pilot"], {}, 5);
    await replaceAdminIdentity("u1", ["pilot", "beta"], {});
    expect((await buildViewerIdentity("u1"))!.groups).toEqual(["idp:pilot", "idp:sales", "wb:beta", "wb:pilot"]);
  });
  it("admin attribute wins over the provider value", async () => {
    await replaceIdpIdentity("u1", [], { department: "sales", roles: ["x"] }, 5);
    await replaceAdminIdentity("u1", [], { department: "ops" });
    const v = (await buildViewerIdentity("u1"))!;
    expect(v.attrs).toEqual({ department: "ops", roles: ["x"] });
    expect(v.syncedAt).toBe(5);
  });
  it("drops undeclared keys and values of the wrong shape", async () => {
    await db.run("INSERT INTO user_attributes (user_id, key, value, source) VALUES ('u1', 'ghost', '\"x\"', 'admin')");
    await db.run("INSERT INTO user_attributes (user_id, key, value, source) VALUES ('u1', 'department', '[\"a\"]', 'admin')");
    await db.run("INSERT INTO user_attributes (user_id, key, value, source) VALUES ('u1', 'roles', 'not json', 'admin')");
    expect((await buildViewerIdentity("u1"))!.attrs).toEqual({});
  });
  it("an admin change takes effect on the next read", async () => {
    await replaceAdminIdentity("u1", ["pilot"], { department: "ops" });
    expect((await buildViewerIdentity("u1"))!.attrs.department).toBe("ops");
    await replaceAdminIdentity("u1", [], {});
    const v = (await buildViewerIdentity("u1"))!;
    expect(v.attrs).toEqual({});
    expect(v.groups).toEqual([]);
  });
});

describe("identityStale", () => {
  const H = 3600 * 1000;
  const v = (syncedAt: number | null): ViewerIdentity => ({
    id: "u1", email: null, domain: null, groups: [], attrs: {}, syncedAt,
  });
  const saved = config.IDENTITY_MAX_AGE_HOURS;
  const restore = () => { config.IDENTITY_MAX_AGE_HOURS = saved; };

  it("defaults to 24 hours", () => {
    expect(config.IDENTITY_MAX_AGE_HOURS).toBe(24);
  });
  it("never synced is never stale", () => {
    expect(identityStale(v(null), 10 * 24 * H)).toBe(false);
  });
  it("stale only past the maximum age", () => {
    try {
      config.IDENTITY_MAX_AGE_HOURS = 24;
      expect(identityStale(v(0), 24 * H)).toBe(false);
      expect(identityStale(v(0), 24 * H + 1)).toBe(true);
    } finally { restore(); }
  });
  it("0 turns the check off", () => {
    try {
      config.IDENTITY_MAX_AGE_HOURS = 0;
      expect(identityStale(v(0), 1000 * H)).toBe(false);
    } finally { restore(); }
  });
});
