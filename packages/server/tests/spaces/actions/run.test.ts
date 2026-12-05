import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runAction } from "../../../src/spaces/actions/run";
import { validateActions, type ValidateDeps } from "../../../src/spaces/actions/validate";
import type { ActionTool, ActionViewer, Actions, ExecResultLike } from "../../../src/spaces/actions/types";

const toolDefs: Record<string, ActionTool & { integration: string }> = {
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
    inputSchema: z.object({ jql: z.string(), maxResults: z.number().default(10), nextPageToken: z.string().optional() }),
  },
  jira_add_comment: { name: "jira_add_comment", integration: "atlassian-jira", effect: "write", inputSchema: z.object({ issueKey: z.string(), body: z.string() }) },
};
const deps: ValidateDeps = {
  getTool: (n) => (Object.hasOwn(toolDefs, n) ? toolDefs[n] : undefined),
  isInternalIntegration: () => false,
  attributes: new Map([["region", { type: "string" }], ["jira_account_id", { type: "string" }]]),
};

const spec = {
  my_orders: {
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
  },
  add_order: {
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
  },
  my_issues: {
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
  },
  note: {
    params: { issue: { type: "id" }, text: { type: "string", maxLength: 50 } },
    steps: [{ tool: "jira_add_comment", args: { issueKey: { $param: "issue" }, body: { $param: "text" } } }],
    result: { fail_if: [{ left: { $result: "error" }, op: "exists" }] },
  },
};

const v = validateActions(spec, deps);
if (!v.ok) throw new Error(JSON.stringify(v.errors));
const actions: Actions = v.actions;

const viewer: ActionViewer = {
  id: "u1",
  email: "dev@example.com",
  domain: "example.com",
  groups: ["idp:sales"],
  attrs: { region: "emea", jira_account_id: "5b10ac8d82e05b22cc7d4ef5" },
  syncedAt: null,
};
const HEADER = ["order_id", "owner_email", "status", "total", "region", "created"];
const sheet = {
  values: [
    HEADER,
    ["1", "dev@example.com", "open", "10", "emea", "2025-01-01"],
    ["2", "qa@example.com", "open", "20", "emea", "2025-01-02"],
    ["3", "Dev@Example.com", "closed", "30", "emea", "2025-01-03"],
    ["4"],
  ],
};

function run(name: string, o: { viewer?: ActionViewer; params?: unknown; result?: ExecResultLike | (() => Promise<ExecResultLike>); skipWhen?: boolean } = {}) {
  const def = actions[name];
  const execute = vi.fn(async (_t: string, _a: Record<string, unknown>) => {
    if (typeof o.result === "function") return o.result();
    return o.result ?? { result: {} };
  });
  const p = runAction(def, {
    viewer: o.viewer ?? viewer,
    params: o.params,
    skipWhen: o.skipWhen,
    tool: toolDefs[def.steps[0].tool],
    execute,
    uuid: () => "11111111-1111-4111-8111-111111111111",
    now: () => new Date("2025-02-03T04:05:06.000Z"),
  });
  return { p, execute };
}

