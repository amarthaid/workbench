import { describe, it, expect } from "vitest";
import {
  MAX_LINK_URL,
  MAX_ROUTE,
  MAX_TITLE,
  classifyLink,
  cleanTitle,
  matchesOrigins,
  normalizeRoute,
  routeFromHash,
  routeToHash,
  truncateMiddle,
} from "./links";

const PORTAL = "https://wb.example.com";

describe("normalizeRoute", () => {
  it.each([
    ["/", "/"],
    ["", "/"],
    ["/report/42?tab=chart", "/report/42?tab=chart"],
    ["report/42", "/report/42"],
    ["?tab=chart", "/?tab=chart"],
    ["/a b/c%20d", "/a b/c%20d"],
    ["/café", "/café"],
    ["/x#y", "/x#y"],
    ["//double", "//double"],
    ["/" + "a".repeat(MAX_ROUTE - 1), "/" + "a".repeat(MAX_ROUTE - 1)],
  ])("accepts %j as %j", (input, expected) => {
    expect(normalizeRoute(input)).toBe(expected);
  });

  it.each([
    ["not a string", 42],
    ["null", null],
    ["an object", { route: "/" }],
    ["too long", "/" + "a".repeat(MAX_ROUTE)],
    ["too long once a slash is added", "a".repeat(MAX_ROUTE)],
    ["NUL", "/a\u0000b"],
    ["newline", "/a\nb"],
    ["tab", "/a\tb"],
    ["unit separator", "/a\u001fb"],
    ["DEL", "/a\u007fb"],
  ])("refuses %s", (_label, input) => {
    expect(normalizeRoute(input)).toBeNull();
  });
});

describe("routeToHash and routeFromHash", () => {
  it.each([
    "/",
    "/report/42?tab=chart",
    "/a b",
    "/100%",
    "/%20literal",
    "/q?x=\"y\"&z=<w>",
    "/tick`",
    "/café/漢字",
    "/x#y",
    "//double",
  ])("round-trips %j exactly", (route) => {
    const hash = routeToHash(route);
    expect(hash.startsWith("#")).toBe(true);
    expect(routeFromHash(hash)).toBe(route);
  });

  it("round-trips through a real URL fragment", () => {
    const route = "/a b/100%/café?q=\"x\"";
    const u = new URL(`${PORTAL}/s/demo${routeToHash(route)}`);
    expect(routeFromHash(u.hash)).toBe(route);
  });

  it("encodes only what a fragment needs", () => {
    expect(routeToHash("/report/42?tab=chart&x=1")).toBe("#/report/42?tab=chart&x=1");
    expect(routeToHash("/a b")).toBe("#/a%20b");
    expect(routeToHash("/100%")).toBe("#/100%25");
  });

  it.each([
    ["", "/"],
    ["#", "/"],
    ["#/", "/"],
    ["#report", "/report"],
    ["#/a%2Fb", "/a/b"],
    ["#/bad%E0%A4%A", "/bad%E0%A4%A"],
    ["#/ctl%00x", "/"],
    ["#/" + "a".repeat(MAX_ROUTE + 5), "/"],
  ])("reads %j as %j", (hash, expected) => {
    expect(routeFromHash(hash)).toBe(expected);
  });
});

describe("cleanTitle", () => {
  it.each([
    ["Report 42", "Report 42"],
    ["  spaced  ", "spaced"],
    ["a\u0000b\nc\u007fd", "abcd"],
    ["", ""],
    ["x".repeat(MAX_TITLE), "x".repeat(MAX_TITLE)],
  ])("cleans %j to %j", (input, expected) => {
    expect(cleanTitle(input)).toBe(expected);
  });

  it.each([[7], [null], [{}], ["x".repeat(MAX_TITLE + 1)]])("refuses %j", (input) => {
    expect(cleanTitle(input)).toBeNull();
  });
});

