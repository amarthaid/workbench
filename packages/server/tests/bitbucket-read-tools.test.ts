import { describe, it, expect, vi } from "vitest";
import {
  listDir,
  searchCode,
  listPipelines,
  listPipelineSteps,
  getPipelineStepLog,
  listCommits,
  getCommit,
  listBranches,
  listTags,
} from "../../plugins/atlassian-bitbucket/tools/index";

function recordingCtx(reply: (url: string, init?: any) => any) {
  const urls: string[] = [];
  const http = vi.fn(async (url: string, init?: any) => {
    urls.push(url);
    return reply(url, init);
  });
  return { ctx: { http } as any, urls };
}

const jsonRes = (payload: unknown) => ({ status: 200, json: async () => payload });
const textRes = (text: string) => ({
  status: 200,
  text: async () => text,
  json: async () => {
    throw new Error("text endpoint, json() must not be called");
  },
});
const B = "https://api.bitbucket.org/2.0";

describe("bitbucket_list_dir", () => {
  it("lists a directory with encoded ref and path and slim rows", async () => {
    const { ctx, urls } = recordingCtx(() =>
      jsonRes({
        values: [
          { path: "src/app", type: "commit_directory", links: { self: {} }, commit: { hash: "a" } },
          { path: "src/index.ts", type: "commit_file", size: 120, links: {}, commit: { hash: "b" } },
        ],
        next: "https://api.bitbucket.org/2.0/more",
      })
    );
    const out = await listDir.handler(ctx, {
      workspace: "acme",
      repoSlug: "demo-repo",
      ref: "feature/x y",
      path: "src dir/lib",
      page: 2,
      pagelen: 50,
    });
    expect(urls[0]).toBe(
      `${B}/repositories/acme/demo-repo/src/feature%2Fx%20y/src%20dir/lib/?page=2&pagelen=50`
    );
    expect(out.entries).toEqual([
      { name: "app", type: "commit_directory", path: "src/app" },
      { name: "index.ts", type: "commit_file", size: 120, path: "src/index.ts" },
    ]);
    expect(out.hasMore).toBe(true);
  });

  it("lists the repo root when path is omitted and handles empty", async () => {
    const { ctx, urls } = recordingCtx(() => jsonRes({}));
    const out = await listDir.handler(ctx, { workspace: "acme", repoSlug: "demo-repo", ref: "main" });
    expect(urls[0]).toBe(`${B}/repositories/acme/demo-repo/src/main/?page=1&pagelen=100`);
    expect(out).toEqual({ entries: [], hasMore: false });
  });
});

describe("bitbucket_search_code", () => {
  it("encodes the query and trims matches", async () => {
    const { ctx, urls } = recordingCtx(() =>
      jsonRes({
        size: 1,
        values: [
          {
            type: "code_search_result",
            content_match_count: 2,
            content_matches: [
              {
                lines: [
                  { line: 10, segments: [{ text: "const " }, { text: "foo", match: true }, { text: " = 1;" }] },
                  { line: 11, segments: [{ text: "y".repeat(500) }] },
                ],
              },
            ],
            file: { path: "src/a.ts", type: "commit_file", links: { self: {} } },
          },
        ],
      })
    );
    const out = await searchCode.handler(ctx, { workspace: "acme", query: "foo bar&x" });
    expect(urls[0]).toBe(`${B}/workspaces/acme/search/code?search_query=foo+bar%26x&page=1&pagelen=10`);
    expect(out.results).toHaveLength(1);
    expect(out.results[0].path).toBe("src/a.ts");
    expect(out.results[0].match_count).toBe(2);
    expect(out.results[0].lines[0]).toEqual({ line: 10, text: "const foo = 1;" });
    expect(out.results[0].lines[1].text.length).toBeLessThanOrEqual(200);
    expect(out.hasMore).toBe(false);
  });

  it("returns empty results", async () => {
    const { ctx } = recordingCtx(() => jsonRes({ values: [] }));
    const out = await searchCode.handler(ctx, { workspace: "acme", query: "zzz" });
    expect(out).toEqual({ results: [], hasMore: false });
  });
});

