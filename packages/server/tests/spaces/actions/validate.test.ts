import { describe, expect, it } from "vitest";
import { z } from "zod";
import { canonicalJson, contractHash } from "../../../src/spaces/actions/canonical";
import { validateActions, type ValidateDeps } from "../../../src/spaces/actions/validate";

// Realistic input schemas (copied in shape from the sheets and jira plugins).
const tools: Record<string, NonNullable<ReturnType<ValidateDeps["getTool"]>>> = {
  google_sheets_read: { name: "google_sheets_read", integration: "google-sheets", effect: "read", inputSchema: z.object({ spreadsheetId: z.string(), range: z.string() }) },
  google_sheets_append: {
    name: "google_sheets_append",
    integration: "google-sheets",
    effect: "write",
    textSink: "formula",
    inputSchema: z.object({ spreadsheetId: z.string(), range: z.string(), values: z.array(z.array(z.string())) }),
  },
  jira_search_issues: {
    name: "jira_search_issues",
    integration: "atlassian-jira",
    effect: "read",
    inputSchema: z.object({ jql: z.string(), maxResults: z.number().default(10), nextPageToken: z.string().optional(), fields: z.array(z.string()).optional() }),
  },
  jira_delete_issue: { name: "jira_delete_issue", integration: "atlassian-jira", effect: "destructive", inputSchema: z.object({ issueKey: z.string() }) },
  jira_add_comment: { name: "jira_add_comment", integration: "atlassian-jira", effect: "write", inputSchema: z.object({ issueKey: z.string(), body: z.string() }) },
  unlabelled: { name: "unlabelled", integration: "acme", inputSchema: z.object({ q: z.string() }) },
  internal_tool: { name: "internal_tool", integration: "jots", effect: "read", inputSchema: z.object({}) },
  no_delegate: { name: "no_delegate", integration: "acme", effect: "write", delegable: false, inputSchema: z.object({}) },
  piped: { name: "piped", integration: "acme", effect: "read", inputSchema: z.object({ n: z.coerce.number(), flag: z.boolean().optional() }).strict().optional() },
  loose: { name: "loose", integration: "acme", effect: "read", inputSchema: z.any() },
  counter: { name: "counter", integration: "acme", effect: "read", inputSchema: z.object({ count: z.number().int().min(1) }) },
  enumtool: { name: "enumtool", integration: "acme", effect: "read", inputSchema: z.object({ mode: z.enum(["a", "b"]) }) },
};
const deps: ValidateDeps = {
  getTool: (n) => (Object.hasOwn(tools, n) ? tools[n] : undefined),
  isInternalIntegration: (n) => n === "jots",
  attributes: new Map([
    ["region", { type: "string" }],
    ["jira_account_id", { type: "string" }],
    ["teams", { type: "string[]" }],
  ]),
};

const myOrders = () => ({
  description: "Orders that belong to you",
  params: { status: { type: "enum", values: ["open", "closed"], optional: true } },
  when: { left: { $viewer: "groups" }, op: "contains", right: "idp:sales" },
  steps: [{ tool: "google_sheets_read", args: { spreadsheetId: "1AbC", range: "Orders!A:F" } }],
  scope: "result",
  result: {
    rows: "values",
    header: ["order_id", { name: "owner_email", type: "email" }, "status", "total", "region", "created"],
    where: {
      all: [
        { left: { $field: "owner_email" }, op: "eq", right: { $viewer: "email" } },
        { left: { $field: "status" }, op: "eq", right: { $param: "status" }, optional: true },
      ],
    },
    select: ["order_id", "status", "total"],
  },
});
const addOrder = () => ({
  description: "Add an order in your name",
  params: { total: { type: "number", min: 0, max: 1000000 } },
  steps: [
    {
      tool: "google_sheets_append",
      args: {
        spreadsheetId: "1AbC",
        range: "Orders!A:F",
        values: [[{ $gen: "uuid" }, { $viewer: "email" }, "open", { $param: "total" }, { $viewer: "attrs.region" }, { $gen: "now" }]],
      },
    },
  ],
});
const myIssues = () => ({
  description: "Your open issues",
  steps: [
    {
      tool: "jira_search_issues",
      args: {
        jql: { $template: "project = OPS AND assignee = {{who}} AND statusCategory != Done", slots: { who: { from: { $viewer: "attrs.jira_account_id" }, quote: "double" } } },
        maxResults: 50,
      },
    },
  ],
  scope: "query",
  result: { rows: "issues", fields: { key: "key", summary: "summary", status: "status" }, select: ["key", "summary", "status"], limit_arg: "maxResults" },
});

