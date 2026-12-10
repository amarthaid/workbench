import { describe, it, expect, beforeEach } from "vitest";
import { db } from "../../src/db";
import {
  ATTR_KEY_RE,
  checkAttributeValue,
  deleteAttributeDef,
  getAttributeDef,
  listAttributeDefs,
  parseDefInput,
  spacesReferencingAttribute,
  upsertAttributeDef,
  attributeHasValues,
  type AttributeDef,
} from "../../src/identity/attributes";

beforeEach(async () => {
  for (const t of ["identity_attributes", "user_attributes"]) await db.exec(`DELETE FROM ${t}`);
});

const def = (over: Partial<AttributeDef> = {}): AttributeDef => ({
  key: "department",
  label: "Department",
  type: "string",
  allowedValues: null,
  idpClaim: null,
  createdBy: "u-admin",
  createdAt: 1,
  ...over,
});

describe("attribute keys", () => {
  it.each(["department", "jira_account_id", "a", "a1_b2"])("accepts %s", (k) => expect(ATTR_KEY_RE.test(k)).toBe(true));
  it.each(["", "Department", "1abc", "has-dash", "has space", "a".repeat(41), "_x"])("rejects %j", (k) =>
    expect(ATTR_KEY_RE.test(k)).toBe(false)
  );
  it("accepts a 40 character key", () => expect(ATTR_KEY_RE.test("a".repeat(40))).toBe(true));
});

describe("parseDefInput", () => {
  const ok = { label: "Department", type: "string" };
  it("accepts the minimal body", () => {
    expect(parseDefInput("department", ok)).toEqual({
      ok: true,
      def: { label: "Department", type: "string", allowedValues: null, idpClaim: null },
    });
  });
  it("accepts allowed_values and idp_claim", () => {
    const r = parseDefInput("department", { ...ok, allowed_values: ["sales", "ops", "sales"], idp_claim: "resource_access.app.roles" });
    expect(r).toEqual({
      ok: true,
      def: { label: "Department", type: "string", allowedValues: ["sales", "ops"], idpClaim: "resource_access.app.roles" },
    });
  });
  it("rejects a bad key, label, type, allowed_values and claim", () => {
    expect(parseDefInput("Bad", ok)).toEqual({ ok: false, error: "invalid_key" });
    expect(parseDefInput("department", { ...ok, label: " " })).toEqual({ ok: false, error: "invalid_label" });
    expect(parseDefInput("department", { ...ok, type: "number" })).toEqual({ ok: false, error: "invalid_type" });
    expect(parseDefInput("department", { ...ok, allowed_values: [] })).toEqual({ ok: false, error: "invalid_allowed_values" });
    expect(parseDefInput("department", { ...ok, allowed_values: [1] })).toEqual({ ok: false, error: "invalid_allowed_values" });
    expect(parseDefInput("department", { ...ok, idp_claim: "a..b" })).toEqual({ ok: false, error: "invalid_idp_claim" });
    expect(parseDefInput("department", null)).toEqual({ ok: false, error: "invalid_label" });
  });
});

describe("checkAttributeValue", () => {
  it("string: accepts 1 to 256 characters, rejects empty, long, control characters, lists", () => {
    expect(checkAttributeValue(def(), "sales")).toEqual({ ok: true, value: "sales" });
    expect(checkAttributeValue(def(), "a".repeat(256)).ok).toBe(true);
    expect(checkAttributeValue(def(), "a".repeat(257)).ok).toBe(false);
    expect(checkAttributeValue(def(), "").ok).toBe(false);
    expect(checkAttributeValue(def(), "a\nb").ok).toBe(false);
    expect(checkAttributeValue(def(), "a\u0000b").ok).toBe(false);
    expect(checkAttributeValue(def(), ["sales"]).ok).toBe(false);
    expect(checkAttributeValue(def(), 5).ok).toBe(false);
  });
  it("string[]: at most 50, de-duplicated, entries validated", () => {
    const d = def({ type: "string[]" });
    expect(checkAttributeValue(d, ["a", "b", "a"])).toEqual({ ok: true, value: ["a", "b"] });
    expect(checkAttributeValue(d, Array.from({ length: 50 }, (_, i) => `v${i}`)).ok).toBe(true);
    expect(checkAttributeValue(d, Array.from({ length: 51 }, (_, i) => `v${i}`)).ok).toBe(false);
    expect(checkAttributeValue(d, "a").ok).toBe(false);
    expect(checkAttributeValue(d, ["a", ""]).ok).toBe(false);
    expect(checkAttributeValue(d, []).ok).toBe(false);
  });
  it("allowed_values: reject on write, drop on sync", () => {
    const s = def({ allowedValues: ["sales", "ops"] });
    expect(checkAttributeValue(s, "legal").ok).toBe(false);
    expect(checkAttributeValue(s, "ops").ok).toBe(true);
    const l = def({ type: "string[]", allowedValues: ["sales", "ops"] });
    expect(checkAttributeValue(l, ["sales", "legal"]).ok).toBe(false);
    expect(checkAttributeValue(l, ["sales", "legal"], { drop: true })).toEqual({ ok: true, value: ["sales"] });
    expect(checkAttributeValue(l, ["legal"], { drop: true }).ok).toBe(false);
  });
});