describe("bitbucket_list_pipelines", () => {
  it("lists newest first with slim rows", async () => {
    const { ctx, urls } = recordingCtx(() =>
      jsonRes({
        values: [
          {
            uuid: "{p1}",
            build_number: 7,
            state: { name: "COMPLETED", result: { name: "FAILED" } },
            target: { ref_name: "main", ref_type: "branch" },
            created_on: "2026-06-10T00:00:00Z",
            duration_in_seconds: 95,
            creator: { display_name: "x", links: {} },
            links: {},
          },
        ],
        next: "n",
      })
    );
    const out = await listPipelines.handler(ctx, { workspace: "acme", repoSlug: "demo-repo" });
    expect(urls[0]).toBe(
      `${B}/repositories/acme/demo-repo/pipelines/?sort=-created_on&page=1&pagelen=10`
    );
    expect(out.pipelines).toEqual([
      {
        uuid: "{p1}",
        build_number: 7,
        state: "COMPLETED",
        result: "FAILED",
        ref_name: "main",
        created_on: "2026-06-10T00:00:00Z",
        duration_in_seconds: 95,
      },
    ]);
    expect(out.hasMore).toBe(true);
  });

  it("returns empty list", async () => {
    const { ctx } = recordingCtx(() => jsonRes({ values: [] }));
    const out = await listPipelines.handler(ctx, { workspace: "acme", repoSlug: "demo-repo" });
    expect(out).toEqual({ pipelines: [], hasMore: false });
  });
});

describe("bitbucket_list_pipeline_steps", () => {
  const rawStep = {
    uuid: "{s1}",
    name: "Build",
    state: { name: "COMPLETED", result: { name: "SUCCESSFUL" } },
    started_on: "2026-06-10T00:00:01Z",
    completed_on: "2026-06-10T00:01:00Z",
    duration_in_seconds: 59,
    image: { name: "node:20" },
    script_commands: [{ command: "npm test" }],
    links: {},
  };

  it("lists steps of a pipeline", async () => {
    const { ctx, urls } = recordingCtx(() => jsonRes({ values: [rawStep] }));
    const out = await listPipelineSteps.handler(ctx, {
      workspace: "acme",
      repoSlug: "demo-repo",
      pipelineUuid: "{p1}",
    });
    expect(urls[0]).toBe(`${B}/repositories/acme/demo-repo/pipelines/%7Bp1%7D/steps/?pagelen=100`);
    expect(out.steps).toEqual([
      {
        uuid: "{s1}",
        name: "Build",
        state: "COMPLETED",
        result: "SUCCESSFUL",
        started_on: "2026-06-10T00:00:01Z",
        completed_on: "2026-06-10T00:01:00Z",
        duration_in_seconds: 59,
      },
    ]);
  });

  it("fetches one step by uuid", async () => {
    const { ctx, urls } = recordingCtx(() => jsonRes(rawStep));
    const out = await listPipelineSteps.handler(ctx, {
      workspace: "acme",
      repoSlug: "demo-repo",
      pipelineUuid: "{p1}",
      stepUuid: "{s1}",
    });
    expect(urls[0]).toBe(`${B}/repositories/acme/demo-repo/pipelines/%7Bp1%7D/steps/%7Bs1%7D`);
    expect(out.steps).toHaveLength(1);
    expect(out.steps[0].name).toBe("Build");
  });
});

