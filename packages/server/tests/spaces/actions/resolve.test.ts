import { describe, expect, it } from "vitest";
import { escapeFormula, escapeSlack, plainDecimal, resolveArgs, type ResolveEnv } from "../../../src/spaces/actions/resolve";
import type { ActionViewer, ParamDef } from "../../../src/spaces/actions/types";

const viewer: ActionViewer = {
  id: "u1",
  email: "dev@example.com",
  domain: "example.com",
  groups: ["idp:sales"],
  attrs: { region: "emea", jira_account_id: "5b10ac8d82e05b22cc7d4ef5", teams: ["a", "b"] },
  syncedAt: null,
};
const env = (over: Partial<ResolveEnv> = {}): ResolveEnv => ({ viewer, params: {}, uuid: () => "uuid-1", now: () => new Date("2025-01-02T03:04:05.000Z"), ...over });
const ok = (args: Record<string, unknown>, e: ResolveEnv = env()) => {
  const r = resolveArgs(args, e);
  if (!r.ok) throw new Error(`unexpected ${r.kind}`);
  return r.args;
};
const tpl = (text: string, from: any, quote: string) => ({ $template: text, slots: { who: { from, quote } } });

describe("whole-value references", () => {
  it("keep their type", () => {
    const args = ok(
      { a: { $viewer: "email" }, g: { $viewer: "groups" }, n: { $param: "n" }, b: { $param: "b" }, lit: [1, { x: true }] },
      env({ params: { n: 7, b: false } })
    );
    expect(args).toEqual({ a: "dev@example.com", g: ["idp:sales"], n: 7, b: false, lit: [1, { x: true }] });
  });
  it("$gen yields a uuid and a UTC ISO time", () => {
    expect(ok({ i: { $gen: "uuid" }, t: { $gen: "now" } })).toEqual({ i: "uuid-1", t: "2025-01-02T03:04:05.000Z" });
  });
  it("a missing viewer value is a denial", () => {
    expect(resolveArgs({ a: { $viewer: "attrs.nope" } }, env())).toMatchObject({ ok: false, kind: "denied" });
    expect(resolveArgs({ a: { $viewer: "email" } }, env({ viewer: { ...viewer, email: null } }))).toMatchObject({ ok: false, kind: "denied" });
  });
  it("viewer paths look at own properties only", () => {
    expect(resolveArgs({ a: { $viewer: "attrs.constructor" } }, env())).toMatchObject({ ok: false, kind: "denied" });
    expect(resolveArgs({ a: { $viewer: "attrs.__proto__" } }, env())).toMatchObject({ ok: false, kind: "denied" });
  });
  it("a literal __proto__ key stays data and pollutes nothing", () => {
    const args = ok(JSON.parse('{"o":{"__proto__":{"polluted":true},"k":1}}'));
    expect(({} as any).polluted).toBeUndefined();
    expect(Object.keys(args.o as object)).toEqual(["__proto__", "k"]);
  });
  it("does not mutate its input", () => {
    const input = { a: { $viewer: "email" }, l: [{ $param: "n" }] };
    const copy = JSON.stringify(input);
    ok(input, env({ params: { n: 1 } }));
    expect(JSON.stringify(input)).toBe(copy);
  });
});

