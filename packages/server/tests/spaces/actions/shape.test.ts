import { describe, expect, it } from "vitest";
import { shapeResult } from "../../../src/spaces/actions/shape";
import type { ActionViewer, RowsResult } from "../../../src/spaces/actions/types";

const viewer: ActionViewer = { id: "u1", email: "dev@example.com", domain: "example.com", groups: [], attrs: {}, syncedAt: null };
const env = (params: Record<string, unknown> = {}) => ({ viewer, params, paramDefs: {} });
const ownerIsViewer = { left: { $field: "owner_email" }, op: "eq", right: { $viewer: "email" } } as any;

const matrix: RowsResult = {
  rows: "values",
  header: ["order_id", { name: "owner_email", type: "email" }, "status", "total"],
  where: ownerIsViewer,
  select: ["order_id", "status"],
};
const HEADER = ["order_id", "owner_email", "status", "total"];
const raw = (...rows: unknown[][]) => ({ values: [HEADER, ...rows] });

describe("matrix mode", () => {
  it("filters rows and returns only selected columns", () => {
    const r = shapeResult(matrix, raw(["1", "dev@example.com", "open", "5"], ["2", "qa@example.com", "open", "6"], ["3", " DEV@example.com", "closed", "7"]), env(), {});
    expect(r).toEqual({ ok: true, body: { rows: [{ order_id: "1", status: "open" }, { order_id: "3", status: "closed" }] }, stats: { scanned: 3, returned: 2 } });
  });
  it("nothing outside select is returned", () => {
    const r = shapeResult(matrix, raw(["1", "dev@example.com", "open", "5"]), env(), {});
    expect(JSON.stringify(r)).not.toContain("total");
    expect(JSON.stringify(r)).not.toContain("owner_email");
  });
  it("pads short rows with empty cells", () => {
    const r = shapeResult({ ...matrix, where: undefined, select: ["order_id", "total"] }, raw(["1"]), env(), {});
    expect(r).toMatchObject({ ok: true, body: { rows: [{ order_id: "1", total: "" }] } });
  });
  it("ignores cells beyond the header", () => {
    const r = shapeResult({ ...matrix, where: undefined }, raw(["1", "a", "open", "5", "extra"]), env(), {});
    expect(r).toMatchObject({ ok: true, body: { rows: [{ order_id: "1", status: "open" }] } });
  });
  it("a header mismatch is RESULT_SHAPE (renamed, reordered, extra, fewer)", () => {
    const bad = (h: string[]) => shapeResult(matrix, { values: [h, ["1", "dev@example.com", "open", "5"]] }, env(), {});
    for (const h of [
      ["order_id", "owner_email", "total", "status"],
      ["order_id", "owner", "status", "total"],
      [...HEADER, "more"],
      HEADER.slice(0, 3),
    ]) {
      expect(bad(h)).toMatchObject({ ok: false, status: 502, code: "RESULT_SHAPE" });
    }
  });
  it("no rows at all, or a non-array row, is RESULT_SHAPE", () => {
    expect(shapeResult(matrix, { values: [] }, env(), {})).toMatchObject({ code: "RESULT_SHAPE" });
    expect(shapeResult(matrix, { values: [HEADER, "oops"] }, env(), {})).toMatchObject({ code: "RESULT_SHAPE" });
  });
  it("a header only result is an empty list", () => {
    expect(shapeResult(matrix, raw(), env(), {})).toMatchObject({ ok: true, body: { rows: [] } });
  });
  it("a missing or non-array rows path is RESULT_SHAPE", () => {
    expect(shapeResult(matrix, {}, env(), {})).toMatchObject({ code: "RESULT_SHAPE" });
    expect(shapeResult(matrix, { values: "x" }, env(), {})).toMatchObject({ code: "RESULT_SHAPE" });
    expect(shapeResult(matrix, null, env(), {})).toMatchObject({ code: "RESULT_SHAPE" });
  });
  it("the rows path uses own properties only", () => {
    expect(shapeResult({ ...matrix, rows: "constructor" }, {}, env(), {})).toMatchObject({ code: "RESULT_SHAPE" });
  });
});

