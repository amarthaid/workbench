import { describe, expect, it } from "vitest";
import { evalCond, getPath, parseDotPath, validateCond, type CondEnv, type ValidationError } from "../../../src/spaces/actions/conditions";
import type { ColType, ParamDef } from "../../../src/spaces/actions/types";

const viewer = {
  id: "u1",
  email: "dev@example.com",
  domain: "example.com",
  groups: ["idp:sales", "wb:pilot"],
  attrs: { department: "sales", teams: ["a", "b"] } as Record<string, string | string[]>,
};
const env = (over: Partial<CondEnv> = {}): CondEnv => ({ viewer, params: {}, ...over });
const V = (p: string) => ({ $viewer: p });
const leaf = (left: any, op: string, right?: any, extra: any = {}) => ({ left, op, ...(right === undefined ? {} : { right }), ...extra }) as any;

describe("evalCond operators", () => {
  it("eq / ne", () => {
    expect(evalCond(leaf(V("domain"), "eq", "example.com"), env())).toBe(true);
    expect(evalCond(leaf(V("domain"), "eq", "other.com"), env())).toBe(false);
    expect(evalCond(leaf(V("domain"), "ne", "other.com"), env())).toBe(true);
    expect(evalCond(leaf(V("domain"), "ne", "example.com"), env())).toBe(false);
  });
  it("in", () => {
    expect(evalCond(leaf(V("attrs.department"), "in", ["sales", "ops"]), env())).toBe(true);
    expect(evalCond(leaf(V("attrs.department"), "in", ["ops"]), env())).toBe(false);
  });
  it("contains", () => {
    expect(evalCond(leaf(V("groups"), "contains", "idp:sales"), env())).toBe(true);
    expect(evalCond(leaf(V("groups"), "contains", "idp:ops"), env())).toBe(false);
  });
  it("intersects", () => {
    expect(evalCond(leaf(V("groups"), "intersects", ["wb:pilot", "x"]), env())).toBe(true);
    expect(evalCond(leaf(V("groups"), "intersects", ["x"]), env())).toBe(false);
  });
  it("exists: present and not null or empty", () => {
    expect(evalCond(leaf(V("email"), "exists"), env())).toBe(true);
    expect(evalCond(leaf(V("attrs.nope"), "exists"), env())).toBe(false);
    expect(evalCond(leaf(V("groups"), "exists"), env({ viewer: { ...viewer, groups: [] } }))).toBe(false);
    expect(evalCond(leaf({ $result: "a" }, "exists"), env({ result: { a: "" } }))).toBe(false);
    expect(evalCond(leaf({ $result: "a" }, "exists"), env({ result: { a: 0 } }))).toBe(true);
  });
  it("all / any / not", () => {
    const t = leaf(V("domain"), "eq", "example.com");
    const f = leaf(V("domain"), "eq", "x");
    expect(evalCond({ all: [t, t] }, env())).toBe(true);
    expect(evalCond({ all: [t, f] }, env())).toBe(false);
    expect(evalCond({ any: [f, t] }, env())).toBe(true);
    expect(evalCond({ any: [f, f] }, env())).toBe(false);
    expect(evalCond({ not: f }, env())).toBe(true);
    expect(evalCond({ not: t }, env())).toBe(false);
  });
});