type A = Record<string, any>;
const validate = (actions: unknown) => validateActions(actions, deps);
const errorsOf = (actions: unknown) => {
  const r = validate(actions);
  if (r.ok) throw new Error("expected errors");
  return r.errors;
};
const paths = (actions: unknown) => errorsOf(actions).map((e) => e.path);
const one = (mut: (a: A) => void, base: () => A = myOrders) => {
  const a = base();
  mut(a);
  return { x: a };
};
const plain = () => ({ steps: [{ tool: "google_sheets_read", args: { spreadsheetId: "a", range: "b" } }] });
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe("accepting: the three spec examples", () => {
  const all = () => ({ my_orders: myOrders(), add_order: addOrder(), my_issues: myIssues() });
  it("validates and returns the canonical form", () => {
    const r = validate(all());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tools).toEqual(["google_sheets_append", "google_sheets_read", "jira_search_issues"]);
    expect(r.flags).toEqual({ my_orders: [], add_order: ["no_when", "write_without_fail_if"], my_issues: ["no_when"] });
    expect(Object.keys(r.actions)).toEqual(expect.arrayContaining(["my_orders", "add_order", "my_issues"]));
  });
  it("the canonical form is stable under key order and idempotent", () => {
    const r1 = validate(all());
    const reordered = JSON.parse(JSON.stringify(all(), (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v)));
    const r2 = validate(reordered);
    expect(r1.ok && r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;
    expect(canonicalJson(r1.actions)).toBe(canonicalJson(r2.actions));
    expect(contractHash(r1.tools, r1.actions)).toBe(contractHash(r2.tools, r2.actions));
    const again = validate(r1.actions);
    expect(again.ok && canonicalJson(again.actions)).toBe(canonicalJson(r1.actions));
  });
});

describe("limits", () => {
  it("at most 32 actions", () => {
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`a${i}`, addOrder()]));
    expect(validate(many(32)).ok).toBe(true);
    expect(errorsOf(many(33))[0].message).toMatch(/32/);
  });
  it("at most 16 params per action", () => {
    const params = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, { type: "boolean" }]));
    expect(validate(one((a) => (a.params = params(16)), plain)).ok).toBe(true);
    expect(paths(one((a) => (a.params = params(17)), plain))).toContain("x.params");
  });
  it("64 KiB for the whole actions JSON", () => {
    const big = one((a) => (a.description = "ok"), addOrder);
    big.x.steps[0].args.range = "x".repeat(70_000);
    expect(errorsOf(big)[0].message).toMatch(/64 KiB/);
  });
  it("64 KiB is measured again on the canonical output, after defaults are pinned", () => {
    // Exactly at the limit as written; the pinned schema default (maxResults 10) pushes the canonical form over.
    const mk = (n: number) => ({ x: { steps: [{ tool: "jira_search_issues", args: { jql: "x".repeat(n) } }], scope: "all_viewers", result: { pick: { k: "k" } } } });
    const written = Buffer.byteLength(JSON.stringify(mk(0)), "utf8");
    const a = mk(65_536 - written);
    expect(Buffer.byteLength(JSON.stringify(a), "utf8")).toBe(65_536);
    const r = validate(a);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0].message).toMatch(/64 KiB/);
  });
  it("names match [a-z][a-z0-9_]{0,39}", () => {
    expect(validate({ ok_name1: addOrder() }).ok).toBe(true);
    for (const n of ["Bad", "1a", "a-b", "a".repeat(41), "__proto__"]) {
      expect(paths({ [n]: addOrder() })).toContain(n);
    }
    expect(paths(one((a) => (a.params = { "Bad": { type: "boolean" } }), plain))).toContain("x.params.Bad");
  });
  it("description is plain text of at most 200 characters", () => {
    expect(validate(one((a) => (a.description = "d".repeat(200)), addOrder)).ok).toBe(true);
    expect(paths(one((a) => (a.description = "d".repeat(201)), addOrder))).toContain("x.description");
    expect(paths(one((a) => (a.description = "a\nb"), addOrder))).toContain("x.description");
  });
  it("needs at least one action; root must be an object", () => {
    expect(errorsOf({})[0].path).toBe("");
    expect(errorsOf([])[0].path).toBe("");
    expect(errorsOf(null)[0].path).toBe("");
  });
});

describe("unknown keys are rejected at every level", () => {
  it.each([
    ["action", (a: A) => (a.bogus = 1), "x.bogus"],
    ["step", (a: A) => (a.steps[0].extra = 1), "x.steps[0].extra"],
    ["param", (a: A) => (a.params.total.extra = 1), "x.params.total.extra"],
    ["result", (a: A) => (a.result.extra = 1), "x.result.extra"],
    ["header entry", (a: A) => (a.result.header[1].extra = 1), "x.result.header[1].extra"],
    ["condition leaf", (a: A) => (a.when.extra = 1), "x.when.extra"],
  ])("%s", (_n, mut, path) => {
    const base = path.includes("params.total") ? addOrder : myOrders;
    expect(paths(one(mut, base))).toContain(path);
  });
  it("ref and template objects", () => {
    expect(paths(one((a) => (a.steps[0].args.range = { $viewer: "email", extra: 1 }), myOrders))).toContain("x.steps[0].args.range.extra");
    expect(paths(one((a) => (a.steps[0].args.jql.extra = 1), myIssues))).toContain("x.steps[0].args.jql.extra");
    expect(paths(one((a) => (a.steps[0].args.jql.slots.who.extra = 1), myIssues))).toContain("x.steps[0].args.jql.slots.who.extra");
  });
});