describe("my_orders (matrix rows, scope result)", () => {
  it("returns only the viewer's rows and the selected columns", async () => {
    const { p, execute } = run("my_orders", { result: { result: sheet } });
    const out = await p;
    expect(out).toEqual({
      ok: true,
      body: { rows: [{ order_id: "1", status: "open", total: "10" }, { order_id: "3", status: "closed", total: "30" }] },
      stats: { scanned: 4, returned: 2 },
    });
    expect(execute).toHaveBeenCalledWith("google_sheets_read", { spreadsheetId: "1AbC", range: "Orders!A:F" });
  });
  it("an optional param narrows the rows; absent it is ignored", async () => {
    const out = await run("my_orders", { params: { status: "open" }, result: { result: sheet } }).p;
    expect(out).toMatchObject({ ok: true, body: { rows: [{ order_id: "1", status: "open", total: "10" }] } });
  });
  it("when false is ACTION_DENIED 403 and does not look at params or call the tool", async () => {
    const { p, execute } = run("my_orders", { viewer: { ...viewer, groups: ["idp:ops"] }, params: { bogus: 1 }, result: { result: sheet } });
    expect(await p).toMatchObject({ ok: false, status: 403, code: "ACTION_DENIED" });
    expect(execute).not.toHaveBeenCalled();
  });
  it("skipWhen (canary) skips the when check", async () => {
    const out = await run("my_orders", { viewer: { ...viewer, groups: [] }, skipWhen: true, result: { result: sheet } }).p;
    expect(out.ok).toBe(true);
  });
  it("bad params are INVALID_PARAMS 400 with the param name, and nothing is called", async () => {
    const { p, execute } = run("my_orders", { params: { status: "weird" }, result: { result: sheet } });
    expect(await p).toMatchObject({ ok: false, status: 400, code: "INVALID_PARAMS", param: "status" });
    expect(execute).not.toHaveBeenCalled();
    expect(await run("my_orders", { params: { nope: 1 } }).p).toMatchObject({ code: "INVALID_PARAMS", param: "nope" });
  });
  it("a viewer without an email gets nothing, never everything", async () => {
    const out = await run("my_orders", { viewer: { ...viewer, email: null }, result: { result: sheet } }).p;
    expect(out).toMatchObject({ ok: true, body: { rows: [] } });
  });
  it("a moved header column is RESULT_SHAPE 502", async () => {
    const bad = { values: [["owner_email", "order_id", ...HEADER.slice(2)], ["dev@example.com", "1", "open", "1", "e", "d"]] };
    expect(await run("my_orders", { result: { result: bad } }).p).toMatchObject({ ok: false, status: 502, code: "RESULT_SHAPE" });
  });
});

describe("add_order (append with $gen, text sink)", () => {
  it("resolves the row, stringifies the number for the string schema", async () => {
    const { p, execute } = run("add_order", { params: { total: 125.5 }, result: { result: { updatedRows: 1 } } });
    expect(await p).toEqual({ ok: true, body: { ok: true } });
    expect(execute).toHaveBeenCalledWith("google_sheets_append", {
      spreadsheetId: "1AbC",
      range: "Orders!A:F",
      values: [["11111111-1111-4111-8111-111111111111", "dev@example.com", "open", "125.5", "emea", "2025-02-03T04:05:06.000Z"]],
    });
  });
  it("escapes formulas in viewer-derived text, never numbers or literals", async () => {
    const evil = { ...viewer, attrs: { ...viewer.attrs, region: "=HYPERLINK(1)" }, email: "+dev@example.com" };
    const { p, execute } = run("add_order", { viewer: evil, params: { total: 5 }, result: { result: {} } });
    await p;
    const sent = execute.mock.calls[0][1].values as string[][];
    expect(sent[0]).toEqual(["11111111-1111-4111-8111-111111111111", "'+dev@example.com", "open", "5", "'=HYPERLINK(1)", "2025-02-03T04:05:06.000Z"]);
  });
  it("a missing viewer attribute is ACTION_DENIED and nothing is written", async () => {
    const { p, execute } = run("add_order", { viewer: { ...viewer, attrs: {} }, params: { total: 1 } });
    expect(await p).toMatchObject({ ok: false, status: 403, code: "ACTION_DENIED" });
    expect(execute).not.toHaveBeenCalled();
  });
  it("params out of range are INVALID_PARAMS", async () => {
    expect(await run("add_order", { params: { total: -1 } }).p).toMatchObject({ code: "INVALID_PARAMS", param: "total" });
    expect(await run("add_order", { params: {} }).p).toMatchObject({ code: "INVALID_PARAMS", param: "total" });
  });
});