describe("evalCond missing operands", () => {
  const noEmail = env({ viewer: { ...viewer, email: null } });
  it("a missing or null operand is false, also under ne", () => {
    expect(evalCond(leaf(V("email"), "eq", "dev@example.com"), noEmail)).toBe(false);
    expect(evalCond(leaf(V("email"), "ne", "dev@example.com"), noEmail)).toBe(false);
    expect(evalCond(leaf(V("attrs.nope"), "ne", "x"), env())).toBe(false);
  });
  it("is also false under not", () => {
    expect(evalCond({ not: leaf(V("email"), "eq", "x") }, noEmail)).toBe(false);
    expect(evalCond({ not: leaf(V("email"), "ne", "x") }, noEmail)).toBe(false);
  });
  it("an unknown member makes all not true, and any true only on a known-true member", () => {
    const unk = leaf(V("email"), "eq", "x");
    const t = leaf(V("domain"), "eq", "example.com");
    expect(evalCond({ all: [t, unk] }, noEmail)).toBe(false);
    expect(evalCond({ not: { all: [t, unk] } }, noEmail)).toBe(false);
    expect(evalCond({ any: [unk, t] }, noEmail)).toBe(true);
    expect(evalCond({ any: [unk, leaf(V("domain"), "eq", "y")] }, noEmail)).toBe(false);
    expect(evalCond({ not: { any: [unk, leaf(V("domain"), "eq", "y")] } }, noEmail)).toBe(false);
  });
  it("a false member in all is still false even next to an unknown", () => {
    expect(evalCond({ not: { all: [leaf(V("email"), "eq", "x"), leaf(V("domain"), "eq", "y")] } }, noEmail)).toBe(true);
  });
  it("a missing field under a row is false", () => {
    const e = env({ field: { get: () => undefined, type: () => "string" as ColType } });
    expect(evalCond(leaf({ $field: "owner" }, "eq", V("email")), e)).toBe(false);
  });
});

describe("evalCond typed comparison", () => {
  const field = (row: Record<string, unknown>, types: Record<string, ColType>) => ({
    get: (n: string) => row[n],
    type: (n: string) => types[n] ?? "string",
  });
  it("email normalises both sides", () => {
    const e = env({ field: field({ owner: "  DEV@Example.com " }, { owner: "email" }) });
    expect(evalCond(leaf({ $field: "owner" }, "eq", V("email")), e)).toBe(true);
    const e2 = env({ field: field({ owner: "dev@example.com" }, { owner: "string" }) });
    expect(evalCond(leaf({ $field: "owner" }, "eq", V("email")), e2)).toBe(true);
    const e3 = env({ viewer: { ...viewer, email: "dev@example.com" }, field: field({ owner: "Dev Example" }, { owner: "email" }) });
    expect(evalCond(leaf({ $field: "owner" }, "eq", V("email")), e3)).toBe(false);
  });
  it("email normalises inside lists", () => {
    const e = env({ field: field({ owner: "QA@Example.com" }, { owner: "email" }) });
    expect(evalCond(leaf({ $field: "owner" }, "in", ["qa@example.com", "x@example.com"]), e)).toBe(true);
  });
  it("number fields parse strictly", () => {
    const params = { min: 5 };
    const defs: Record<string, ParamDef> = { min: { type: "number" } };
    const row = (v: string) => env({ params, paramDefs: defs, field: field({ total: v }, { total: "number" }) });
    const c = leaf({ $field: "total" }, "eq", { $param: "min" });
    expect(evalCond(c, row("5"))).toBe(true);
    expect(evalCond(c, row("5.0"))).toBe(true);
    expect(evalCond(c, row("1,000"))).toBe(false);
    expect(evalCond(c, row("abc"))).toBe(false);
    expect(evalCond(c, row(" 5"))).toBe(false);
    // an unparseable value does not become a match under not or ne either
    expect(evalCond({ not: c }, row("abc"))).toBe(false);
    expect(evalCond(leaf({ $field: "total" }, "ne", { $param: "min" }), row("abc"))).toBe(false);
  });
  it("boolean fields accept TRUE and FALSE in any case", () => {
    const row = (v: string) => env({ params: { done: true }, paramDefs: { done: { type: "boolean" } }, field: field({ done: v }, { done: "boolean" }) });
    const c = leaf({ $field: "done" }, "eq", { $param: "done" });
    expect(evalCond(c, row("TRUE"))).toBe(true);
    expect(evalCond(c, row("true"))).toBe(true);
    expect(evalCond(c, row("False"))).toBe(false);
    expect(evalCond(c, row("yes"))).toBe(false);
  });
  it("everything else compares as exact strings", () => {
    const e = env({ field: field({ s: "Open" }, {}) });
    expect(evalCond(leaf({ $field: "s" }, "eq", "Open"), e)).toBe(true);
    expect(evalCond(leaf({ $field: "s" }, "eq", "open"), e)).toBe(false);
  });
});