describe("params", () => {
  const withParam = (p: unknown) => one((a) => (a.params = { p }), plain);
  it.each([
    ["string without maxLength", { type: "string" }],
    ["string maxLength over 2000", { type: "string", maxLength: 2001 }],
    ["string maxLength zero", { type: "string", maxLength: 0 }],
    ["integer with a float bound", { type: "integer", min: 0.5 }],
    ["min over max", { type: "number", min: 5, max: 1 }],
    ["enum without values", { type: "enum" }],
    ["enum with 51 values", { type: "enum", values: Array.from({ length: 51 }, (_, i) => `v${i}`) }],
    ["enum with duplicates", { type: "enum", values: ["a", "a"] }],
    ["enum with an empty value", { type: "enum", values: [""] }],
    ["unknown type", { type: "regex" }],
    ["optional not boolean", { type: "boolean", optional: "yes" }],
    ["not an object", "string"],
  ])("rejects %s", (_n, p) => {
    expect(paths(withParam(p)).some((x) => x.startsWith("x.params.p"))).toBe(true);
  });
  it.each([
    [{ type: "string", maxLength: 2000 }],
    [{ type: "integer", min: 0, max: 5 }],
    [{ type: "number" }],
    [{ type: "boolean" }],
    [{ type: "enum", values: ["a"] }],
    [{ type: "enum", values: Array.from({ length: 50 }, (_, i) => `v${i}`) }],
    [{ type: "uuid" }],
    [{ type: "date" }],
    [{ type: "datetime" }],
    [{ type: "id" }],
    [{ type: "email" }],
  ])("accepts %j", (p) => {
    expect(validate(withParam(p)).ok).toBe(true);
  });
});

describe("steps and tools", () => {
  it("exactly one step", () => {
    expect(paths(one((a) => (a.steps = []), addOrder))).toContain("x.steps");
    expect(paths(one((a) => a.steps.push(clone(a.steps[0])), addOrder))).toContain("x.steps");
    expect(paths(one((a) => delete a.steps, addOrder))).toContain("x.steps");
  });
  it("the tool must exist, not be internal, not be delegable:false", () => {
    expect(paths(one((a) => (a.steps[0].tool = "nope"), addOrder))).toContain("x.steps[0].tool");
    expect(paths(one((a) => ((a.steps[0].tool = "internal_tool"), (a.steps[0].args = {})), addOrder))).toContain("x.steps[0].tool");
    expect(paths(one((a) => ((a.steps[0].tool = "no_delegate"), (a.steps[0].args = {})), addOrder))).toContain("x.steps[0].tool");
  });
  it("every top-level argument must be a key of the input schema", () => {
    expect(paths(one((a) => (a.steps[0].args.bogus = 1), addOrder))).toContain("x.steps[0].args.bogus");
  });
  it("a top-level account argument is refused", () => {
    const tool = { ...tools.google_sheets_read, inputSchema: z.object({ account: z.string().optional(), spreadsheetId: z.string(), range: z.string() }) };
    const d: ValidateDeps = { ...deps, getTool: (n) => (n === "google_sheets_read" ? tool : deps.getTool(n)) };
    const a = one((x) => (x.steps[0].args.account = "work"), myOrders);
    const r = validateActions(a, d);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.path)).toContain("x.steps[0].args.account");
  });
  it("when the schema is not an object after unwrapping, the key check is skipped", () => {
    const ok = { x: { steps: [{ tool: "loose", args: { whatever: 1 } }] } };
    expect(validate(ok).ok).toBe(true);
  });
  it("unwraps ZodEffects, ZodOptional and ZodDefault to find the keys", () => {
    expect(paths({ x: { steps: [{ tool: "piped", args: { n: 1, bogus: 2 } }] } })).toContain("x.steps[0].args.bogus");
    expect(validate({ x: { steps: [{ tool: "piped", args: { n: 1 } }] } }).ok).toBe(true);
  });
  it("tools are derived: sorted and unique", () => {
    const r = validate({ b: addOrder(), a: addOrder(), c: myOrders() });
    expect(r.ok && r.tools).toEqual(["google_sheets_append", "google_sheets_read"]);
  });
});

