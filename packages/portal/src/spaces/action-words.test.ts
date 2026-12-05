import { describe, it, expect } from "vitest";
import {
  describeParams,
  describeReturns,
  describeScope,
  describeWhen,
  findTemplates,
  splitTemplate,
  viewerKey,
} from "./action-words";

describe("describeWhen", () => {
  it("says any viewer when there is no condition", () => {
    expect(describeWhen(undefined)).toBe("Any viewer");
  });

  it("renders a group check in words", () => {
    expect(describeWhen({ left: { $viewer: "groups" }, op: "contains", right: "idp:sales" })).toBe("Viewers in group idp:sales");
  });

  it("renders an intersects check against a group list", () => {
    expect(describeWhen({ left: { $viewer: "groups" }, op: "intersects", right: ["idp:a", "wb:b"] })).toBe(
      "Viewers in any of the groups idp:a, wb:b"
    );
  });

  it("renders nested conditions with parentheses", () => {
    const text = describeWhen({
      all: [
        { left: { $viewer: "attrs.region" }, op: "eq", right: "eu" },
        { any: [{ left: { $viewer: "domain" }, op: "eq", right: "example.com" }, { not: { left: { $viewer: "email" }, op: "exists" } }] },
      ],
    });
    expect(text).toBe(
      `Viewers where the viewer's region is "eu" and (the viewer's domain is "example.com" or not the viewer's email is present)`
    );
  });
});

describe("describeScope", () => {
  it("derives the column and viewer key from the where leaf", () => {
    const s = describeScope({
      scope: "result",
      result: { where: { all: [{ left: { $field: "owner_email" }, op: "eq", right: { $viewer: "email" } }] } },
    });
    expect(s).toEqual({ kind: "result", line: "Each viewer gets only rows where owner_email matches their email" });
  });

  it("finds the leaf when the viewer is on the left", () => {
    const s = describeScope({
      scope: "result",
      result: { where: { left: { $viewer: "attrs.region" }, op: "eq", right: { $field: "region" } } },
    });
    expect(s?.line).toBe("Each viewer gets only rows where region matches their region");
  });

  it("names the viewer slot of a query scope and returns the template", () => {
    const s = describeScope({
      scope: "query",
      steps: [{ tool: "jira_search_issues", args: { jql: { $template: "assignee = {{who}}", slots: { who: { from: { $viewer: "attrs.jira_account_id" }, quote: "double" } } } } }],
    });
    expect(s?.kind).toBe("query");
    expect(s?.line).toBe("Restricted by the query: the viewer's jira_account_id fills who");
    expect(s && s.kind === "query" && s.templates[0].text).toBe("assignee = {{who}}");
  });

  it("flags all_viewers and says nothing for an action without scope", () => {
    expect(describeScope({ scope: "all_viewers" })?.line).toBe("Every viewer who can call it gets the same data");
    expect(describeScope({})).toBeNull();
  });
});

describe("helpers", () => {
  it("strips the attrs prefix", () => {
    expect(viewerKey("attrs.region")).toBe("region");
    expect(viewerKey("email")).toBe("email");
  });

  it("splits template text into markers and plain text", () => {
    expect(splitTemplate("a = {{x}} AND b")).toEqual([
      { text: "a = ", marker: false },
      { text: "{{x}}", marker: true },
      { text: " AND b", marker: false },
    ]);
  });

  it("finds templates at any depth", () => {
    const found = findTemplates({ a: [{ $template: "{{p}}", slots: { p: { from: { $param: "q" }, quote: "none" } } }] });
    expect(found[0].path).toBe("a[0]");
    expect(found[0].slots).toEqual([{ slot: "p", from: "q", kind: "param" }]);
  });

  it("describes params with bounds", () => {
    expect(
      describeParams({
        status: { type: "enum", values: ["open", "closed"], optional: true },
        total: { type: "number", min: 0, max: 10 },
        note: { type: "string", maxLength: 50 },
      })
    ).toEqual([
      { name: "status", type: "enum", bounds: "one of open, closed", optional: true },
      { name: "total", type: "number", bounds: "0 to 10", optional: false },
      { name: "note", type: "string", bounds: "up to 50 characters", optional: false },
    ]);
  });

  it("lists select columns or pick keys, else nothing", () => {
    expect(describeReturns({ select: ["a", "b"] })).toEqual(["a", "b"]);
    expect(describeReturns({ pick: { ts: "ts" } })).toEqual(["ts"]);
    expect(describeReturns(undefined)).toEqual([]);
  });
});