describe("classifyLink", () => {
  it.each([
    ["/s/other", "/s/other"],
    ["/s/other#/report/1", "/s/other#/report/1"],
    ["/apps/github?tab=tools", "/apps/github?tab=tools"],
    ["/", "/"],
    [`${PORTAL}/files`, "/files"],
    [`${PORTAL}/s/other?x=1#/a`, "/s/other?x=1#/a"],
    ["/s/../apps", "/apps"],
  ])("treats %s as a workbench link to %s", (url, path) => {
    expect(classifyLink(url, PORTAL)).toEqual({ kind: "workbench", path });
  });

  it.each([
    ["https://docs.example.com/guide?a=1#b", "https://docs.example.com/guide?a=1#b", "docs.example.com"],
    ["https://DOCS.example.com", "https://docs.example.com/", "docs.example.com"],
    ["https://docs.example.com:443/x", "https://docs.example.com/x", "docs.example.com"],
    ["https://wb.example.com.evil.example/x", "https://wb.example.com.evil.example/x", "wb.example.com.evil.example"],
  ])("treats %s as an outside link", (url, href, host) => {
    expect(classifyLink(url, PORTAL)).toEqual({ kind: "outside", url: href, host });
  });

  it.each([
    ["protocol-relative", "//evil.example/x"],
    ["backslash after slash", "/\\evil.example"],
    ["backslashes", "\\\\evil.example"],
    ["javascript", "javascript:alert(1)"],
    ["javascript upper", "JavaScript:alert(1)"],
    ["data", "data:text/html,hi"],
    ["http", "http://docs.example.com"],
    ["userinfo", "https://user:pw@docs.example.com"],
    ["username only", "https://user@docs.example.com"],
    ["userinfo on the portal", "https://user@wb.example.com/files"],
    ["port", "https://docs.example.com:8443/"],
    ["relative without slash", "files"],
    ["empty", ""],
    ["control char", "/files\u0000"],
    ["newline", "https://docs.example.com/\n"],
    ["tab in scheme", "java\tscript:alert(1)"],
    ["too long", "/" + "a".repeat(MAX_LINK_URL)],
    ["not a url", "https://"],
  ])("refuses %s", (_label, url) => {
    expect(classifyLink(url, PORTAL)).toBeNull();
  });

  it("treats a same-origin http portal (local dev) as workbench", () => {
    expect(classifyLink("http://localhost:5173/files", "http://localhost:5173")).toEqual({ kind: "workbench", path: "/files" });
  });

  it("refuses a non-string", () => {
    expect(classifyLink(42 as unknown as string, PORTAL)).toBeNull();
  });
});

describe("matchesOrigins", () => {
  const list = ["https://docs.example.com", "https://cdn.example.com/guides/"];
  it.each([
    ["https://docs.example.com/anything", true],
    ["https://DOCS.example.com/", true],
    ["https://sub.docs.example.com/", false],
    ["https://cdn.example.com/guides/a", true],
    ["https://cdn.example.com/other", false],
    ["https://evil.example/https://docs.example.com", false],
    ["http://docs.example.com/", false],
    ["https://docs.example.com:8443/", false],
  ])("%s -> %s", (url, expected) => {
    expect(matchesOrigins(url, list)).toBe(expected);
  });

  it("matches nothing against an empty list", () => {
    expect(matchesOrigins("https://docs.example.com/", [])).toBe(false);
  });
});

describe("truncateMiddle", () => {
  it("keeps a short value", () => {
    expect(truncateMiddle("https://a.example/x", 40)).toBe("https://a.example/x");
  });
  it("cuts the middle of a long value", () => {
    const out = truncateMiddle("https://docs.example.com/" + "a".repeat(100) + "/end", 60);
    expect(out.length).toBe(60);
    expect(out.startsWith("https://docs.example.com/")).toBe(true);
    expect(out.endsWith("/end")).toBe(true);
    expect(out).toContain("...");
  });
});