describe("arguments", () => {
  const args = (v: unknown) => one((a) => (a.steps[0].args.range = v), myOrders);
  it("a literal object with a $ key that is not a valid reference is refused at any depth", () => {
    expect(paths(args({ $evil: 1 }))).toContain("x.steps[0].args.range");
    expect(paths(args({ $viewer: "email", $param: "status" }))).toContain("x.steps[0].args.range");
    expect(paths(args({ $viewer: "email", plain: 1 }))).toContain("x.steps[0].args.range.plain");
    expect(paths(one((a) => (a.steps[0].args.range = [{ deep: { $nope: 1 } }]), myOrders))).toContain("x.steps[0].args.range[0].deep");
    expect(paths(args({ $gen: "uuid", $viewer: "id" }))).toContain("x.steps[0].args.range");
  });
  it("a literal string containing {{vault: is refused, also nested and in keys", () => {
    expect(paths(args("{{vault:SECRET}}"))).toContain("x.steps[0].args.range");
    expect(paths(args(["a", { k: "x {{vault:S}} y" }]))).toContain("x.steps[0].args.range[1].k");
    expect(paths(args({ "{{vault:S}}": 1 }))).toContain("x.steps[0].args.range.{{vault:S}}");
  });
  it("viewer reference checks", () => {
    for (const p of ["id", "email", "domain", "attrs.region"]) expect(validate(args({ $viewer: p })).ok).toBe(true);
    for (const p of ["name", "attrs.unknown", "attrs", "groups.0", ""]) {
      expect(validate(args({ $viewer: p })).ok).toBe(false);
    }
    expect(paths(args({ $viewer: "attrs.unknown" }))).toContain("x.steps[0].args.range.$viewer");
  });
  it("$param must be declared, and an optional param cannot be used in arguments", () => {
    expect(paths(args({ $param: "nope" }))).toContain("x.steps[0].args.range.$param");
    expect(errorsOf(args({ $param: "status" })).some((e) => /optional/.test(e.message))).toBe(true);
  });
  it("$gen is uuid or now", () => {
    expect(validate(args({ $gen: "uuid" })).ok).toBe(true);
    expect(validate(args({ $gen: "now" })).ok).toBe(true);
    expect(paths(args({ $gen: "random" }))).toContain("x.steps[0].args.range.$gen");
  });
  it("escape is formula or slack", () => {
    expect(validate(args({ $viewer: "email", escape: "formula" })).ok).toBe(true);
    expect(validate(args({ $viewer: "email", escape: "slack" })).ok).toBe(true);
    expect(paths(args({ $viewer: "email", escape: "sql" }))).toContain("x.steps[0].args.range.escape");
  });
  it("a reference of the wrong type fails against the input schema, with a path", () => {
    const e = errorsOf(one((a) => (a.steps[0].args.spreadsheetId = { $viewer: "groups" }), myOrders));
    expect(e.some((x) => x.path === "x.steps[0].args.spreadsheetId")).toBe(true);
    const e2 = errorsOf({ x: { params: { n: { type: "boolean" } }, steps: [{ tool: "counter", args: { count: { $param: "n" } } }] } });
    expect(e2.some((x) => x.path === "x.steps[0].args.count")).toBe(true);
  });
  it("numbers and booleans that the schema takes as strings are accepted", () => {
    expect(validate({ x: addOrder() }).ok).toBe(true); // total (number) into z.string()
  });
  it("a literal that does not fit the schema is refused", () => {
    expect(paths(one((a) => (a.steps[0].args.maxResults = "many"), myIssues))).toContain("x.steps[0].args.maxResults");
  });
  it("defaults are pinned into the stored arguments", () => {
    const a = one((x) => delete x.steps[0].args.maxResults, myIssues);
    delete (a.x as any).result.limit_arg;
    const r = validate(a);
    expect(r.ok).toBe(true);
    if (r.ok) expect((r.actions.x.steps[0].args as any).maxResults).toBe(10);
  });
  it("optional schema keys that are absent are not added", () => {
    const r = validate(one((x) => (x.result.limit_arg = "maxResults"), myIssues));
    expect(r.ok && Object.keys(r.actions.x.steps[0].args).sort()).toEqual(["jql", "maxResults"]);
  });
  it("a pinned default can satisfy limit_arg", () => {
    const a = one((x) => delete x.steps[0].args.maxResults, myIssues);
    expect(validate(a).ok).toBe(true);
  });
  it("a string enum argument needs a value from the schema", () => {
    expect(validate({ x: { steps: [{ tool: "enumtool", args: { mode: "a" } }] } }).ok).toBe(true);
    expect(paths({ x: { steps: [{ tool: "enumtool", args: { mode: "z" } }] } })).toContain("x.steps[0].args.mode");
  });
});