describe("bitbucket_get_pipeline_step_log", () => {
  it("returns the full log when small", async () => {
    const { ctx, urls } = recordingCtx(() => textRes("line1\nline2\n"));
    const out = await getPipelineStepLog.handler(ctx, {
      workspace: "acme",
      repoSlug: "demo-repo",
      pipelineUuid: "{p1}",
      stepUuid: "{s1}",
    });
    expect(urls[0]).toBe(`${B}/repositories/acme/demo-repo/pipelines/%7Bp1%7D/steps/%7Bs1%7D/log`);
    expect(out).toEqual({ log: "line1\nline2\n", truncated: false, total_chars: 12 });
  });

  it("keeps only the tail of a huge log", async () => {
    const big = "a".repeat(5000) + "b".repeat(20000);
    const { ctx } = recordingCtx(() => textRes(big));
    const out = await getPipelineStepLog.handler(ctx, {
      workspace: "acme",
      repoSlug: "demo-repo",
      pipelineUuid: "{p1}",
      stepUuid: "{s1}",
    });
    expect(out.truncated).toBe(true);
    expect(out.total_chars).toBe(25000);
    expect(out.log).toBe("b".repeat(20000));
  });

  it("honours a smaller maxChars", async () => {
    const { ctx } = recordingCtx(() => textRes("abcdefghij"));
    const out = await getPipelineStepLog.handler(ctx, {
      workspace: "acme",
      repoSlug: "demo-repo",
      pipelineUuid: "{p1}",
      stepUuid: "{s1}",
      maxChars: 4,
    });
    expect(out).toEqual({ log: "ghij", truncated: true, total_chars: 10 });
  });
});

describe("bitbucket_list_commits", () => {
  const raw = {
    hash: "abcdef1234567890abcdef1234567890abcdef12",
    message: "feat: x\n\nbody",
    author: { raw: "Test User <dev@example.com>", user: { display_name: "Test User" } },
    date: "2026-06-09T10:00:00Z",
    links: {},
    parents: [{}],
  };

  it("lists commits on a branch with slashes encoded", async () => {
    const { ctx, urls } = recordingCtx(() => jsonRes({ values: [raw], next: "n" }));
    const out = await listCommits.handler(ctx, {
      workspace: "acme",
      repoSlug: "demo-repo",
      branch: "feature/a b",
      path: "src/a.ts",
    });
    expect(urls[0]).toBe(
      `${B}/repositories/acme/demo-repo/commits/feature%2Fa%20b?page=1&pagelen=10&path=src%2Fa.ts`
    );
    expect(out.commits).toEqual([
      {
        hash: "abcdef1234567890abcdef1234567890abcdef12",
        message: "feat: x",
        author: "Test User",
        date: "2026-06-09T10:00:00Z",
      },
    ]);
    expect(out.hasMore).toBe(true);
  });

  it("uses /commits without a branch and handles empty", async () => {
    const { ctx, urls } = recordingCtx(() => jsonRes({ values: [] }));
    const out = await listCommits.handler(ctx, { workspace: "acme", repoSlug: "demo-repo" });
    expect(urls[0]).toBe(`${B}/repositories/acme/demo-repo/commits?page=1&pagelen=10`);
    expect(out).toEqual({ commits: [], hasMore: false });
  });
});