describe("templates", () => {
  const who = { $viewer: "attrs.jira_account_id" };
  it("renders a slot with the quote", () => {
    expect(ok({ jql: tpl("assignee = {{who}} AND x", who, "double") }).jql).toBe('assignee = "5b10ac8d82e05b22cc7d4ef5" AND x');
    expect(ok({ jql: tpl("a = {{who}}", who, "single") }).jql).toBe("a = '5b10ac8d82e05b22cc7d4ef5'");
  });
  it.each([
    ["a quote", 'a"b'],
    ["a single quote", "a'b"],
    ["a backslash", "a\\b"],
    ["a brace", "a{b"],
    ["a percent sign", "a%b"],
    ["a space", "a b"],
    ["a newline", "a\nb"],
    ["a parenthesis", "a(b)"],
    ["an empty value", ""],
    ["a long value", "a".repeat(129)],
  ])("rejects a viewer value with %s", (_n, value) => {
    const v = { ...viewer, attrs: { ...viewer.attrs, jira_account_id: value } };
    expect(resolveArgs({ jql: tpl("a = {{who}}", who, "double") }, env({ viewer: v }))).toMatchObject({ ok: false, kind: "denied" });
  });
  it("a rejected param value is INVALID_PARAMS and names the param, without the value", () => {
    const defs: Record<string, ParamDef> = { since: { type: "id" } };
    const r = resolveArgs({ q: { $template: "c >= {{who}}", slots: { who: { from: { $param: "since" }, quote: "double" } } } }, env({ params: { since: "a-b" }, paramDefs: defs }));
    expect(r.ok).toBe(true);
    const bad = resolveArgs({ q: { $template: "c >= {{who}}", slots: { who: { from: { $param: "since" }, quote: "double" } } } }, env({ params: { since: "x y" }, paramDefs: { since: { type: "string", maxLength: 9 } } }));
    expect(bad).toMatchObject({ ok: false, kind: "params", param: "since" });
    expect(JSON.stringify(bad)).not.toContain("x y");
  });
  it("an enum value with a space renders inside quotes but not otherwise", () => {
    const defs: Record<string, ParamDef> = { st: { type: "enum", values: ["In Progress", "Done"] } };
    const slot = { $template: "status = {{who}}", slots: { who: { from: { $param: "st" }, quote: "double" } } };
    expect(ok({ q: slot }, env({ params: { st: "In Progress" }, paramDefs: defs })).q).toBe('status = "In Progress"');
    // a non-enum param with a space is refused
    expect(resolveArgs({ q: slot }, env({ params: { st: "In Progress" }, paramDefs: { st: { type: "string", maxLength: 20 } } }))).toMatchObject({ ok: false, kind: "params" });
  });
  it("numbers render as plain decimals, never with an exponent", () => {
    const slot = { $template: "n = {{who}}", slots: { who: { from: { $param: "n" }, quote: "none" } } };
    const defs: Record<string, ParamDef> = { n: { type: "number" } };
    expect(ok({ q: slot }, env({ params: { n: 12.5 }, paramDefs: defs })).q).toBe("n = 12.5");
    expect(resolveArgs({ q: slot }, env({ params: { n: 1e21 }, paramDefs: defs }))).toMatchObject({ ok: false, kind: "params" });
    expect(resolveArgs({ q: slot }, env({ params: { n: 1e-7 }, paramDefs: defs }))).toMatchObject({ ok: false, kind: "params" });
    expect(resolveArgs({ q: slot }, env({ params: { n: Number.NaN }, paramDefs: defs }))).toMatchObject({ ok: false, kind: "params" });
  });
  it("is single pass: a rendered value is never scanned again", () => {
    const text = "{{a}} and {{b}}";
    const t = { $template: text, slots: { a: { from: { $viewer: "attrs.region" }, quote: "none" }, b: { from: { $viewer: "id" }, quote: "none" } } };
    // a value that looks like a marker is rejected by the charset (braces), so use a safe lookalike
    const v = { ...viewer, attrs: { ...viewer.attrs, region: "b" }, id: "u1" };
    expect(ok({ q: t }, env({ viewer: v })).q).toBe("b and u1");
    const braces = { ...viewer, attrs: { ...viewer.attrs, region: "{{b}}" } };
    expect(resolveArgs({ q: t }, env({ viewer: braces }))).toMatchObject({ ok: false, kind: "denied" });
  });
  it("owner text with other braces is kept as is", () => {
    expect(ok({ q: tpl("{ x } {{who}}", { $viewer: "id" }, "none") }).q).toBe("{ x } u1");
  });
});

describe("text sinks", () => {
  it("escapeFormula prefixes a quote only for dangerous first characters", () => {
    for (const s of ["=1+1", "+1", "-1", "@SUM", "\tx", "\rx"]) expect(escapeFormula(s)).toBe(`'${s}`);
    for (const s of ["hello", "a=b", "", "'x"]) expect(escapeFormula(s)).toBe(s);
  });
  it("escapeSlack encodes & < >", () => {
    expect(escapeSlack("<@U1> & <b>")).toBe("&lt;@U1&gt; &amp; &lt;b&gt;");
  });
  it("applies by the tool hint to derived strings only, never literals", () => {
    const e = env({ textSink: "formula", params: { note: "=HYPERLINK(1)" }, viewer: { ...viewer, email: "+dev@example.com" } });
    const args = ok({ v: [["=lit", { $param: "note" }, { $viewer: "email" }]] }, e);
    expect(args.v).toEqual([["=lit", "'=HYPERLINK(1)", "'+dev@example.com"]]);
  });
  it("applies by the reference's escape, with no tool hint", () => {
    const e = env({ params: { note: "=1", t: "<b>" } });
    const args = ok({ a: { $param: "note", escape: "formula" }, b: { $param: "t", escape: "slack" }, c: { $param: "note" } }, e);
    expect(args).toEqual({ a: "'=1", b: "&lt;b&gt;", c: "=1" });
  });
  it("escapes the elements of a derived list", () => {
    expect(ok({ g: { $viewer: "groups", escape: "slack" } }, env({ viewer: { ...viewer, groups: ["a<b"] } })).g).toEqual(["a&lt;b"]);
  });
  it("never escapes numbers or booleans, typed or stringified", () => {
    const e = env({ textSink: "formula", params: { n: -5, b: true } });
    expect(ok({ n: { $param: "n" }, b: { $param: "b" } }, e)).toEqual({ n: -5, b: true });
    expect(ok({ n: { $param: "n" }, b: { $param: "b" } }, { ...e, stringifyScalars: true })).toEqual({ n: "-5", b: "true" });
  });
  it("$gen values are not escaped", () => {
    expect(ok({ i: { $gen: "now" } }, env({ textSink: "slack" })).i).toBe("2025-01-02T03:04:05.000Z");
  });
});

describe("helpers", () => {
  it("plainDecimal", () => {
    expect(plainDecimal(3)).toBe("3");
    expect(plainDecimal(-0.5)).toBe("-0.5");
    expect(plainDecimal(1e21)).toBeNull();
    expect(plainDecimal(Infinity)).toBeNull();
  });
});