describe("templates", () => {
  const tpl = (mut: (t: any) => void) => one((a) => mut(a.steps[0].args.jql), myIssues);
  it("every marker needs a slot and every slot a marker", () => {
    expect(paths(tpl((t) => (t.$template += " AND x = {{other}}")))).toContain("x.steps[0].args.jql.slots");
    expect(paths(tpl((t) => (t.slots.extra = { from: { $viewer: "id" }, quote: "double" })))).toContain("x.steps[0].args.jql.slots.extra");
  });
  it("stray braces and vault references are refused", () => {
    expect(paths(tpl((t) => (t.$template += " {{")))).toContain("x.steps[0].args.jql.$template");
    expect(paths(tpl((t) => (t.$template += " {{vault:S}}")))).toContain("x.steps[0].args.jql.$template");
  });
  it("a template needs slots and a valid quote", () => {
    expect(paths(tpl((t) => delete t.slots))).toContain("x.steps[0].args.jql.slots");
    expect(paths(tpl((t) => (t.slots.who.quote = "backtick")))).toContain("x.steps[0].args.jql.slots.who.quote");
  });
  it("from is a $viewer or $param reference only", () => {
    expect(paths(tpl((t) => (t.slots.who.from = { $gen: "uuid" })))).toContain("x.steps[0].args.jql.slots.who.from");
    expect(paths(tpl((t) => (t.slots.who.from = "x")))).toContain("x.steps[0].args.jql.slots.who.from");
  });
  it("a string[] viewer value and groups are refused", () => {
    expect(paths(tpl((t) => (t.slots.who.from = { $viewer: "attrs.teams" })))).toContain("x.steps[0].args.jql.slots.who.from.$viewer");
    expect(paths(tpl((t) => (t.slots.who.from = { $viewer: "groups" })))).toContain("x.steps[0].args.jql.slots.who.from.$viewer");
  });
  it("a string param is refused, typed params are accepted", () => {
    const base = (type: any) => ({ x: { params: { p: type }, steps: [{ tool: "jira_search_issues", args: { jql: { $template: "a = {{s}}", slots: { s: { from: { $param: "p" }, quote: "double" } } }, maxResults: 5 } }] } });
    expect(paths(base({ type: "string", maxLength: 10 }))).toContain("x.steps[0].args.jql.slots.s.from.$param");
    for (const type of [{ type: "id" }, { type: "integer" }, { type: "date" }, { type: "email" }, { type: "uuid" }, { type: "enum", values: ["a b"] }]) {
      expect(validate(base(type)).ok).toBe(true);
    }
  });
  it("an optional param cannot fill a slot", () => {
    const a = { x: { params: { p: { type: "id", optional: true } }, steps: [{ tool: "jira_search_issues", args: { jql: { $template: "a = {{s}}", slots: { s: { from: { $param: "p" }, quote: "double" } } } } }] } };
    expect(paths(a)).toContain("x.steps[0].args.jql.slots.s.from.$param");
  });
  it("quote none is only for integer, number, boolean and enums without a space", () => {
    const base = (type: any) => ({ x: { params: { p: type }, steps: [{ tool: "jira_search_issues", args: { jql: { $template: "n = {{s}}", slots: { s: { from: { $param: "p" }, quote: "none" } } } } }] } });
    for (const type of [{ type: "integer" }, { type: "number" }, { type: "boolean" }, { type: "enum", values: ["a", "b"] }]) expect(validate(base(type)).ok).toBe(true);
    for (const type of [{ type: "enum", values: ["a b"] }, { type: "id" }, { type: "email" }, { type: "date" }]) {
      expect(paths(base(type))).toContain("x.steps[0].args.jql.slots.s.quote");
    }
    expect(paths(tpl((t) => (t.slots.who.quote = "none")))).toContain("x.steps[0].args.jql.slots.who.quote");
  });
  it("a quote none slot may not follow a '-' or another marker, nor be followed by another marker", () => {
    const t = (text: string, slotsExtra: Record<string, unknown> = {}) => ({
      x: {
        params: { n: { type: "integer" }, m: { type: "integer" } },
        steps: [{ tool: "jira_search_issues", args: { jql: { $template: text, slots: { n: { from: { $param: "n" }, quote: "none" }, ...slotsExtra } } } }],
      },
    });
    const m = { m: { from: { $param: "m" }, quote: "none" } };
    expect(validate(t("a = {{n}}")).ok).toBe(true);
    expect(validate(t("a - {{n}} - b")).ok).toBe(true);
    const dash = errorsOf(t("1 -{{n}}"));
    expect(dash.map((e) => e.path)).toContain("x.steps[0].args.jql.slots.n.quote");
    expect(dash[0].message).toMatch(/'-'|minus/i);
    expect(paths(t("{{m}}{{n}}", m))).toContain("x.steps[0].args.jql.slots.n.quote");
    expect(paths(t("{{n}}{{m}}", m))).toContain("x.steps[0].args.jql.slots.n.quote");
    // A quoted slot next to a marker is fine.
    const q = { m: { from: { $param: "m" }, quote: "double" } };
    expect(validate(t("a {{n}} {{m}}", q)).ok).toBe(true);
  });
  it("enum values that could never render are refused for slots", () => {
    const a = { x: { params: { p: { type: "enum", values: ["a'b"] } }, steps: [{ tool: "jira_search_issues", args: { jql: { $template: "n = {{s}}", slots: { s: { from: { $param: "p" }, quote: "double" } } } } }] } };
    expect(paths(a)).toContain("x.steps[0].args.jql.slots.s.from.$param");
  });
  it("a template where the schema wants a number fails the schema parse", () => {
    expect(paths(one((a) => (a.steps[0].args.maxResults = clone(a.steps[0].args.jql)), myIssues))).toContain("x.steps[0].args.maxResults");
  });
});