describe("evalCond optional leaves", () => {
  const defs: Record<string, ParamDef> = { status: { type: "string", maxLength: 10, optional: true } };
  const cond = {
    all: [
      leaf(V("domain"), "eq", "example.com"),
      leaf({ $param: "status" }, "eq", "open", { optional: true }),
    ],
  } as any;
  it("removes the leaf when the param is absent", () => {
    expect(evalCond(cond, env({ params: {}, paramDefs: defs }))).toBe(true);
  });
  it("keeps it when the param is present", () => {
    expect(evalCond(cond, env({ params: { status: "open" }, paramDefs: defs }))).toBe(true);
    expect(evalCond(cond, env({ params: { status: "closed" }, paramDefs: defs }))).toBe(false);
  });
});

describe("paths", () => {
  it("parseDotPath splits and refuses blocked or empty segments", () => {
    expect(parseDotPath("")).toEqual([]);
    expect(parseDotPath("a.b")).toEqual(["a", "b"]);
    expect(parseDotPath("a..b")).toBeNull();
    expect(parseDotPath("a.__proto__")).toBeNull();
    expect(parseDotPath("constructor")).toBeNull();
    expect(parseDotPath("a.prototype.b")).toBeNull();
  });
  it("getPath uses own properties only", () => {
    expect(getPath({ a: { b: 1 } }, ["a", "b"])).toBe(1);
    expect(getPath({ a: 1 }, ["toString"])).toBeUndefined();
    expect(getPath({}, ["__proto__"])).toBeUndefined();
    expect(getPath([10, 20], ["1"])).toBe(20);
    expect(getPath([10], ["map"])).toBeUndefined();
  });
  it("a $result path cannot reach the prototype chain", () => {
    expect(evalCond(leaf({ $result: "constructor" }, "exists"), env({ result: {} }))).toBe(false);
  });
});