describe("object mode", () => {
  const def: RowsResult = {
    rows: "issues",
    fields: { key: "key", summary: "fields.summary", mail: { path: "fields.owner", type: "email" } },
    where: { left: { $field: "mail" }, op: "eq", right: { $viewer: "email" } } as any,
    select: ["key", "summary"],
  };
  it("reads dot paths and filters", () => {
    const res = { issues: [{ key: "A-1", fields: { summary: "one", owner: "Dev@Example.com" } }, { key: "A-2", fields: { summary: "two", owner: "qa@example.com" } }] };
    expect(shapeResult(def, res, env(), {})).toMatchObject({ ok: true, body: { rows: [{ key: "A-1", summary: "one" }] } });
  });
  it("a missing path is a missing value (null on output, false in where)", () => {
    const res = { issues: [{ key: "A-1" }] };
    expect(shapeResult({ ...def, where: undefined }, res, env(), {})).toMatchObject({ body: { rows: [{ key: "A-1", summary: null }] } });
    expect(shapeResult(def, res, env(), {})).toMatchObject({ body: { rows: [] } });
  });
  it("a non-object row is RESULT_SHAPE", () => {
    expect(shapeResult(def, { issues: ["x"] }, env(), {})).toMatchObject({ code: "RESULT_SHAPE" });
    expect(shapeResult(def, { issues: [null] }, env(), {})).toMatchObject({ code: "RESULT_SHAPE" });
  });
  it("a selected non-scalar value is RESULT_SHAPE, an unselected one is ignored", () => {
    const res = { issues: [{ key: "A-1", fields: { summary: { nested: 1 }, owner: "dev@example.com" } }] };
    expect(shapeResult(def, res, env(), {})).toMatchObject({ code: "RESULT_SHAPE" });
    expect(shapeResult({ ...def, select: ["key"] }, res, env(), {})).toMatchObject({ ok: true, body: { rows: [{ key: "A-1" }] } });
  });
  it("root rows path", () => {
    expect(shapeResult({ rows: "", fields: { a: "a" }, select: ["a"] }, [{ a: 1 }], env(), {})).toMatchObject({ body: { rows: [{ a: 1 }] } });
  });
});

describe("limit_arg", () => {
  const def: RowsResult = { rows: "issues", fields: { k: "k" }, select: ["k"], limit_arg: "maxResults" };
  const rows = (n: number) => ({ issues: Array.from({ length: n }, (_, i) => ({ k: String(i) })) });
  it("fails when the raw row count reaches the limit, even if filtering would hide it", () => {
    expect(shapeResult(def, rows(3), env(), { maxResults: 3 })).toMatchObject({ ok: false, status: 502, code: "RESULT_TRUNCATED" });
    const filtered = { ...def, where: { left: { $field: "k" }, op: "eq", right: "none" } as any };
    expect(shapeResult(filtered, rows(3), env(), { maxResults: 3 })).toMatchObject({ code: "RESULT_TRUNCATED" });
  });
  it("passes below the limit", () => {
    expect(shapeResult(def, rows(2), env(), { maxResults: 3 })).toMatchObject({ ok: true });
  });
  it("matrix mode counts the header row too: raw length reaching the limit is RESULT_TRUNCATED", () => {
    const m: RowsResult = { rows: "values", header: ["a"], select: ["a"], limit_arg: "n" };
    expect(shapeResult(m, { values: [["a"], ["1"], ["2"]] }, env(), { n: 3 })).toMatchObject({ code: "RESULT_TRUNCATED" });
    expect(shapeResult(m, { values: [["a"], ["1"], ["2"]] }, env(), { n: 4 })).toMatchObject({ ok: true });
  });
  it("a bad limit argument fails closed", () => {
    expect(shapeResult(def, rows(1), env(), {})).toMatchObject({ code: "RESULT_SHAPE" });
    expect(shapeResult(def, rows(1), env(), { maxResults: "5" })).toMatchObject({ code: "RESULT_SHAPE" });
  });
});

describe("ceilings", () => {
  it("more rows than max_rows after filtering is RESULT_TOO_LARGE, never a cut", () => {
    const def: RowsResult = { rows: "r", fields: { k: "k" }, select: ["k"], max_rows: 2 };
    expect(shapeResult(def, { r: [{ k: 1 }, { k: 2 }] }, env(), {})).toMatchObject({ ok: true });
    expect(shapeResult(def, { r: [{ k: 1 }, { k: 2 }, { k: 3 }] }, env(), {})).toMatchObject({ ok: false, code: "RESULT_TOO_LARGE" });
  });
  it("max_rows defaults to 500", () => {
    const def: RowsResult = { rows: "r", fields: { k: "k" }, select: ["k"] };
    const mk = (n: number) => ({ r: Array.from({ length: n }, () => ({ k: 1 })) });
    expect(shapeResult(def, mk(500), env(), {})).toMatchObject({ ok: true });
    expect(shapeResult(def, mk(501), env(), {})).toMatchObject({ code: "RESULT_TOO_LARGE" });
  });
  it("more than 10000 scanned rows is RESULT_TOO_LARGE", () => {
    const def: RowsResult = { rows: "r", fields: { k: "k" }, select: ["k"], where: { left: { $field: "k" }, op: "eq", right: "none" } as any };
    expect(shapeResult(def, { r: new Array(10_001).fill({ k: 1 }) }, env(), {})).toMatchObject({ code: "RESULT_TOO_LARGE" });
    expect(shapeResult(def, { r: new Array(10_000).fill({ k: 1 }) }, env(), {})).toMatchObject({ ok: true });
  });
});