describe("scope", () => {
  it("is required on a read action that returns data", () => {
    expect(paths(one((a) => delete a.scope, myOrders))).toContain("x.scope");
    expect(paths(one((a) => delete a.scope, myIssues))).toContain("x.scope");
  });
  it("is required for rows whatever the tool's effect, and for pick only on read tools", () => {
    const rows = { rows: "r", fields: { a: "a" }, select: ["a"] };
    const act = (tool: string, args: unknown, result: unknown) => ({ x: { steps: [{ tool, args }], result } });
    expect(paths(act("unlabelled", { q: "a" }, rows))).toContain("x.scope");
    expect(paths(act("jira_add_comment", { issueKey: "A-1", body: "b" }, rows))).toContain("x.scope");
    expect(validate(act("unlabelled", { q: "a" }, { pick: { k: "k" } })).ok).toBe(true);
  });
  it("is not required without result, or on a write tool", () => {
    expect(validate({ x: { steps: [{ tool: "google_sheets_read", args: { spreadsheetId: "a", range: "b" } }] } }).ok).toBe(true);
    expect(validate({ x: { steps: [{ tool: "jira_add_comment", args: { issueKey: "A-1", body: "b" } }], result: { pick: { k: "id" } } } }).ok).toBe(true);
  });
  it("must be a known value and needs data to scope", () => {
    expect(paths(one((a) => (a.scope = "everyone"), myOrders))).toContain("x.scope");
    expect(paths(one((a) => (a.scope = "all_viewers"), addOrder))).toContain("x.scope");
  });
  it("result: a where that compares a $field with a $viewer reference", () => {
    const where = (w: unknown) => one((a) => (a.result.where = w), myOrders);
    const leaf = (extra: any = {}) => ({ left: { $field: "owner_email" }, op: "eq", right: { $viewer: "email" }, ...extra });
    expect(validate(where(leaf())).ok).toBe(true); // a bare leaf
    expect(validate(where({ all: [leaf()] })).ok).toBe(true);
    expect(validate(where({ left: { $viewer: "email" }, op: "eq", right: { $field: "owner_email" } })).ok).toBe(true);
    expect(validate(where({ left: { $field: "owner_email" }, op: "in", right: { $viewer: "attrs.teams" } })).ok).toBe(true);
    expect(paths(where({ any: [leaf(), leaf()] }))).toContain("x.result.where");
    expect(paths(where({ not: leaf() }))).toContain("x.result.where");
    expect(paths(where({ all: [{ left: { $field: "status" }, op: "eq", right: "open" }] }))).toContain("x.result.where");
    expect(paths(where({ all: [{ left: { $field: "owner_email" }, op: "ne", right: { $viewer: "email" } }] }))).toContain("x.result.where");
    expect(paths(where({ all: [{ left: { $field: "owner_email" }, op: "exists" }] }))).toContain("x.result.where");
    expect(paths(where({ all: [{ all: [leaf()] }] }))).toContain("x.result.where");
    expect(paths(one((a) => delete a.result.where, myOrders))).toContain("x.result.where");
  });
  it("result: an optional leaf cannot be the scoping leaf", () => {
    const a = one((x) => {
      x.params = { owner: { type: "email", optional: true } };
      x.result.where = { all: [{ left: { $field: "owner_email" }, op: "eq", right: { $param: "owner" }, optional: true }] };
    }, myOrders);
    expect(paths(a)).toContain("x.result.where");
  });
  it("result: not for a pick result", () => {
    expect(paths(one((a) => ((a.scope = "result"), (a.result = { pick: { k: "k" } })), myOrders))).toContain("x.scope");
  });
  it("query: some argument is or has a slot from a $viewer reference", () => {
    expect(validate(one(() => {}, myIssues)).ok).toBe(true);
    expect(paths(one((a) => (a.steps[0].args.jql = "project = OPS"), myIssues))).toContain("x.steps[0].args");
    expect(paths(one((a) => (a.steps[0].args.jql.slots.who.from = { $param: "p" }), myIssues))).not.toContain("x.steps[0].args");
    const direct = { x: { steps: [{ tool: "google_sheets_read", args: { spreadsheetId: "a", range: { $viewer: "attrs.region" } } }], scope: "query", result: { pick: { r: "range" } } } };
    expect(validate(direct).ok).toBe(true);
    const viaParam = { x: { params: { r: { type: "id" } }, steps: [{ tool: "google_sheets_read", args: { spreadsheetId: "a", range: { $param: "r" } } }], scope: "query", result: { pick: { r: "range" } } } };
    expect(paths(viaParam)).toContain("x.steps[0].args");
  });
  it("all_viewers is accepted and flagged", () => {
    const r = validate(one((a) => (a.scope = "all_viewers"), myIssues));
    expect(r.ok && r.flags.x).toContain("all_viewers");
  });
});