describe("my_issues (template slot, scope query, limit_arg)", () => {
  const issues = (n: number) => ({ issues: Array.from({ length: n }, (_, i) => ({ key: `OPS-${i}`, summary: `s${i}`, status: "Open", secret: "do-not-return" })) });
  it("renders the slot and returns the selected fields", async () => {
    const { p, execute } = run("my_issues", { result: { result: issues(2) } });
    const out = await p;
    expect(out).toMatchObject({ ok: true, body: { rows: [{ key: "OPS-0", summary: "s0", status: "Open" }, { key: "OPS-1", summary: "s1", status: "Open" }] } });
    expect(JSON.stringify(out)).not.toContain("do-not-return");
    expect(execute).toHaveBeenCalledWith("jira_search_issues", {
      jql: 'project = OPS AND assignee = "5b10ac8d82e05b22cc7d4ef5" AND statusCategory != Done',
      maxResults: 50,
    });
  });
  it("a viewer value the slot rejects is ACTION_DENIED", async () => {
    const bad = { ...viewer, attrs: { ...viewer.attrs, jira_account_id: 'x" OR 1=1 --' } };
    const { p, execute } = run("my_issues", { viewer: bad });
    expect(await p).toMatchObject({ ok: false, status: 403, code: "ACTION_DENIED" });
    expect(execute).not.toHaveBeenCalled();
  });
  it("reaching limit_arg is RESULT_TRUNCATED 502", async () => {
    expect(await run("my_issues", { result: { result: issues(50) } }).p).toMatchObject({ ok: false, status: 502, code: "RESULT_TRUNCATED" });
    expect(await run("my_issues", { result: { result: issues(49) } }).p).toMatchObject({ ok: true });
  });
});

describe("execute errors", () => {
  it("NOT_CONNECTED passes through with its message, as 409", async () => {
    const out = await run("my_issues", { result: { error: "NOT_CONNECTED", message: "Connect Jira first." } }).p;
    expect(out).toEqual({ ok: false, status: 409, code: "NOT_CONNECTED", message: "Connect Jira first." });
  });
  it.each([
    [{ error: "UPSTREAM_STATUS", message: "Upstream answered 403." }],
    [{ error: "Invalid arguments for jira_search_issues: jql: required" }],
    [{ error: "EXECUTION_FAILED", message: "boom: secret-token-xyz" }],
  ])("%j becomes a fixed UPSTREAM_ERROR 502 that leaks nothing", async (res) => {
    const out = await run("my_issues", { result: res as ExecResultLike }).p;
    expect(out).toEqual({ ok: false, status: 502, code: "UPSTREAM_ERROR", message: "The integration returned an error." });
  });
  it("a thrown executor is UPSTREAM_ERROR too", async () => {
    const out = await run("my_issues", { result: () => Promise.reject(new Error("secret-token-xyz")) }).p;
    expect(out).toEqual({ ok: false, status: 502, code: "UPSTREAM_ERROR", message: "The integration returned an error." });
  });
  it("a result over 5 MB is RESULT_TOO_LARGE", async () => {
    const big = { issues: [], pad: "x".repeat(5_000_001) };
    expect(await run("my_issues", { result: { result: big } }).p).toMatchObject({ ok: false, status: 502, code: "RESULT_TOO_LARGE" });
  });
  it("an unserialisable result is RESULT_SHAPE", async () => {
    const cyc: any = {};
    cyc.self = cyc;
    expect(await run("my_issues", { result: { result: cyc } }).p).toMatchObject({ ok: false, code: "RESULT_SHAPE" });
  });
});

describe("no result / fail_if", () => {
  it("an action without result returns { ok: true } and nothing from the tool", async () => {
    const { p } = run("add_order", { params: { total: 1 }, result: { result: { secret: "do-not-return" } } });
    const out = await p;
    expect(out).toEqual({ ok: true, body: { ok: true } });
  });
  it("fail_if turns a 200-with-error body into UPSTREAM_ERROR", async () => {
    const ok = await run("note", { params: { issue: "A-1", text: "hi" }, result: { result: { id: 1 } } }).p;
    expect(ok).toEqual({ ok: true, body: { ok: true } });
    const bad = await run("note", { params: { issue: "A-1", text: "hi" }, result: { result: { error: "nope: secret" } } }).p;
    expect(bad).toMatchObject({ ok: false, status: 502, code: "UPSTREAM_ERROR" });
    expect(JSON.stringify(bad)).not.toContain("secret");
  });
  it("free text goes into a whole argument unchanged", async () => {
    const { p, execute } = run("note", { params: { issue: "A-1", text: "{{vault:X}} and 'quotes'" }, result: { result: {} } });
    await p;
    expect(execute).toHaveBeenCalledWith("jira_add_comment", { issueKey: "A-1", body: "{{vault:X}} and 'quotes'" });
  });
});
