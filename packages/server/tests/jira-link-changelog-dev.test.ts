import { describe, it, expect, vi } from "vitest";
import {
  getChangelog,
  linkIssues,
  listLinkTypes,
  getAttachmentContent,
  getDevStatus,
} from "../../plugins/atlassian-jira/tools/index";

// Synthetic data only.
const BASE = "https://api.atlassian.com/ex/jira/cloud-id";

function routedCtx(routes: Array<[RegExp, (url: string, init?: any) => any]>) {
  const calls: { url: string; method: string; body?: any }[] = [];
  const http = vi.fn(async (url: string, init?: any) => {
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : undefined });
    for (const [re, fn] of routes) if (re.test(url)) return fn(url, init);
    throw new Error(`unrouted: ${url}`);
  });
  return { ctx: { http } as any, calls };
}
const json = (value: unknown, status = 200) => ({ status, ok: status < 400, json: async () => value });
const param = (url: string, name: string) => new URL(url).searchParams.get(name);

describe("jira_get_changelog", () => {
  const upstream = {
    startAt: 0,
    maxResults: 25,
    total: 2,
    isLast: true,
    values: [
      {
        id: "100",
        created: "2026-11-01T10:00:00.000+0000",
        author: { accountId: "abc", displayName: "Test User", avatarUrls: { "48x48": "x" } },
        items: [
          { field: "status", fieldtype: "jira", fieldId: "status", from: "1", fromString: "To Do", to: "3", toString: "In Progress" },
          { field: "assignee", fromString: null, toString: "Dev User" },
        ],
      },
    ],
  };

  it("encodes the key, passes paging and shapes entries", async () => {
    const { ctx, calls } = routedCtx([[/changelog/, () => json(upstream)]]);
    const out: any = await getChangelog.handler(ctx, { issueKey: "PROJ-1", maxResults: 25, startAt: 10 });
    expect(calls[0].url.startsWith(`${BASE}/rest/api/3/issue/PROJ-1/changelog?`)).toBe(true);
    expect(param(calls[0].url, "maxResults")).toBe("25");
    expect(param(calls[0].url, "startAt")).toBe("10");
    expect(out).toEqual({
      entries: [
        {
          author: "Test User",
          created: "2026-11-01T10:00:00.000+0000",
          items: [
            { field: "status", from: "To Do", to: "In Progress" },
            { field: "assignee", from: null, to: "Dev User" },
          ],
        },
      ],
      startAt: 0,
      total: 2,
      isLast: true,
    });
  });

  it("encodes odd keys and tolerates an empty changelog", async () => {
    const { ctx, calls } = routedCtx([[/changelog/, () => json({ values: [], total: 0, isLast: true })]]);
    const out: any = await getChangelog.handler(ctx, { issueKey: "A/B", maxResults: 25, startAt: 0 });
    expect(calls[0].url).toContain("/issue/A%2FB/changelog");
    expect(out.entries).toEqual([]);
  });

  it("is a read tool", () => {
    expect(getChangelog.effect).toBe("read");
  });
});

describe("jira_list_link_types", () => {
  it("returns name, inward and outward text", async () => {
    const { ctx, calls } = routedCtx([
      [/issueLinkType/, () => json({ issueLinkTypes: [{ id: "1", name: "Blocks", inward: "is blocked by", outward: "blocks", self: "x" }] })],
    ]);
    const out = await listLinkTypes.handler(ctx, {});
    expect(calls[0].url).toBe(`${BASE}/rest/api/3/issueLinkType`);
    expect(out).toEqual([{ name: "Blocks", inward: "is blocked by", outward: "blocks" }]);
    expect(listLinkTypes.effect).toBe("read");
  });
});