describe("bitbucket_get_commit", () => {
  const rawCommit = {
    hash: "abc123",
    message: "feat: x\n\nlong body",
    author: { raw: "Test User <dev@example.com>", user: { display_name: "Test User" } },
    date: "2026-06-09T10:00:00Z",
    parents: [{ hash: "p0", links: {} }],
    links: { html: { href: "https://bitbucket.org/acme/demo-repo/commits/abc123" } },
  };
  const rawStat = {
    values: [
      { status: "modified", lines_added: 3, lines_removed: 1, old: { path: "a.ts" }, new: { path: "a.ts" } },
      { status: "added", lines_added: 10, lines_removed: 0, new: { path: "b.ts" } },
    ],
  };

  it("returns detail plus diffstat without the diff", async () => {
    const { ctx, urls } = recordingCtx((url) =>
      url.includes("/diffstat/") ? jsonRes(rawStat) : jsonRes(rawCommit)
    );
    const out = await getCommit.handler(ctx, { workspace: "acme", repoSlug: "demo-repo", hash: "abc123" });
    expect(urls).toContain(`${B}/repositories/acme/demo-repo/commit/abc123`);
    expect(urls).toContain(`${B}/repositories/acme/demo-repo/diffstat/abc123?pagelen=100`);
    expect(urls.some((u) => u.includes("/diff/"))).toBe(false);
    expect(out.hash).toBe("abc123");
    expect(out.message).toBe("feat: x\n\nlong body");
    expect(out.parents).toEqual(["p0"]);
    expect(out.diffstat).toEqual([
      { path: "a.ts", status: "modified", lines_added: 3, lines_removed: 1 },
      { path: "b.ts", status: "added", lines_added: 10, lines_removed: 0 },
    ]);
    expect(out.diff).toBeUndefined();
  });

  it("includes a capped raw diff on request", async () => {
    const { ctx, urls } = recordingCtx((url) => {
      if (url.includes("/diff/")) return textRes("d".repeat(30000));
      if (url.includes("/diffstat/")) return jsonRes({ values: [] });
      return jsonRes(rawCommit);
    });
    const out = await getCommit.handler(ctx, {
      workspace: "acme",
      repoSlug: "demo-repo",
      hash: "abc123",
      includeDiff: true,
    });
    expect(urls).toContain(`${B}/repositories/acme/demo-repo/diff/abc123`);
    expect(out.diff.length).toBe(20000);
    expect(out.diff_truncated).toBe(true);
    expect(out.diff_total_chars).toBe(30000);
  });
});

describe("bitbucket_list_branches", () => {
  it("lists branches with a name filter", async () => {
    const { ctx, urls } = recordingCtx(() =>
      jsonRes({
        values: [
          {
            name: "feature/login",
            target: { hash: "abc", date: "2026-06-01T00:00:00Z", message: "wip\nmore", author: {} },
            links: {},
          },
        ],
        next: "n",
      })
    );
    const out = await listBranches.handler(ctx, {
      workspace: "acme",
      repoSlug: "demo-repo",
      query: 'log"in',
    });
    expect(urls[0]).toBe(
      `${B}/repositories/acme/demo-repo/refs/branches?page=1&pagelen=25&q=name+%7E+%22log%5C%22in%22`
    );
    expect(out.branches).toEqual([
      { name: "feature/login", hash: "abc", date: "2026-06-01T00:00:00Z", message: "wip" },
    ]);
    expect(out.hasMore).toBe(true);
  });

  it("handles empty", async () => {
    const { ctx, urls } = recordingCtx(() => jsonRes({ values: [] }));
    const out = await listBranches.handler(ctx, { workspace: "acme", repoSlug: "demo-repo" });
    expect(urls[0]).toBe(`${B}/repositories/acme/demo-repo/refs/branches?page=1&pagelen=25`);
    expect(out).toEqual({ branches: [], hasMore: false });
  });
});

describe("bitbucket_list_tags", () => {
  it("lists tags", async () => {
    const { ctx, urls } = recordingCtx(() =>
      jsonRes({
        values: [{ name: "v1.0.0", target: { hash: "abc", date: "2026-06-01T00:00:00Z", message: "release" }, links: {} }],
      })
    );
    const out = await listTags.handler(ctx, { workspace: "acme", repoSlug: "demo-repo", query: "v1" });
    expect(urls[0]).toBe(
      `${B}/repositories/acme/demo-repo/refs/tags?page=1&pagelen=25&q=name+%7E+%22v1%22`
    );
    expect(out.tags).toEqual([
      { name: "v1.0.0", hash: "abc", date: "2026-06-01T00:00:00Z", message: "release" },
    ]);
    expect(out.hasMore).toBe(false);
  });

  it("handles empty", async () => {
    const { ctx } = recordingCtx(() => jsonRes({}));
    const out = await listTags.handler(ctx, { workspace: "acme", repoSlug: "demo-repo" });
    expect(out).toEqual({ tags: [], hasMore: false });
  });
});
