import { describe, it, expect, beforeEach, vi } from "vitest";
import { db } from "../src/db";
import { createCustomApp, getCustomAppById } from "../src/custom-apps/store";

const safeFetch = vi.hoisted(() => vi.fn());
vi.mock("../src/custom-apps/ssrf", async (orig) => ({
  ...(await orig<typeof import("../src/custom-apps/ssrf")>()),
  safeFetch,
}));

import { refreshCustomAppToken } from "../src/custom-apps/oauth";

const TOKEN_OK = { access_token: "at-new", refresh_token: "rt-new", expires_in: 3600 };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function makeApp(authMethod?: "client_secret_basic" | "client_secret_post" | "none", secret = "csecret") {
  const owner = `owner-${Math.random().toString(36).slice(2)}@example.com`;
  const userId = `u-${Math.random().toString(36).slice(2)}`;
  await db.run("INSERT INTO users (id, email) VALUES (?, ?)", [userId, owner]);
  return createCustomApp({
    userId,
    name: "n8n",
    baseUrl: "https://n8n.example.com/mcp-server/http",
    metadata: { tokenEndpoint: "https://n8n.example.com/mcp-oauth/token", authMethod },
    clientId: "cid",
    clientSecret: secret,
  });
}

const sent = (call: number) => {
  const [, init] = safeFetch.mock.calls[call] as [string, { headers: Record<string, string>; body: URLSearchParams }];
  return { auth: init.headers.Authorization, body: init.body };
};

describe("custom app token client authentication", () => {
  beforeEach(() => {
    safeFetch.mockReset();
  });

  it("sends Basic only, with no client_id in the body, when the server accepts it", async () => {
    const app = await makeApp("client_secret_basic");
    safeFetch.mockResolvedValueOnce(json(200, TOKEN_OK));
    await refreshCustomAppToken(app, "rt-old");
    expect(safeFetch).toHaveBeenCalledTimes(1);
    const { auth, body } = sent(0);
    expect(auth).toBe(`Basic ${Buffer.from("cid:csecret").toString("base64")}`);
    expect(body.has("client_id")).toBe(false);
  });

  it("retries once with the credentials in the body when Basic is refused for client_id, and remembers it", async () => {
    const app = await makeApp("client_secret_basic");
    safeFetch
      .mockResolvedValueOnce(
        json(400, { error: "invalid_request", error_description: "Invalid input: expected string, received undefined (client_id)" })
      )
      .mockResolvedValueOnce(json(200, TOKEN_OK));
    const out = await refreshCustomAppToken(app, "rt-old");
    expect(out.accessToken).toBe("at-new");
    expect(safeFetch).toHaveBeenCalledTimes(2);
    const second = sent(1);
    expect(second.auth).toBeUndefined();
    expect(second.body.get("client_id")).toBe("cid");
    expect(second.body.get("client_secret")).toBe("csecret");
    expect((await getCustomAppById(app.id))!.metadata.authMethod).toBe("client_secret_post");

    // The next call goes straight to post.
    safeFetch.mockClear();
    safeFetch.mockResolvedValueOnce(json(200, TOKEN_OK));
    await refreshCustomAppToken((await getCustomAppById(app.id))!, "rt-old");
    expect(safeFetch).toHaveBeenCalledTimes(1);
    expect(sent(0).auth).toBeUndefined();
  });

  it("does not retry on an unrelated failure", async () => {
    const app = await makeApp("client_secret_basic");
    safeFetch.mockResolvedValueOnce(json(400, { error: "invalid_grant" }));
    await expect(refreshCustomAppToken(app, "rt-old")).rejects.toThrow(/Refresh failed 400/);
    expect(safeFetch).toHaveBeenCalledTimes(1);
    expect((await getCustomAppById(app.id))!.metadata.authMethod).toBe("client_secret_basic");
  });

  it("keeps the original error and the recorded method when the retry also fails", async () => {
    const app = await makeApp("client_secret_basic");
    safeFetch
      .mockResolvedValueOnce(json(401, { error: "invalid_client" }))
      .mockResolvedValueOnce(json(401, { error: "invalid_client", error_description: "bad secret" }));
    await expect(refreshCustomAppToken(app, "rt-old")).rejects.toThrow(/Refresh failed 401/);
    expect(safeFetch).toHaveBeenCalledTimes(2);
    expect((await getCustomAppById(app.id))!.metadata.authMethod).toBe("client_secret_basic");
  });

  it("never retries a public client or a post client", async () => {
    const pub = await makeApp("none", "");
    safeFetch.mockResolvedValueOnce(json(400, { error: "invalid_request", error_description: "client_id" }));
    await expect(refreshCustomAppToken(pub, "rt-old")).rejects.toThrow();
    expect(safeFetch).toHaveBeenCalledTimes(1);

    safeFetch.mockClear();
    const post = await makeApp("client_secret_post");
    safeFetch.mockResolvedValueOnce(json(401, { error: "invalid_client" }));
    await expect(refreshCustomAppToken(post, "rt-old")).rejects.toThrow();
    expect(safeFetch).toHaveBeenCalledTimes(1);
  });
});