describe("jira_link_issues", () => {
  it("posts the link with type name and issue keys", async () => {
    const { ctx, calls } = routedCtx([[/issueLink$/, () => ({ status: 201, ok: true, json: async () => { throw new Error("empty"); } })]]);
    const out = await linkIssues.handler(ctx, { linkType: "Blocks", inwardIssue: "PROJ-2", outwardIssue: "PROJ-1" });
    expect(calls[0].url).toBe(`${BASE}/rest/api/3/issueLink`);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].body).toEqual({
      type: { name: "Blocks" },
      inwardIssue: { key: "PROJ-2" },
      outwardIssue: { key: "PROJ-1" },
    });
    expect(out).toEqual({ success: true });
  });

  it("wraps an optional comment in ADF", async () => {
    const { ctx, calls } = routedCtx([[/issueLink$/, () => ({ status: 201, ok: true, json: async () => ({}) })]]);
    await linkIssues.handler(ctx, { linkType: "Relates", inwardIssue: "PROJ-2", outwardIssue: "PROJ-1", comment: "see also" });
    expect(calls[0].body.comment.body.content[0].content[0].text).toBe("see also");
  });

  it("throws with Jira's message on a rejected link", async () => {
    const { ctx } = routedCtx([[/issueLink$/, () => json({ errorMessages: ["No issue link type with name 'Nope' found."] }, 404)]]);
    await expect(
      linkIssues.handler(ctx, { linkType: "Nope", inwardIssue: "PROJ-2", outwardIssue: "PROJ-1" })
    ).rejects.toThrow("No issue link type");
  });

  it("is a write tool", () => {
    expect(linkIssues.effect).toBe("write");
  });
});