describe("flags", () => {
  const flagsOf = (a: unknown) => {
    const r = validate(a);
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    return r.flags;
  };
  it("no_when when there is no when", () => {
    expect(flagsOf({ x: myOrders() }).x).not.toContain("no_when");
    expect(flagsOf({ x: myIssues() }).x).toContain("no_when");
  });
  it("param_in_query for a query action with a $param in its arguments or slots, in a stable order", () => {
    expect(flagsOf({ x: myIssues() }).x).not.toContain("param_in_query");
    const slot = one((a) => {
      a.params = { p: { type: "integer" } };
      a.steps[0].args.maxResults = { $param: "p" };
      delete a.result.limit_arg;
    }, myIssues);
    expect(flagsOf(slot).x).toEqual(["no_when", "param_in_query"]);
    const inSlot = one((a) => {
      a.params = { p: { type: "enum", values: ["a", "b"] }, t: { type: "string", maxLength: 5 } };
      a.steps[0].args.jql.$template += " AND x = {{p}}";
      a.steps[0].args.jql.slots.p = { from: { $param: "p" }, quote: "double" };
    }, myIssues);
    expect(flagsOf(inSlot).x).toContain("param_in_query");
    expect(flagsOf(inSlot).x).toEqual(["no_when", "param_in_query", "free_text"]);
    const allv = one((a) => {
      a.scope = "all_viewers";
      a.params = { p: { type: "integer" } };
      a.steps[0].args.maxResults = { $param: "p" };
      delete a.result.limit_arg;
    }, myIssues);
    expect(flagsOf(allv).x).not.toContain("param_in_query");
    const all = one((a) => {
      a.params = { p: { type: "integer" }, s: { type: "string", maxLength: 5 } };
      a.steps[0].args.maxResults = { $param: "p" };
      delete a.result.limit_arg;
    }, myIssues);
    const f = flagsOf(all).x;
    expect(f).toEqual(["no_when", "param_in_query", "free_text"]);
  });
  it("write_without_fail_if for write and destructive tools without fail_if, including unlabelled", () => {
    expect(flagsOf({ x: addOrder() }).x).toContain("write_without_fail_if");
    expect(flagsOf({ x: { steps: [{ tool: "jira_delete_issue", args: { issueKey: "A-1" } }] } }).x).toContain("write_without_fail_if");
    expect(flagsOf({ x: { steps: [{ tool: "unlabelled", args: { q: "a" } }] } }).x).toContain("write_without_fail_if");
    const withFail = { x: { ...addOrder(), result: { fail_if: [{ left: { $result: "error" }, op: "exists" }] } } };
    expect(flagsOf(withFail).x).not.toContain("write_without_fail_if");
    expect(flagsOf({ x: myOrders() }).x).not.toContain("write_without_fail_if");
  });
  it("free_text when there is a string param", () => {
    const a = { x: { params: { note: { type: "string", maxLength: 100 } }, steps: [{ tool: "jira_add_comment", args: { issueKey: "A-1", body: { $param: "note" } } }] } };
    expect(flagsOf(a).x).toEqual(["no_when", "write_without_fail_if", "free_text"]);
    expect(flagsOf({ x: addOrder() }).x).not.toContain("free_text");
  });
});