describe("definition storage", () => {
  it("round-trips, keeps created_by on update, lists by key", async () => {
    await upsertAttributeDef("region", { label: "Region", type: "string", allowedValues: ["eu", "us"], idpClaim: "region" }, "u-admin", 100);
    await upsertAttributeDef("department", { label: "Dept", type: "string", allowedValues: null, idpClaim: null }, "u-admin", 100);
    await upsertAttributeDef("region", { label: "Region 2", type: "string[]", allowedValues: null, idpClaim: null }, "u-other", 200);
    expect((await listAttributeDefs()).map((d) => d.key)).toEqual(["department", "region"]);
    expect(await getAttributeDef("region")).toEqual({
      key: "region",
      label: "Region 2",
      type: "string[]",
      allowedValues: null,
      idpClaim: null,
      createdBy: "u-admin",
      createdAt: 100,
    });
    expect(await getAttributeDef("nope")).toBeUndefined();
  });
  it("delete removes the declaration and every stored value", async () => {
    await upsertAttributeDef("department", { label: "Dept", type: "string", allowedValues: null, idpClaim: null }, "u-admin");
    await db.run("INSERT INTO user_attributes (user_id, key, value, source) VALUES ('u1', 'department', '\"sales\"', 'admin')");
    expect(await attributeHasValues("department")).toBe(true);
    expect(await deleteAttributeDef("department")).toBe(true);
    expect(await attributeHasValues("department")).toBe(false);
    expect(await deleteAttributeDef("department")).toBe(false);
  });
});

describe("spacesReferencingAttribute", () => {
  it("returns [] when the spaces.actions column does not exist yet", async () => {
    const cols = await db.all<{ name: string }>(
      "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'spaces'"
    );
    if (cols.some((c) => c.name === "actions")) return; // column present: covered below
    expect(await spacesReferencingAttribute("department")).toEqual([]);
  });
  it("names the Spaces whose actions mention attrs.<key>", async () => {
    const cols = await db.all<{ name: string }>(
      "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'spaces'"
    );
    const had = cols.some((c) => c.name === "actions");
    if (!had) await db.exec("ALTER TABLE spaces ADD COLUMN actions TEXT");
    try {
      await db.exec("DELETE FROM spaces");
      const ins = async (name: string, actions: string | null) =>
        db.run("INSERT INTO spaces (name, owner_id, title, tools, visibility, created_at, updated_at, actions) VALUES (?, 'u1', 't', '[]', 'private', 1, 1, ?)", [name, actions]);
      await ins("acme-a", JSON.stringify({ x: { args: { v: { $viewer: "attrs.department" } } } }));
      await ins("acme-b", JSON.stringify({ x: { args: { v: { $viewer: "attrs.department_2" } } } }));
      await ins("acme-c", null);
      expect(await spacesReferencingAttribute("department")).toEqual(["acme-a"]);
      expect(await spacesReferencingAttribute("department_2")).toEqual(["acme-b"]);
      expect(await spacesReferencingAttribute("region")).toEqual([]);
    } finally {
      await db.exec("DELETE FROM spaces");
      if (!had) await db.exec("ALTER TABLE spaces DROP COLUMN actions");
    }
  });
});
