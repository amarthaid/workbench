import { describe, expect, it } from "vitest";
import { normaliseParams } from "../../../src/spaces/actions/params";
import type { ParamDef } from "../../../src/spaces/actions/types";

const one = (def: ParamDef, v: unknown) => normaliseParams({ p: def }, { p: v });

describe("normaliseParams", () => {
  it("accepts a valid object and returns normalised values", () => {
    const r = normaliseParams({ s: { type: "string", maxLength: 5 }, n: { type: "integer", min: 1 } }, { s: "abc", n: 2 });
    expect(r).toEqual({ ok: true, values: { s: "abc", n: 2 } });
  });
  it("rejects an unknown param by name", () => {
    expect(normaliseParams({}, { x: 1 })).toMatchObject({ ok: false, param: "x" });
  });
  it("rejects a missing required param, allows a missing optional one", () => {
    expect(normaliseParams({ p: { type: "boolean" } }, {})).toMatchObject({ ok: false, param: "p" });
    expect(normaliseParams({ p: { type: "boolean", optional: true } }, {})).toEqual({ ok: true, values: {} });
  });
  it("rejects a non-object params value, accepts undefined as empty", () => {
    expect(normaliseParams({}, [1])).toMatchObject({ ok: false });
    expect(normaliseParams({}, "x")).toMatchObject({ ok: false });
    expect(normaliseParams({}, undefined)).toEqual({ ok: true, values: {} });
  });
  it("does not echo the offending value in the message", () => {
    const r = one({ type: "string", maxLength: 3 }, "secret-value-123");
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("secret-value");
  });

  it("string: type and maxLength", () => {
    expect(one({ type: "string", maxLength: 3 }, "abc").ok).toBe(true);
    expect(one({ type: "string", maxLength: 3 }, "abcd").ok).toBe(false);
    expect(one({ type: "string", maxLength: 3 }, 5).ok).toBe(false);
  });
  it("integer: safe integers within bounds, no coercion", () => {
    const d: ParamDef = { type: "integer", min: 0, max: 10 };
    expect(one(d, 10).ok).toBe(true);
    expect(one(d, 11).ok).toBe(false);
    expect(one(d, -1).ok).toBe(false);
    expect(one(d, 1.5).ok).toBe(false);
    expect(one(d, "3").ok).toBe(false);
    expect(one({ type: "integer" }, 2 ** 60).ok).toBe(false);
  });
  it("number: finite within bounds", () => {
    expect(one({ type: "number", min: 0 }, 1.5).ok).toBe(true);
    expect(one({ type: "number" }, Number.NaN).ok).toBe(false);
    expect(one({ type: "number" }, Infinity).ok).toBe(false);
    expect(one({ type: "number", max: 5 }, 6).ok).toBe(false);
  });
  it("boolean", () => {
    expect(one({ type: "boolean" }, false).ok).toBe(true);
    expect(one({ type: "boolean" }, "true").ok).toBe(false);
  });
  it("enum", () => {
    expect(one({ type: "enum", values: ["open", "closed"] }, "open").ok).toBe(true);
    expect(one({ type: "enum", values: ["open"] }, "other").ok).toBe(false);
  });
  it("uuid is lowercased", () => {
    expect(one({ type: "uuid" }, "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE")).toEqual({ ok: true, values: { p: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" } });
    expect(one({ type: "uuid" }, "not-a-uuid").ok).toBe(false);
  });
  it("date must be a real calendar date", () => {
    expect(one({ type: "date" }, "2024-02-29").ok).toBe(true);
    expect(one({ type: "date" }, "2023-02-29").ok).toBe(false);
    expect(one({ type: "date" }, "2024-13-01").ok).toBe(false);
    expect(one({ type: "date" }, "2024-1-1").ok).toBe(false);
  });
  it("datetime is RFC 3339 with offset or Z", () => {
    expect(one({ type: "datetime" }, "2024-05-01T10:00:00Z").ok).toBe(true);
    expect(one({ type: "datetime" }, "2024-05-01T10:00:00.123+07:00").ok).toBe(true);
    expect(one({ type: "datetime" }, "2024-05-01T10:00:00").ok).toBe(false);
    expect(one({ type: "datetime" }, "2024-05-01T25:00:00Z").ok).toBe(false);
    expect(one({ type: "datetime" }, "2024-02-30T10:00:00Z").ok).toBe(false);
  });
  it("id", () => {
    expect(one({ type: "id" }, "abc_DEF-123").ok).toBe(true);
    expect(one({ type: "id" }, "has space").ok).toBe(false);
    expect(one({ type: "id" }, "a".repeat(65)).ok).toBe(false);
    expect(one({ type: "id" }, "").ok).toBe(false);
  });
  it("email is trimmed, lowercased and NFC", () => {
    expect(one({ type: "email" }, "  Dev@Example.COM ")).toEqual({ ok: true, values: { p: "dev@example.com" } });
    expect(one({ type: "email" }, "no-at-sign").ok).toBe(false);
    expect(one({ type: "email" }, "a b@example.com").ok).toBe(false);
  });
});