describe("validateCond", () => {
  const attributes = new Map([["department", { type: "string" as const }], ["teams", { type: "string[]" as const }]]);
  const params: Record<string, ParamDef> = {
    status: { type: "string", maxLength: 10, optional: true },
    kind: { type: "enum", values: ["a"] },
  };
  const columns = new Map<string, ColType>([["owner", "email"], ["status", "string"]]);
  const run = (cond: unknown, context: "when" | "where" | "fail_if" = "where") => {
    const errors: ValidationError[] = [];
    validateCond(cond, "c", { context, params, attributes, columns }, errors);
    return errors;
  };

  it("accepts a normal tree", () => {
    expect(run({ all: [leaf({ $field: "owner" }, "eq", V("email")), leaf({ $field: "status" }, "eq", { $param: "status" }, { optional: true })] })).toEqual([]);
  });
  it("reports an exact path for a bad leaf", () => {
    const e = run({ all: [leaf({ $field: "owner" }, "eq", V("email")), leaf({ $field: "nope" }, "eq", "x")] });
    expect(e).toHaveLength(1);
    expect(e[0].path).toBe("c.all[1].left.$field");
  });
  it("rejects unknown keys, bad ops, mixed combinators", () => {
    expect(run(leaf(V("email"), "like", "x")).some((e) => e.path === "c.op")).toBe(true);
    expect(run({ ...leaf(V("email"), "eq", "x"), extra: 1 }).some((e) => e.path === "c.extra")).toBe(true);
    expect(run({ all: [], any: [] }).length).toBeGreaterThan(0);
    expect(run({ all: [] }).length).toBeGreaterThan(0);
  });
  it("exists takes no right, others need one", () => {
    expect(run(leaf(V("email"), "exists", "x"))).not.toEqual([]);
    expect(run(leaf(V("email"), "eq"))).not.toEqual([]);
    expect(run(leaf(V("email"), "exists"))).toEqual([]);
  });
  it("operand context: $field in where only, $result in fail_if only", () => {
    expect(run(leaf({ $field: "owner" }, "eq", "x"), "when")).not.toEqual([]);
    expect(run(leaf({ $result: "a" }, "eq", "x"), "where")).not.toEqual([]);
    expect(run(leaf({ $result: "a" }, "eq", "x"), "fail_if")).toEqual([]);
    expect(run(leaf({ $field: "owner" }, "eq", "x"), "fail_if")).not.toEqual([]);
  });
  it("rejects __proto__ and empty $result paths", () => {
    expect(run(leaf({ $result: "a.__proto__" }, "exists"), "fail_if")).not.toEqual([]);
    expect(run(leaf({ $result: "" }, "exists"), "fail_if")).not.toEqual([]);
  });
  it("checks operand kinds against the operator", () => {
    expect(run(leaf(V("groups"), "eq", "idp:a"))).not.toEqual([]);
    expect(run(leaf(V("email"), "contains", "x"))).not.toEqual([]);
    expect(run(leaf(V("attrs.teams"), "contains", "a"))).toEqual([]);
    expect(run(leaf(V("attrs.teams"), "in", ["a"]))).not.toEqual([]);
    expect(run(leaf(V("email"), "in", "x"))).not.toEqual([]);
  });
  it("rejects an undeclared attribute and a bad viewer path", () => {
    expect(run(leaf(V("attrs.nope"), "eq", "x"))).not.toEqual([]);
    expect(run(leaf(V("password"), "eq", "x"))).not.toEqual([]);
  });
  it("a literal compared with viewer.groups must carry idp: or wb:", () => {
    expect(run(leaf(V("groups"), "contains", "sales"))).not.toEqual([]);
    expect(run(leaf(V("groups"), "contains", "idp:sales"))).toEqual([]);
    expect(run(leaf(V("groups"), "intersects", ["wb:a", "b"]))).not.toEqual([]);
    expect(run(leaf(V("groups"), "intersects", ["wb:a", "idp:b"]))).toEqual([]);
  });
  it("optional leaf rules", () => {
    const opt = (extra: any) => leaf({ $param: "status" }, "eq", "x", extra);
    expect(run({ all: [opt({ optional: true })] })).toEqual([]);
    expect(run(opt({ optional: true }))).not.toEqual([]); // not inside an all
    expect(run({ any: [opt({ optional: true })] })).not.toEqual([]);
    expect(run({ not: opt({ optional: true }) })).not.toEqual([]);
    expect(run({ all: [{ all: [opt({ optional: true })] }] })).not.toEqual([]);
    expect(run({ all: [leaf({ $param: "status" }, "eq", V("email"), { optional: true })] })).not.toEqual([]); // $viewer
    expect(run({ all: [leaf({ $param: "kind" }, "eq", "a", { optional: true })] })).not.toEqual([]); // param not optional
    expect(run({ all: [opt({})] })).not.toEqual([]); // optional param without the flag
  });
  it("limits depth and leaves", () => {
    const l = leaf(V("email"), "eq", "x");
    expect(run({ not: { not: { not: { not: l } } } })).toEqual([]);
    expect(run({ not: { not: { not: { not: { not: l } } } } })).not.toEqual([]);
    expect(run({ all: Array.from({ length: 32 }, () => l) })).toEqual([]);
    expect(run({ all: Array.from({ length: 33 }, () => l) })).not.toEqual([]);
    expect(run({ all: [{ all: Array.from({ length: 32 }, () => l) }, l] })).not.toEqual([]);
  });
});
