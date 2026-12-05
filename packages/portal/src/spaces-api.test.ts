import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  SpaceApiError,
  callSpaceAction,
  callSpaceTool,
  previewSpaceAction,
  deleteSpaceKv,
  fetchSpace,
  fetchSpaceKv,
  fetchSpaceEmbedOrigins,
  fetchSpaceKvKeys,
  fetchSpaces,
  grantSpaceConsent,
  putSpaceKv,
  recordSpaceOpen,
  revokeSpaceConsent,
  setSpaceFavorite,
  setToolApprovals,
  updateSpaceDetails,
  updateSpaceSharing,
} from "./spaces-api";

const fetchMock = vi.fn();

function respond(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

beforeEach(() => {
  localStorage.setItem("awb_token", "tok-abc");
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockResolvedValue(respond(200, { ok: true }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  localStorage.clear();
  sessionStorage.clear();
});

function lastCall() {
  const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  return { url: url as string, init: init as RequestInit & { headers: Record<string, string> } };
}

describe("spaces api", () => {
  it("fetchSpaceEmbedOrigins reads both lists", async () => {
    fetchMock.mockResolvedValue(respond(200, { origins: ["https://v.example.com"], link_origins: ["https://docs.example.com"] }));
    expect(await fetchSpaceEmbedOrigins()).toEqual({ origins: ["https://v.example.com"], link_origins: ["https://docs.example.com"] });
    expect(lastCall().url).toBe("/api/spaces/embed-origins");
  });

  it("fetchSpaceEmbedOrigins treats a missing list as empty (an older server)", async () => {
    fetchMock.mockResolvedValue(respond(200, { origins: ["https://v.example.com"] }));
    expect(await fetchSpaceEmbedOrigins()).toEqual({ origins: ["https://v.example.com"], link_origins: [] });
    fetchMock.mockResolvedValue(respond(200, {}));
    expect(await fetchSpaceEmbedOrigins()).toEqual({ origins: [], link_origins: [] });
  });

  it("fetchSpaces lists with the portal bearer only", async () => {
    fetchMock.mockResolvedValue(respond(200, { spaces: [{ name: "a" }] }));
    expect(await fetchSpaces()).toEqual([{ name: "a" }]);
    const { url, init } = lastCall();
    expect(url).toBe("/api/spaces");
    expect(init.headers).toEqual({ Authorization: "Bearer tok-abc" });
  });

  it("fetchSpace encodes the name", async () => {
    fetchMock.mockResolvedValue(respond(200, { name: "a b" }));
    await fetchSpace("a b");
    expect(lastCall().url).toBe("/api/spaces/a%20b");
  });

  it("fetchSpace surfaces a 404 as a SpaceApiError", async () => {
    fetchMock.mockResolvedValue(respond(404, { code: "NOT_FOUND", message: "nope" }));
    const err = await fetchSpace("x").catch((e) => e);
    expect(err).toBeInstanceOf(SpaceApiError);
    expect(err.status).toBe(404);
  });

  it("revoke consent is a bodyless DELETE with no Content-Type", async () => {
    await revokeSpaceConsent("pr-timeline");
    const { url, init } = lastCall();
    expect(url).toBe("/api/spaces/pr-timeline/consent");
    expect(init.method).toBe("DELETE");
    expect(init.body).toBeUndefined();
    expect(init.headers).toEqual({ Authorization: "Bearer tok-abc" });
  });

  it("grant consent POSTs the consent_hash the viewer was shown", async () => {
    await grantSpaceConsent("pr-timeline", "h-shown");
    const { url, init } = lastCall();
    expect(url).toBe("/api/spaces/pr-timeline/consent");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ consent_hash: "h-shown" });
  });

  it("a changed Space answers CONSENT_CHANGED", async () => {
    fetchMock.mockResolvedValue(respond(409, { code: "CONSENT_CHANGED", message: "This Space changed. Review it again." }));
    const err = (await grantSpaceConsent("s", "old").catch((e) => e)) as SpaceApiError;
    expect(err.status).toBe(409);
    expect(err.code).toBe("CONSENT_CHANGED");
  });

  it("setSpaceFavorite is a bodyless PUT to mark and DELETE to unmark, and returns the new state", async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { favorited: true, favorite_count: 3 }));
    expect(await setSpaceFavorite("my space", true)).toEqual({ favorited: true, favorite_count: 3 });
    let { url, init } = lastCall();
    expect(url).toBe("/api/spaces/my%20space/favorite");
    expect(init.method).toBe("PUT");
    expect(init.headers).toEqual({ Authorization: "Bearer tok-abc" });
    expect(init.body).toBeUndefined();

    fetchMock.mockResolvedValueOnce(respond(200, { favorited: false, favorite_count: 2 }));
    await setSpaceFavorite("my space", false);
    ({ url, init } = lastCall());
    expect(init.method).toBe("DELETE");
  });

  it("updateSpaceDetails PATCHes title and description to the Space itself, not /sharing", async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { title: "T", description: null, updatedAt: 5 }));
    const saved = await updateSpaceDetails("my space", { title: "T", description: "" });
    const { url, init } = lastCall();
    expect(url).toBe("/api/spaces/my%20space");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ title: "T", description: "" });
    expect(saved).toEqual({ title: "T", description: null, updatedAt: 5 });
  });

  it("updateSpaceDetails surfaces a refusal with its code", async () => {
    fetchMock.mockResolvedValueOnce(respond(400, { code: "INVALID_TITLE", message: "A Space needs a title." }));
    await expect(updateSpaceDetails("s", { title: "" })).rejects.toMatchObject({ status: 400, code: "INVALID_TITLE" });
  });

  it("recordSpaceOpen POSTs and never throws, since it only orders the gallery", async () => {
    await recordSpaceOpen("my space");
    const { url, init } = lastCall();
    expect(url).toBe("/api/spaces/my%20space/open");
    expect(init.method).toBe("POST");
    fetchMock.mockResolvedValueOnce(respond(500, { code: "UPSTREAM_ERROR", message: "boom" }));
    await expect(recordSpaceOpen("s")).resolves.toBeUndefined();
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await expect(recordSpaceOpen("s")).resolves.toBeUndefined();
  });

  it("updateSpaceSharing PATCHes the change and returns the saved settings", async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { visibility: "users", users: ["qa@example.com"] }));
    const saved = await updateSpaceSharing("my space", { add_users: ["qa@example.com"] });
    const { url, init } = lastCall();
    expect(url).toBe("/api/spaces/my%20space/sharing");
    expect(init.method).toBe("PATCH");
    expect(init.headers).toEqual({ Authorization: "Bearer tok-abc", "Content-Type": "application/json" });
    expect(JSON.parse(init.body as string)).toEqual({ add_users: ["qa@example.com"] });
    expect(saved).toEqual({ visibility: "users", users: ["qa@example.com"] });
  });

  it("setToolApprovals PUTs the changed tools with the portal bearer and returns the tool list", async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { tools: [{ name: "github_merge_pr", approval: "auto" }] }));
    const saved = await setToolApprovals("my space", { github_merge_pr: "auto", github_comment: "ask" });
    const { url, init } = lastCall();
    expect(url).toBe("/api/spaces/my%20space/tool-approvals");
    expect(init.method).toBe("PUT");
    expect(init.headers).toEqual({ Authorization: "Bearer tok-abc", "Content-Type": "application/json" });
    expect(JSON.parse(init.body as string)).toEqual({ tools: { github_merge_pr: "auto", github_comment: "ask" } });
    expect(saved).toEqual({ tools: [{ name: "github_merge_pr", approval: "auto" }] });
  });

  it("setToolApprovals surfaces a refusal with its code", async () => {
    fetchMock.mockResolvedValue(respond(403, { code: "APPROVAL_SET_BY_OWNER", message: "m" }));
    const err = (await setToolApprovals("s1", { a: "auto" }).catch((e) => e)) as SpaceApiError;
    expect(err).toBeInstanceOf(SpaceApiError);
    expect(err.code).toBe("APPROVAL_SET_BY_OWNER");
  });

  it("updateSpaceSharing sends delegate_access with the reviewed tools_hash", async () => {
    fetchMock.mockResolvedValueOnce(
      respond(200, { visibility: "org", users: [], delegate_access: true, delegation_suspended: false })
    );
    const saved = await updateSpaceSharing("s1", { visibility: "org", delegate_access: true, tools_hash: "h1" });
    expect(JSON.parse(lastCall().init.body as string)).toEqual({ visibility: "org", delegate_access: true, tools_hash: "h1" });
    expect(saved).toEqual({ visibility: "org", users: [], delegate_access: true, delegation_suspended: false });
  });

  it.each([
    [403, "DELEGATION_NOT_ALLOWED"],
    [409, "TOOLS_CHANGED"],
    [409, "CONFLICT"],
  ])("updateSpaceSharing surfaces %i %s with its code", async (status, code) => {
    fetchMock.mockResolvedValue(respond(status, { code, message: "m" }));
    const err = (await updateSpaceSharing("s1", { delegate_access: true, tools_hash: "h" }).catch((e) => e)) as SpaceApiError;
    expect(err).toBeInstanceOf(SpaceApiError);
    expect(err.status).toBe(status);
    expect(err.code).toBe(code);
  });

  it("fetchSpace passes the delegation fields through", async () => {
    const body = {
      name: "s1",
      delegate_access: true,
      delegation_suspended: false,
      delegation_off: null,
      tools_hash: "h1",
      can_delegate: true,
      tools: [{ name: "acme_set_secret", delegable: false }],
    };
    fetchMock.mockResolvedValue(respond(200, body));
    expect(await fetchSpace("s1")).toEqual(body);
  });

  it("keeps DELEGATION_OFF's reason and a delegated NOT_CONNECTED for the bridge", async () => {
    fetchMock.mockResolvedValue(
      respond(403, { code: "DELEGATION_OFF", reason: "tools_changed", message: "paused", integration: "acme", tool: "t" })
    );
    let err = (await callSpaceTool("s", { tool: "t" }).catch((e) => e)) as SpaceApiError;
    expect(err.reason).toBe("tools_changed");
    expect(err.toBody()).toEqual({ code: "DELEGATION_OFF", message: "paused", integration: "acme", tool: "t", reason: "tools_changed" });

    fetchMock.mockResolvedValue(
      respond(409, { code: "NOT_CONNECTED", delegated: true, message: "dev@example.com needs to reconnect Acme.", tool: "t" })
    );
    err = (await callSpaceTool("s", { tool: "t" }).catch((e) => e)) as SpaceApiError;
    expect(err.delegated).toBe(true);
    expect(err.toBody()).toMatchObject({ code: "NOT_CONNECTED", delegated: true });

    fetchMock.mockResolvedValue(respond(403, { code: "TOOL_NOT_DELEGABLE", message: "t cannot run with someone else's access." }));
    err = (await callSpaceTool("s", { tool: "t" }).catch((e) => e)) as SpaceApiError;
    expect(err.code).toBe("TOOL_NOT_DELEGABLE");
    expect(err.delegated).toBeUndefined();
  });

  it("callSpaceTool posts JSON and returns the result", async () => {
    fetchMock.mockResolvedValue(respond(200, { result: { prs: [] } }));
    const result = await callSpaceTool("pr-timeline", { tool: "github_list_prs", args: { a: 1 } });
    expect(result).toEqual({ prs: [] });
    const { url, init } = lastCall();
    expect(url).toBe("/api/spaces/pr-timeline/call");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ Authorization: "Bearer tok-abc", "Content-Type": "application/json" });
    expect(JSON.parse(init.body as string)).toEqual({ tool: "github_list_prs", args: { a: 1 } });
  });

  it("maps an error body straight through", async () => {
    fetchMock.mockResolvedValue(
      respond(409, { code: "NOT_CONNECTED", message: "connect first", integration: "github", tool: "github_list_prs" })
    );
    const err = (await callSpaceTool("s", { tool: "github_list_prs" }).catch((e) => e)) as SpaceApiError;
    expect(err.status).toBe(409);
    expect(err.toBody()).toEqual({
      code: "NOT_CONNECTED",
      message: "connect first",
      integration: "github",
      tool: "github_list_prs",
    });
  });

  it("keeps retryAfterMs on a rate limit", async () => {
    fetchMock.mockResolvedValue(respond(429, { code: "RATE_LIMITED", message: "slow down", retryAfterMs: 500 }));
    const err = (await callSpaceTool("s", { tool: "t" }).catch((e) => e)) as SpaceApiError;
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.retryAfterMs).toBe(500);
  });

  it("a network failure becomes UPSTREAM_ERROR", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const err = (await callSpaceTool("s", { tool: "t" }).catch((e) => e)) as SpaceApiError;
    expect(err.code).toBe("UPSTREAM_ERROR");
  });

  it("a body without a code falls back to UPSTREAM_ERROR", async () => {
    fetchMock.mockResolvedValue(respond(500, {}));
    const err = (await callSpaceTool("s", { tool: "t" }).catch((e) => e)) as SpaceApiError;
    expect(err.code).toBe("UPSTREAM_ERROR");
  });

  it("a 401 redirects to login and remembers where the viewer was", async () => {
    window.history.pushState({}, "", "/s/pr-timeline");
    fetchMock.mockResolvedValue(respond(401, {}));
    const err = (await fetchSpace("pr-timeline").catch((e) => e)) as SpaceApiError;
    expect(err.code).toBe("UNAUTHENTICATED");
    expect(localStorage.getItem("awb_token")).toBeNull();
    expect(sessionStorage.getItem("awb_return_to")).toBe("/s/pr-timeline");
    window.history.pushState({}, "", "/");
  });

  describe("kv", () => {
    it("lists keys", async () => {
      fetchMock.mockResolvedValue(respond(200, { keys: ["a"] }));
      expect(await fetchSpaceKvKeys("s")).toEqual(["a"]);
      expect(lastCall().url).toBe("/api/spaces/s/kv");
    });

    it("gets a value", async () => {
      fetchMock.mockResolvedValue(respond(200, { value: { n: 1 } }));
      expect(await fetchSpaceKv("s", "a/b")).toEqual({ n: 1 });
      expect(lastCall().url).toBe("/api/spaces/s/kv/a%2Fb");
    });

    it("a missing key (KEY_NOT_FOUND) is undefined", async () => {
      fetchMock.mockResolvedValue(respond(404, { code: "KEY_NOT_FOUND", message: "no key" }));
      expect(await fetchSpaceKv("s", "a")).toBeUndefined();
    });

    it("a Space-level NOT_FOUND is an error, not a missing key", async () => {
      fetchMock.mockResolvedValue(respond(404, { code: "NOT_FOUND", message: "gone" }));
      await expect(fetchSpaceKv("s", "a")).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    });

    it("puts a value as { value }", async () => {
      await putSpaceKv("s", "a", [1, 2]);
      const { url, init } = lastCall();
      expect(url).toBe("/api/spaces/s/kv/a");
      expect(init.method).toBe("PUT");
      expect(JSON.parse(init.body as string)).toEqual({ value: [1, 2] });
    });

    it("deletes a key", async () => {
      await deleteSpaceKv("s", "a");
      const { url, init } = lastCall();
      expect(url).toBe("/api/spaces/s/kv/a");
      expect(init.method).toBe("DELETE");
      expect(init.headers).toEqual({ Authorization: "Bearer tok-abc" });
    });

    it("TOO_LARGE surfaces as an error", async () => {
      fetchMock.mockResolvedValue(respond(413, { code: "TOO_LARGE", message: "too big" }));
      const err = (await putSpaceKv("s", "a", "x").catch((e) => e)) as SpaceApiError;
      expect(err.code).toBe("TOO_LARGE");
    });
  });

  describe("actions", () => {
    it("callSpaceAction posts to /action and returns the body", async () => {
      fetchMock.mockResolvedValue(respond(200, { rows: [{ id: 1 }] }));
      const out = await callSpaceAction("my space", { action: "list_orders", params: { status: "open" }, confirmed: true });
      expect(out).toEqual({ rows: [{ id: 1 }] });
      const { url, init } = lastCall();
      expect(url).toBe("/api/spaces/my%20space/action");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({ action: "list_orders", params: { status: "open" }, confirmed: true });
    });

    it("keeps param and action on an action error", async () => {
      fetchMock.mockResolvedValue(respond(400, { code: "INVALID_PARAMS", message: "bad", param: "status", action: "list_orders" }));
      const err = (await callSpaceAction("s", { action: "list_orders" }).catch((e) => e)) as SpaceApiError;
      expect(err.code).toBe("INVALID_PARAMS");
      expect(err.param).toBe("status");
      expect(err.action).toBe("list_orders");
      expect(err.toBody()).toMatchObject({ param: "status", action: "list_orders" });
    });

    it("REAUTH_REQUIRED (401) does not redirect to login", async () => {
      fetchMock.mockResolvedValue(respond(401, { code: "REAUTH_REQUIRED", message: "Sign in again to refresh your access." }));
      const err = (await callSpaceAction("s", { action: "a" }).catch((e) => e)) as SpaceApiError;
      expect(err.code).toBe("REAUTH_REQUIRED");
      expect(err.status).toBe(401);
      expect(localStorage.getItem("awb_token")).toBe("tok-abc");
    });

    it("previewSpaceAction posts to /actions/preview", async () => {
      fetchMock.mockResolvedValue(respond(200, { outcome: { ok: true, body: { rows: [] } }, viewer: { email: "qa@example.com", groups: [], attrs: {} } }));
      const out = await previewSpaceAction("s", { action: "a", as: "qa@example.com" });
      expect(out.viewer.email).toBe("qa@example.com");
      const { url, init } = lastCall();
      expect(url).toBe("/api/spaces/s/actions/preview");
      expect(JSON.parse(init.body as string)).toEqual({ action: "a", as: "qa@example.com" });
    });

    it("a CANARY_FAILED sharing error carries the failing actions", async () => {
      fetchMock.mockResolvedValue(respond(409, { code: "CANARY_FAILED", message: "no", actions: [{ action: "a", rows: 3 }] }));
      const err = (await updateSpaceSharing("s", { visibility: "org" }).catch((e) => e)) as SpaceApiError;
      expect(err.code).toBe("CANARY_FAILED");
      expect(err.actions).toEqual([{ action: "a", rows: 3 }]);
    });

    it("the sharing response may carry the canary result", async () => {
      fetchMock.mockResolvedValue(respond(200, { visibility: "org", users: [], delegate_access: false, delegation_suspended: false, canary: { checked: ["a"], unchecked: [{ action: "b", reason: "no sample" }] } }));
      const out = await updateSpaceSharing("s", { visibility: "org" });
      expect(out.canary?.checked).toEqual(["a"]);
    });
  });
});