describe("jira_get_attachment_content", () => {
  const bytes = Buffer.from("hello attachment");
  const fileRes = (over: any = {}) => ({
    status: 200,
    ok: true,
    headers: new Headers({ "content-type": "text/plain", ...(over.headers ?? {}) }),
    arrayBuffer: async () => over.buf ?? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });

  it("returns base64 with mimetype and size", async () => {
    const { ctx, calls } = routedCtx([[/attachment\/content/, () => fileRes()]]);
    const out: any = await getAttachmentContent.handler(ctx, { attachmentId: "10/00" });
    expect(calls[0].url).toBe(`${BASE}/rest/api/3/attachment/content/10%2F00`);
    expect(out).toEqual({
      id: "10/00",
      mimetype: "text/plain",
      size: bytes.byteLength,
      base64: bytes.toString("base64"),
    });
  });

  it("refuses files over 5 MB from the content-length header without reading the body", async () => {
    const arrayBuffer = vi.fn();
    const { ctx } = routedCtx([
      [/attachment\/content/, () => ({ ...fileRes({ headers: { "content-length": String(6 * 1024 * 1024) } }), arrayBuffer })],
    ]);
    await expect(getAttachmentContent.handler(ctx, { attachmentId: "1" })).rejects.toThrow(/5 MB/);
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it("refuses files over 5 MB when only the body reveals the size", async () => {
    const { ctx } = routedCtx([[/attachment\/content/, () => fileRes({ buf: new ArrayBuffer(5 * 1024 * 1024 + 1) })]]);
    await expect(getAttachmentContent.handler(ctx, { attachmentId: "1" })).rejects.toThrow(/5 MB/);
  });

  it("throws on a failed download", async () => {
    const { ctx } = routedCtx([[/attachment\/content/, () => ({ status: 404, ok: false, headers: new Headers() })]]);
    await expect(getAttachmentContent.handler(ctx, { attachmentId: "1" })).rejects.toThrow(/404/);
  });

  it("is a read tool", () => {
    expect(getAttachmentContent.effect).toBe("read");
  });
});

describe("jira_get_dev_status", () => {
  const issueRoute: [RegExp, () => any] = [/\/issue\/PROJ-1\?/, () => json({ id: "10042", key: "PROJ-1" })];

  it("resolves the key to an id and slims pull requests", async () => {
    const { ctx, calls } = routedCtx([
      issueRoute,
      [
        /dev-status/,
        () =>
          json({
            errors: [],
            detail: [
              {
                pullRequests: [
                  {
                    id: "#7",
                    name: "Fix loader",
                    status: "MERGED",
                    url: "https://example.com/pr/7",
                    author: { name: "Test User", avatar: "x" },
                    source: { branch: "feat/x", url: "u" },
                    destination: { branch: "main" },
                    lastUpdate: "2026-11-02T10:00:00.000+0000",
                    commentCount: 2,
                  },
                ],
              },
            ],
          }),
      ],
    ]);
    const out: any = await getDevStatus.handler(ctx, { issueKey: "PROJ-1", applicationType: "github", dataType: "pullrequest" });
    expect(calls[0].url).toContain(`${BASE}/rest/api/3/issue/PROJ-1?`);
    expect(param(calls[0].url, "fields")).toBe("summary");
    expect(calls[1].url.startsWith(`${BASE}/rest/dev-status/latest/issue/detail?`)).toBe(true);
    expect(param(calls[1].url, "issueId")).toBe("10042");
    expect(param(calls[1].url, "applicationType")).toBe("github");
    expect(param(calls[1].url, "dataType")).toBe("pullrequest");
    expect(out).toEqual({
      issueKey: "PROJ-1",
      issueId: "10042",
      pullRequests: [
        {
          id: "#7",
          title: "Fix loader",
          status: "MERGED",
          url: "https://example.com/pr/7",
          author: "Test User",
          sourceBranch: "feat/x",
          destinationBranch: "main",
          lastUpdate: "2026-11-02T10:00:00.000+0000",
        },
      ],
    });
  });

  it("slims branches and repositories with commits", async () => {
    const branch = routedCtx([
      issueRoute,
      [/dev-status/, () => json({ detail: [{ branches: [{ name: "feat/x", url: "https://example.com/b", repository: { name: "demo-repo", url: "r" }, createPullRequestUrl: "z" }] }] })],
    ]);
    const b: any = await getDevStatus.handler(branch.ctx, { issueKey: "PROJ-1", applicationType: "bitbucket", dataType: "branch" });
    expect(b.branches).toEqual([{ name: "feat/x", url: "https://example.com/b", repository: "demo-repo" }]);

    const repo = routedCtx([
      issueRoute,
      [
        /dev-status/,
        () =>
          json({
            detail: [
              {
                repositories: [
                  {
                    name: "demo-repo",
                    url: "https://example.com/r",
                    avatar: "x",
                    commits: [{ id: "abcdef123456", displayId: "abcdef1", message: "fix", author: { name: "Test User" }, authorTimestamp: "2026-11-02T10:00:00.000+0000", url: "c" }],
                  },
                ],
              },
            ],
          }),
      ],
    ]);
    const r: any = await getDevStatus.handler(repo.ctx, { issueKey: "PROJ-1", applicationType: "stash", dataType: "repository" });
    expect(r.repositories).toEqual([
      {
        name: "demo-repo",
        url: "https://example.com/r",
        commits: [{ id: "abcdef1", message: "fix", author: "Test User", timestamp: "2026-11-02T10:00:00.000+0000", url: "c" }],
      },
    ]);
  });

  it("returns empty lists when nothing is linked", async () => {
    const { ctx } = routedCtx([issueRoute, [/dev-status/, () => json({ detail: [{}] })]]);
    const out: any = await getDevStatus.handler(ctx, { issueKey: "PROJ-1", applicationType: "github", dataType: "pullrequest" });
    expect(out.pullRequests).toEqual([]);
  });

  it("throws when dev-status reports errors or the issue has no id", async () => {
    const bad = routedCtx([issueRoute, [/dev-status/, () => json({ errors: ["not allowed"], detail: [] })]]);
    await expect(
      getDevStatus.handler(bad.ctx, { issueKey: "PROJ-1", applicationType: "github", dataType: "pullrequest" })
    ).rejects.toThrow("not allowed");
    const noId = routedCtx([[/\/issue\/PROJ-9\?/, () => json({ errorMessages: ["Issue does not exist"] }, 404)]]);
    await expect(
      getDevStatus.handler(noId.ctx, { issueKey: "PROJ-9", applicationType: "github", dataType: "pullrequest" })
    ).rejects.toThrow(/PROJ-9/);
  });

  it("is a read tool", () => {
    expect(getDevStatus.effect).toBe("read");
  });
});