describe("fail_if", () => {
  const failIf = [{ left: { $result: "ok" }, op: "eq", right: false }] as any;
  it("any matching condition is UPSTREAM_ERROR", () => {
    const def = { pick: { ts: "ts" }, fail_if: [{ left: { $result: "ok" }, op: "eq", right: "no" }] } as any;
    expect(shapeResult(def, { ok: "no", ts: "1" }, env(), {})).toMatchObject({ ok: false, status: 502, code: "UPSTREAM_ERROR" });
    expect(shapeResult(def, { ok: "yes", ts: "1" }, env(), {})).toMatchObject({ ok: true });
  });
  it("is evaluated before shaping, even for a result that could not be shaped", () => {
    const def: RowsResult = { rows: "rows", fields: { a: "a" }, select: ["a"], fail_if: [{ left: { $result: "error" }, op: "exists" }] as any };
    expect(shapeResult(def, { error: "boom" }, env(), {})).toMatchObject({ code: "UPSTREAM_ERROR" });
  });
  it("fails closed: a missing, null or unparseable $result operand counts as a match", () => {
    expect(shapeResult({ fail_if: failIf }, {}, env(), {})).toMatchObject({ ok: false, status: 502, code: "UPSTREAM_ERROR" });
    expect(shapeResult({ fail_if: failIf }, { ok: null }, env(), {})).toMatchObject({ ok: false, code: "UPSTREAM_ERROR" });
    const num = [{ left: { $result: "n" }, op: "eq", right: { $param: "n" } }] as any;
    expect(shapeResult({ fail_if: num }, { n: "abc" }, { viewer, params: { n: 1 }, paramDefs: { n: { type: "integer" } } }, {})).toMatchObject({ code: "UPSTREAM_ERROR" });
    expect(shapeResult({ fail_if: failIf }, { ok: true }, env(), {})).toEqual({ ok: true, body: { ok: true } });
  });
  it("exists keeps its definite answer when the operand is missing", () => {
    const ex = [{ left: { $result: "error" }, op: "exists" }] as any;
    expect(shapeResult({ fail_if: ex }, {}, env(), {})).toEqual({ ok: true, body: { ok: true } });
  });
  it("fail_if only returns { ok: true } when nothing matches", () => {
    expect(shapeResult({ fail_if: [{ left: { $result: "error" }, op: "exists" }] as any }, { done: 1 }, env(), {})).toEqual({ ok: true, body: { ok: true } });
  });
});

describe("pick", () => {
  it("returns the picked scalars under the output names", () => {
    expect(shapeResult({ pick: { ts: "meta.ts", n: "count" } }, { meta: { ts: "t" }, count: 3, other: "x" }, env(), {})).toEqual({ ok: true, body: { result: { ts: "t", n: 3 } } });
  });
  it("a missing path or an object value is RESULT_SHAPE", () => {
    expect(shapeResult({ pick: { ts: "nope" } }, {}, env(), {})).toMatchObject({ code: "RESULT_SHAPE" });
    expect(shapeResult({ pick: { ts: "meta" } }, { meta: { a: 1 } }, env(), {})).toMatchObject({ code: "RESULT_SHAPE" });
  });
});

describe("errors never carry row contents", () => {
  it("across every failure", () => {
    const secret = "TOP-SECRET-CELL";
    const results = [
      shapeResult(matrix, { values: [[secret, "x"]] }, env(), {}),
      shapeResult(matrix, { values: [HEADER, secret] }, env(), {}),
      shapeResult({ rows: "r", fields: { a: "a" }, select: ["a"] }, { r: [secret] }, env(), {}),
      shapeResult({ rows: "r", fields: { a: "a" }, select: ["a"], limit_arg: "n" }, { r: [{ a: secret }] }, env(), { n: 1 }),
      shapeResult({ rows: "r", fields: { a: "a" }, select: ["a"], max_rows: 1 }, { r: [{ a: secret }, { a: secret }] }, env(), {}),
      shapeResult({ rows: "r", fields: { a: "a" }, select: ["a"] }, { r: [{ a: { x: secret } }] }, env(), {}),
      shapeResult({ pick: { a: "a" }, fail_if: [{ left: { $result: "a" }, op: "eq", right: secret }] as any }, { a: secret }, env(), {}),
      shapeResult({ pick: { a: "a" } }, { a: { x: secret } }, env(), {}),
    ];
    for (const r of results) {
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain(secret);
    }
  });
});
