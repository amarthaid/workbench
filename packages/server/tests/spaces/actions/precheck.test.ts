import { describe, expect, it } from "vitest";
import { z } from "zod";
import { precheckAction, runAction } from "../../../src/spaces/actions/run";
import { referencesIdentityAttributes } from "../../../src/spaces/actions/refs";
import type { ActionDef, ActionTool, ActionViewer } from "../../../src/spaces/actions/types";

const tool: ActionTool = { name: "t", effect: "write", inputSchema: z.object({ who: z.string(), n: z.number() }) };
const viewer = (over: Partial<ActionViewer> = {}): ActionViewer => ({
  id: "u1",
  email: "dev@example.com",
  domain: "example.com",
  groups: ["wb:ops"],
  attrs: {},
  syncedAt: null,
  ...over,
});
const def: ActionDef = {
  params: { n: { type: "integer", min: 0, max: 9 } },
  when: { left: { $viewer: "groups" }, op: "contains", right: "wb:ops" },
  steps: [{ tool: "t", args: { who: { $viewer: "email" }, n: { $param: "n" } } }],
};

describe("precheckAction", () => {
  it("returns the resolved arguments and the normalised params without executing", () => {
    expect(precheckAction(def, { viewer: viewer(), params: { n: 3 }, tool })).toEqual({
      ok: true,
      args: { who: "dev@example.com", n: 3 },
      paramValues: { n: 3 },
      paramDefs: def.params,
    });
  });

  it("fails like runAction: when false is ACTION_DENIED, even with bad params", () => {
    const r = precheckAction(def, { viewer: viewer({ groups: [] }), params: { n: "x" }, tool });
    expect(r).toMatchObject({ ok: false, status: 403, code: "ACTION_DENIED" });
  });

  it("fails like runAction: bad params name the param", () => {
    expect(precheckAction(def, { viewer: viewer(), params: { n: 99 }, tool })).toMatchObject({
      ok: false,
      status: 400,
      code: "INVALID_PARAMS",
      param: "n",
    });
  });

  it("a missing viewer value is ACTION_DENIED", () => {
    expect(precheckAction(def, { viewer: viewer({ email: null }), params: { n: 1 }, tool })).toMatchObject({ ok: false, code: "ACTION_DENIED" });
  });

  it("runAction and precheckAction agree on every failure and runAction executes only after it passes", async () => {
    let ran = 0;
    const execute = async () => {
      ran++;
      return { result: {} };
    };
    for (const [v, params] of [
      [viewer({ groups: [] }), { n: 1 }],
      [viewer(), { n: 99 }],
      [viewer({ email: null }), { n: 1 }],
    ] as const) {
      const pre = precheckAction(def, { viewer: v, params, tool });
      const run = await runAction(def, { viewer: v, params, tool, execute });
      expect(run).toEqual(pre);
    }
    expect(ran).toBe(0);
    expect(await runAction(def, { viewer: viewer(), params: { n: 1 }, tool, execute })).toEqual({ ok: true, body: { ok: true } });
    expect(ran).toBe(1);
  });
});

describe("referencesIdentityAttributes", () => {
  const step = (args: Record<string, unknown>): ActionDef => ({ steps: [{ tool: "t", args }] });
  it("is true for groups or attrs anywhere", () => {
    expect(referencesIdentityAttributes(def)).toBe(true); // in `when`
    expect(referencesIdentityAttributes(step({ a: { $viewer: "attrs.region" } }))).toBe(true);
    expect(referencesIdentityAttributes(step({ a: [{ b: { $viewer: "groups", escape: "slack" } }] }))).toBe(true);
    expect(
      referencesIdentityAttributes(step({ q: { $template: "x = {{w}}", slots: { w: { from: { $viewer: "attrs.id" }, quote: "double" } } } }))
    ).toBe(true);
    expect(
      referencesIdentityAttributes({
        steps: [{ tool: "t", args: {} }],
        result: { rows: "r", fields: { a: "a" }, select: ["a"], where: { left: { $field: "a" }, op: "in", right: { $viewer: "groups" } } },
      })
    ).toBe(true);
  });
  it("is false for id, email, domain and params", () => {
    expect(referencesIdentityAttributes(step({ a: { $viewer: "email" }, b: { $viewer: "id" }, c: { $viewer: "domain" }, d: { $param: "p" } }))).toBe(false);
  });
});
