import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify from "fastify";

const http = vi.hoisted(() => vi.fn());
vi.mock("../src/auth/curl-session", () => ({
  verifyCurlToken: vi.fn(async (t: string) => {
    if (t !== "tok-abc") throw new Error("bad");
    return { userId: "user-1", integrations: ["acme", "bb"] };
  }),
}));
vi.mock("../src/plugins/context", () => ({
  createContext: vi.fn(async () => ({ http, getConfig: () => ({}) })),
}));
vi.mock("../src/audit/logger", () => ({ auditLogger: { log: vi.fn(async () => {}) } }));
vi.mock("../src/audit/user-email", () => ({
  auditUserEmail: vi.fn(async () => "dev@example.com"),
  auditActorFields: vi.fn(async () => ({})),
}));
vi.mock("../src/audit/client-name", () => ({ oauthClientName: vi.fn(async () => undefined) }));

import { registerCurlProxy } from "../src/api/curl-proxy";
import { registry } from "../src/plugins/registry";
import { auditLogger } from "../src/audit/logger";
import { installAuditContext } from "../src/audit/context";
import { loggerOptions } from "../src/telemetry/logger";

function build() {
  const lines: Record<string, any>[] = [];
  const stream = { write: (s: string) => lines.push(JSON.parse(s)) };
  const app = Fastify({ logger: { ...loggerOptions, level: "info", stream } as any });
  installAuditContext(app);
  return { app, lines };
}

beforeEach(() => {
  vi.mocked(auditLogger.log).mockClear();
  http.mockReset();
  vi.spyOn(registry, "getIntegration").mockImplementation((n: string) => {
    if (n === "acme") return { name: "acme", proxy: { baseUrl: "https://api.example.com" } } as any;
    if (n === "bb") return { name: "bb", proxy: { baseUrl: "https://api.example.com/2.0" } } as any;
    return undefined;
  });
});

describe("curl proxy request log attribution", () => {
  it("the completed line carries user, user agent and auth method, and no query or credential", async () => {
    http.mockResolvedValue(new Response("ok", { status: 200 }));
    const { app, lines } = build();
    await registerCurlProxy(app);
    await app.inject({
      method: "GET",
      url: "/c/acme/repos/demo-repo?q=secret-term&token=tok-query",
      headers: { authorization: "Bearer tok-abc", "user-agent": "curl/8.5.0" },
    });
    const done = lines.find((l) => l.msg === "request completed")!;
    expect(done).toMatchObject({
      user_id: "user-1",
      user_agent: "curl/8.5.0",
      auth_method: "curl_token",
      integration: "acme",
    });
    expect(lines.find((l) => l.msg === "incoming request")!.req.url).toBe("/c/acme/repos/demo-repo");
    const all = JSON.stringify(lines);
    for (const leak of ["secret-term", "tok-query", "tok-abc"]) expect(all).not.toContain(leak);
  });

  it("a failed authentication logs without a user and does not throw", async () => {
    const { app, lines } = build();
    await registerCurlProxy(app);
    const res = await app.inject({
      method: "GET",
      url: "/c/acme/x?q=secret-term",
      headers: { authorization: "Bearer forged" },
    });
    expect(res.statusCode).toBe(401);
    const done = lines.find((l) => l.msg === "request completed")!;
    expect(done.user_id).toBeUndefined();
    expect(done.auth_method).toBeUndefined();
    expect(JSON.stringify(lines)).not.toContain("secret-term");
  });
});

describe("doubled API version prefix", () => {
  it("answers 400 when the tail repeats the base's trailing version segment", async () => {
    const { app } = build();
    await registerCurlProxy(app);
    const res = await app.inject({
      method: "GET",
      url: "/c/bb/2.0/repositories/acme",
      headers: { authorization: "Bearer tok-abc" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "The proxy already adds /2.0 for this integration; remove it from the path" });
    expect(http).not.toHaveBeenCalled();
    expect(auditLogger.log).toHaveBeenCalledWith(
      expect.objectContaining({ integration: "bb", success: false, error: expect.stringContaining("version") })
    );
  });

  it("lets a legitimate path through, including the segment deeper in the path", async () => {
    http.mockImplementation(async () => new Response("ok", { status: 200 }));
    const { app } = build();
    await registerCurlProxy(app);
    for (const url of ["/c/bb/repositories/acme", "/c/bb/repositories/2.0/x", "/c/bb/2.01/x"]) {
      const res = await app.inject({ method: "GET", url, headers: { authorization: "Bearer tok-abc" } });
      expect(res.statusCode).toBe(200);
    }
  });

  it("does nothing for a base whose last segment is not a version", async () => {
    http.mockResolvedValue(new Response("ok", { status: 200 }));
    const { app } = build();
    await registerCurlProxy(app);
    const res = await app.inject({ method: "GET", url: "/c/acme/2.0/x", headers: { authorization: "Bearer tok-abc" } });
    expect(res.statusCode).toBe(200);
  });
});