describe("result", () => {
  const res = (mut: (r: any) => void, base: () => A = myOrders) => one((a) => mut(a.result), base);
  it("exactly one of header and fields", () => {
    expect(paths(res((r) => (r.fields = { a: "a" })))).toContain("x.result");
    expect(paths(res((r) => delete r.header))).toContain("x.result");
  });
  it("rows is required and a safe dot path", () => {
    expect(paths(res((r) => delete r.rows))).toContain("x.result.rows");
    for (const p of ["a..b", "a.__proto__", "constructor", "x.prototype"]) expect(paths(res((r) => (r.rows = p)))).toContain("x.result.rows");
    expect(validate(res((r) => (r.rows = ""))).ok).toBe(true);
  });
  it("select is required and names listed columns only", () => {
    expect(paths(res((r) => delete r.select))).toContain("x.result.select");
    expect(paths(res((r) => (r.select = [])))).toContain("x.result.select");
    expect(paths(res((r) => (r.select = ["order_id", "nope"])))).toContain("x.result.select[1]");
    expect(paths(res((r) => (r.select = ["order_id", "order_id"])))).toContain("x.result.select");
  });
  it("header: no duplicates, valid types", () => {
    expect(paths(res((r) => r.header.push("status")))).toContain("x.result.header[6]");
    expect(paths(res((r) => (r.header[1].type = "date")))).toContain("x.result.header[1].type");
  });
  it("fields: a non-empty safe dot path per name", () => {
    const f = (v: unknown) => res((r) => ((r.fields = { a: v }), delete r.header, (r.select = ["a"]), (r.where = undefined)), myIssues);
    expect(validate(f("a.b")).ok).toBe(true);
    expect(validate(f({ path: "a.b", type: "number" })).ok).toBe(true);
    for (const v of ["", "a..b", "__proto__.x", 5]) expect(paths(f(v))).toContain("x.result.fields.a");
  });
  it("where may only name listed fields, with the exact path", () => {
    const e = errorsOf(res((r) => (r.where.all[1].left = { $field: "nope" })));
    expect(e.map((x) => x.path)).toEqual(["x.result.where.all[1].left.$field"]);
  });
  it("limit_arg names a top-level literal positive integer", () => {
    expect(validate(res((r) => (r.limit_arg = "maxResults"), myIssues)).ok).toBe(true);
    expect(paths(res((r) => (r.limit_arg = "nope"), myIssues))).toContain("x.result.limit_arg");
    expect(paths(res((r) => (r.limit_arg = "jql"), myIssues))).toContain("x.result.limit_arg");
    expect(paths(one((a) => (a.steps[0].args.maxResults = 0), myIssues))).toContain("x.result.limit_arg");
    expect(paths(one((a) => (a.steps[0].args.maxResults = 1.5), myIssues))).toContain("x.result.limit_arg");
    const viaRef = { x: { params: { n: { type: "integer", min: 1, max: 5 } }, steps: [{ tool: "counter", args: { count: { $param: "n" } } }], scope: "all_viewers", result: { rows: "r", fields: { a: "a" }, select: ["a"], limit_arg: "count" } } };
    expect(paths(viaRef)).toContain("x.result.limit_arg");
  });
  it("max_rows is 1 to 1000", () => {
    expect(validate(res((r) => (r.max_rows = 1000))).ok).toBe(true);
    expect(paths(res((r) => (r.max_rows = 1001)))).toContain("x.result.max_rows");
    expect(paths(res((r) => (r.max_rows = 0)))).toContain("x.result.max_rows");
  });
  it("pick: a map of output names to safe dot paths, no other row keys", () => {
    const pick = (p: unknown) => one((a) => ((a.scope = "all_viewers"), (a.result = { pick: p })), myOrders);
    expect(validate(pick({ ts: "meta.ts" })).ok).toBe(true);
    expect(paths(pick({ ts: "" }))).toContain("x.result.pick.ts");
    expect(paths(pick({ ts: "a.__proto__" }))).toContain("x.result.pick.ts");
    expect(paths(pick({}))).toContain("x.result.pick");
    expect(paths(one((a) => (a.result = { pick: { a: "a" }, select: ["a"] }), myOrders))).toContain("x.result.select");
  });
  it("fail_if: a list of conditions over $result, validated like any condition", () => {
    const f = (c: unknown) => res((r) => (r.fail_if = c));
    expect(validate(f([{ left: { $result: "error" }, op: "exists" }])).ok).toBe(true);
    expect(paths(f([{ left: { $field: "status" }, op: "eq", right: "x" }]))).toContain("x.result.fail_if[0].left");
    expect(paths(f([]))).toContain("x.result.fail_if");
    expect(paths(f("nope"))).toContain("x.result.fail_if");
  });
  it("a fail_if only result is accepted and has no scope", () => {
    const a = { x: { ...addOrder(), result: { fail_if: [{ left: { $result: "error" }, op: "exists" }] } } };
    expect(validate(a).ok).toBe(true);
    expect(paths({ x: { ...a.x, scope: "all_viewers" } })).toContain("x.scope");
    expect(paths({ x: { ...addOrder(), result: { select: ["a"] } } })).toContain("x.result.rows");
  });
});

describe("when", () => {
  it("is validated with the condition grammar", () => {
    expect(paths(one((a) => (a.when = { left: { $field: "x" }, op: "eq", right: "a" }), myOrders))).toContain("x.when.left");
    expect(paths(one((a) => (a.when = { left: { $viewer: "groups" }, op: "contains", right: "sales" }), myOrders))).toContain("x.when.right");
    expect(validate(one((a) => (a.when = { all: [{ left: { $viewer: "attrs.region" }, op: "in", right: ["a", "b"] }] }), myOrders)).ok).toBe(true);
  });
});

describe("errors read for an agent", () => {
  it("collects several errors with different paths and does not stop at the first", () => {
    const e = errorsOf({ x: { ...addOrder(), bogus: 1, params: { total: { type: "string" } } } });
    expect(e.length).toBeGreaterThanOrEqual(2);
    for (const x of e) {
      expect(x.path).toEqual(expect.any(String));
      expect(x.message.length).toBeGreaterThan(10);
    }
  });
});
