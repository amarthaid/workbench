import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { config } from "../../src/config";
import {
  accountApprovedMessage,
  accountRequestedMessage,
  escapeSlack,
  spaceDecidedMessage,
  spaceRequestedMessage,
} from "../../src/notifications/messages";

const savedPortal = config.PORTAL_URL;
beforeEach(() => {
  (config as { PORTAL_URL: string }).PORTAL_URL = "https://portal.example.com/";
});
afterEach(() => {
  (config as { PORTAL_URL: string }).PORTAL_URL = savedPortal;
});

describe("escapeSlack", () => {
  it("escapes & < > so a value cannot open a link or a mention", () => {
    expect(escapeSlack("a & b <c> d")).toBe("a &amp; b &lt;c&gt; d");
    expect(escapeSlack("<!channel> hi")).toBe("&lt;!channel&gt; hi");
    expect(escapeSlack("<https://evil.example.com|click>")).toBe("&lt;https://evil.example.com|click&gt;");
    expect(escapeSlack("<@U123>")).not.toContain("<");
  });

  it("strips control and bidi characters", () => {
    expect(escapeSlack("a\nb\tc\u0000d\u007f\u0085")).toBe("abcd");
    expect(escapeSlack("ev\u202Elig\u202C.example.com")).toBe("evlig.example.com");
    expect(escapeSlack("x\u2066y\u2069z\u200E\u200F\u061C")).toBe("xyz");
  });

  it("strips zero-width characters and the line and paragraph separators", () => {
    expect(escapeSlack("a\u200Bb\u200Cc\u200Dd\u2060e\uFEFFf")).toBe("abcdef");
    expect(escapeSlack("line\u2028one\u2029two")).toBe("lineonetwo");
  });
});

describe("messages", () => {
  it("account requested names the email and links to Admin, Approvals from PORTAL_URL", () => {
    const m = accountRequestedMessage("dev@example.com");
    expect(m.text).toContain("dev@example.com");
    expect(m.parts).toContainEqual({ kind: "value", value: "dev@example.com" });
    expect(m.link?.url).toBe("https://portal.example.com/admin/approvals");
  });

  it("space requested names the requester and the Space and links to Spaces", () => {
    const m = spaceRequestedMessage("dev@example.com", "acme");
    expect(m.text).toBe("dev@example.com asks for access to Space acme");
    expect(m.link?.url).toBe("https://portal.example.com/spaces");
  });

  it("account approved links to the portal root", () => {
    expect(accountApprovedMessage().link?.url).toBe("https://portal.example.com/");
  });

  it("space decided: approved links to the Space, URL-encoded; rejected links to Spaces", () => {
    (config as { PORTAL_URL: string }).PORTAL_URL = "https://portal.example.com";
    const ok = spaceDecidedMessage("a b/c?d", "approved");
    expect(ok.link?.url).toBe("https://portal.example.com/s/a%20b%2Fc%3Fd");
    expect(ok.text).toContain("granted");
    const no = spaceDecidedMessage("acme", "rejected");
    expect(no.link?.url).toBe("https://portal.example.com/spaces");
    expect(no.text).toContain("declined");
  });

  it("values are carried apart from the copy, with control characters already stripped", () => {
    const m = spaceRequestedMessage("dev@example.com\u202E", "acme\n");
    expect(m.parts.filter((p) => p.kind === "value").map((p) => p.value)).toEqual(["dev@example.com", "acme"]);
  });
});
