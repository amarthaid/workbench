import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import Fastify from "fastify";
import { z } from "zod";

vi.mock("../src/config", () => ({
  config: {
    SESSION_SECRET: "test-session-secret-32-chars-long!!",
    ENCRYPTION_KEY: "0000000000000000000000000000000000000000000000000000000000000000",
    NODE_ENV: "test",
    DATABASE_URL: process.env.DATABASE_URL, // pinned to a temp dir by vitest.config.ts
    ADMIN_EMAILS: ["admin@example.com"],
    AUDIT_LOG_DEST: "sqlite",
    CLUSTER_ENABLED: false,
    INSTANCE_SETTINGS_POLL_SECONDS: 5,
  },
}));

vi.mock("../src/auth/session", () => ({
  verifySession: vi.fn((token: string) => {
    if (token === "admin-jwt") return { userId: "user-admin", email: "admin@example.com" };
    if (token === "dev-jwt") return { userId: "user-dev", email: "dev@example.com" };
    throw new Error("Invalid token");
  }),
}));

vi.mock("../src/auth/users", async (orig) => ({
  ...(await orig<typeof import("../src/auth/users")>()),
  verifyApiKey: vi.fn(async () => null),
  getUserById: vi.fn(async (id: string) => {
    if (id === "user-admin") return { id, email: "admin@example.com" };
    if (id === "user-dev") return { id, email: "dev@example.com" };
    return null;
  }),
}));

import { registerAdminRoutes } from "../src/api/admin-routes";
import { db } from "../src/db";
import { registry } from "../src/plugins/registry";
import { isIntegrationDisabled, resetSettingsForTest, getSettings } from "../src/settings/instance-settings";

const ADMIN = { authorization: "Bearer admin-jwt" };
const DEV = { authorization: "Bearer dev-jwt" };

registry.register({
  integration: {
    name: "acme-cfg",
    version: "1.0.0",
    displayName: "Acme Cfg",
    auth: { type: "oauth2", authorizationUrl: "", tokenUrl: "", scopes: [] },
  } as any,
  tools: [
    { name: "acme_cfg_search", description: "x", integration: "acme-cfg", inputSchema: z.object({}), handler: async () => ({}) } as any,
  ],
});

beforeAll(() => {
  // The same wiring the real boot does.
  registry.setDisabledPredicate(isIntegrationDisabled);
});

async function call(
  method: "GET" | "PUT",
  url: string,
  payload?: unknown,
  headers: Record<string, string> = ADMIN
) {
  const app = Fastify();
  await registerAdminRoutes(app);
  return app.inject({ method, url, headers, payload: payload as object | undefined });
}

beforeEach(async () => {
  for (const t of ["audit_log", "instance_settings", "users"]) await db.exec(`DELETE FROM ${t}`);
  resetSettingsForTest();
  await db.run("INSERT INTO users (id, email) VALUES (?, ?)", ["user-admin", "admin@example.com"]);
  await db.run("INSERT INTO users (id, email) VALUES (?, ?)", ["user-dev", "dev@example.com"]);
});

const WRITES = [
  ["GET", "/api/admin/config", undefined],
  ["PUT", "/api/admin/config/integrations/acme-cfg", { enabled: false }],
  ["PUT", "/api/admin/config/session-transfer", { enabled: true }],
] as const;

describe.each(WRITES)("%s %s gate", (method, url, payload) => {
  it("401 without a session", async () => {
    expect((await call(method, url, payload, {})).statusCode).toBe(401);
  });
  it("403 for a signed-in non-admin", async () => {
    expect((await call(method, url, payload, DEV)).statusCode).toBe(403);
  });
});

describe("GET /api/admin/config", () => {
  it("lists every integration with its enabled flag, and no custom-app policy", async () => {
    const body = JSON.parse((await call("GET", "/api/admin/config")).body);
    const acme = body.integrations.find((i: { name: string }) => i.name === "acme-cfg");
    expect(acme).toEqual({ name: "acme-cfg", display_name: "Acme Cfg", enabled: true });
    expect(body).not.toHaveProperty("custom_apps_policy");
  });
});

describe("PUT /api/admin/config/integrations/:name", () => {
  it("disables an integration: it leaves the registry, stays in the admin view, and is audited", async () => {
    const res = await call("PUT", "/api/admin/config/integrations/acme-cfg", { enabled: false });
    expect(res.statusCode).toBe(200);
    expect(registry.getIntegration("acme-cfg")).toBeUndefined();
    expect(registry.getTool("acme_cfg_search")).toBeUndefined();
    const view = JSON.parse((await call("GET", "/api/admin/config")).body);
    expect(view.integrations.find((i: { name: string }) => i.name === "acme-cfg").enabled).toBe(false);
    const row = await db.get<{ updated_by: string }>("SELECT updated_by FROM instance_settings WHERE key = ?", [
      "disabled_integrations",
    ]);
    expect(row?.updated_by).toBe("user-admin");
    const audit = await db.all<{ user_id: string; action: string; tool: string }>(
      "SELECT user_id, action, tool FROM audit_log"
    );
    expect(audit).toEqual([
      { user_id: "user-admin", action: "ADMIN_INTEGRATION_SET", tool: "admin.config.integration acme-cfg=disabled" },
    ]);
  });

  it("re-enables it", async () => {
    await call("PUT", "/api/admin/config/integrations/acme-cfg", { enabled: false });
    const res = await call("PUT", "/api/admin/config/integrations/acme-cfg", { enabled: true });
    expect(res.statusCode).toBe(200);
    expect(registry.getIntegration("acme-cfg")).toBeDefined();
    expect(getSettings().disabled_integrations).not.toContain("acme-cfg");
  });

  it("builds on the stored list, not a stale in-memory copy, so another worker's change is not lost", async () => {
    // Another worker disabled something and this process has not polled yet:
    // write straight to the table, leaving the snapshot at its defaults.
    await db.run("INSERT INTO instance_settings (key, value) VALUES (?, ?)", [
      "disabled_integrations",
      JSON.stringify(["other-integration"]),
    ]);
    expect(getSettings().disabled_integrations).toEqual([]); // the snapshot really is stale
    const res = await call("PUT", "/api/admin/config/integrations/acme-cfg", { enabled: false });
    expect(res.statusCode).toBe(200);
    expect(getSettings().disabled_integrations).toEqual(["acme-cfg", "other-integration"]);
  });

  it("404 for an integration that is not registered, and saves nothing", async () => {
    const res = await call("PUT", "/api/admin/config/integrations/does-not-exist", { enabled: false });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "unknown_integration" });
    expect(await db.all("SELECT 1 FROM instance_settings")).toHaveLength(0);
  });

  it.each([[{}], [{ enabled: "no" }], [null]])("400 for a body without a boolean enabled: %j", async (body) => {
    const res = await call("PUT", "/api/admin/config/integrations/acme-cfg", body);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_body" });
  });
});

describe("the retired custom apps policy", () => {
  it("the old PUT route is gone", async () => {
    const res = await call("PUT", "/api/admin/config/custom-apps", { mode: "none" });
    expect(res.statusCode).toBe(404);
    expect(await db.all("SELECT 1 FROM instance_settings")).toHaveLength(0);
  });
});

describe("PUT /api/admin/config/browser-blocked-domains", () => {
  const URL = "/api/admin/config/browser-blocked-domains";

  it("401/403 for non-admins", async () => {
    expect((await call("PUT", URL, { domains: [] }, {})).statusCode).toBe(401);
    expect((await call("PUT", URL, { domains: [] }, DEV)).statusCode).toBe(403);
  });

  it("normalises, de-duplicates and sorts, shows in the view, and audits", async () => {
    const res = await call("PUT", URL, { domains: ["Zeta.example", "*.alpha.example", "https://zeta.example/x", "  "] });
    expect(res.statusCode).toBe(200);
    expect(getSettings().browser_blocked_domains).toEqual(["*.alpha.example", "zeta.example"]);
    const view = JSON.parse((await call("GET", "/api/admin/config")).body);
    expect(view.browser_blocked_domains).toEqual(["*.alpha.example", "zeta.example"]);
    const audit = await db.all<{ action: string; tool: string }>("SELECT action, tool FROM audit_log");
    expect(audit).toEqual([{ action: "ADMIN_BROWSER_BLOCKLIST", tool: "admin.config.browser-blocklist count=2 allowed=0" }]);
  });

  it("an empty list clears it", async () => {
    await call("PUT", URL, { domains: ["alpha.example"] });
    expect((await call("PUT", URL, { domains: [] })).statusCode).toBe(200);
    expect(getSettings().browser_blocked_domains).toEqual([]);
  });

  it("400 invalid_domains names the bad entries and saves nothing", async () => {
    const res = await call("PUT", URL, { domains: ["ok.example", "not a domain", "com", "ads.*.example"] });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_domains", invalid: ["not a domain", "com", "ads.*.example"] });
    expect(await db.all("SELECT 1 FROM instance_settings")).toHaveLength(0);
  });

  it.each([[{}], [{ domains: "a.example" }], [{ domains: [1] }], [null]])("400 invalid_body for %j", async (body) => {
    const res = await call("PUT", URL, body);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("invalid_body");
  });

  it("a corrupt stored entry is dropped on load, not fatal", async () => {
    await db.run("INSERT INTO instance_settings (key, value) VALUES (?, ?)", [
      "browser_blocked_domains",
      JSON.stringify(["good.example", "bad entry", 5]),
    ]);
    const { loadSettings } = await import("../src/settings/instance-settings");
    await loadSettings();
    expect(getSettings().browser_blocked_domains).toEqual(["good.example"]);
  });
});

describe("PUT /api/admin/config/browser-blocked-domains with allow exceptions", () => {
  const URL = "/api/admin/config/browser-blocked-domains";

  it("saves both lists, normalised, and shows them in the view", async () => {
    const res = await call("PUT", URL, {
      domains: ["*.prod.example.com"],
      allowed: ["Z.prod.example.com", "https://x.prod.example.com/path"],
    });
    expect(res.statusCode).toBe(200);
    expect(getSettings().browser_blocked_domains).toEqual(["*.prod.example.com"]);
    expect(getSettings().browser_allowed_domains).toEqual(["x.prod.example.com", "z.prod.example.com"]);
    const view = JSON.parse((await call("GET", "/api/admin/config")).body);
    expect(view.browser_allowed_domains).toEqual(["x.prod.example.com", "z.prod.example.com"]);
    const audit = await db.all<{ tool: string }>("SELECT tool FROM audit_log");
    expect(audit).toEqual([{ tool: "admin.config.browser-blocklist count=1 allowed=2" }]);
  });

  it("omitting allowed leaves the stored exceptions alone", async () => {
    await call("PUT", URL, { domains: ["*.prod.example.com"], allowed: ["x.prod.example.com"] });
    await call("PUT", URL, { domains: ["*.prod.example.com", "other.example"] });
    expect(getSettings().browser_allowed_domains).toEqual(["x.prod.example.com"]);
  });

  it("an empty allowed list clears the exceptions", async () => {
    await call("PUT", URL, { domains: [], allowed: ["x.prod.example.com"] });
    await call("PUT", URL, { domains: [], allowed: [] });
    expect(getSettings().browser_allowed_domains).toEqual([]);
  });

  it("an invalid allow entry rejects the whole save", async () => {
    const res = await call("PUT", URL, { domains: ["ok.example"], allowed: ["not a domain"] });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_domains", invalid: ["not a domain"] });
    expect(await db.all("SELECT 1 FROM instance_settings")).toHaveLength(0);
  });

  it.each([[{ domains: [], allowed: "x.example" }], [{ domains: [], allowed: [1] }]])(
    "400 invalid_body for %j",
    async (body) => {
      expect(JSON.parse((await call("PUT", URL, body)).body).error).toBe("invalid_body");
    }
  );
});

describe("PUT /api/admin/config/session-transfer", () => {
  const URL = "/api/admin/config/session-transfer";

  it("is off by default and shows in the view", async () => {
    const body = JSON.parse((await call("GET", "/api/admin/config")).body);
    expect(body.session_transfer_enabled).toBe(false);
    expect(getSettings().session_transfer_enabled).toBe(false);
  });

  it("an admin turns it on and off; each change is stored, shown and audited", async () => {
    expect((await call("PUT", URL, { enabled: true })).statusCode).toBe(200);
    expect(getSettings().session_transfer_enabled).toBe(true);
    expect(JSON.parse((await call("GET", "/api/admin/config")).body).session_transfer_enabled).toBe(true);
    const row = await db.get<{ value: string; updated_by: string }>(
      "SELECT value, updated_by FROM instance_settings WHERE key = 'session_transfer_enabled'"
    );
    expect(row).toEqual({ value: "true", updated_by: "user-admin" });

    expect((await call("PUT", URL, { enabled: false })).statusCode).toBe(200);
    expect(getSettings().session_transfer_enabled).toBe(false);

    const audit = await db.all<{ action: string; tool: string }>(
      "SELECT action, tool FROM audit_log WHERE action = 'ADMIN_SESSION_TRANSFER_SET' ORDER BY id"
    );
    expect(audit.map((a) => a.tool)).toEqual([
      "admin.config.session-transfer enabled",
      "admin.config.session-transfer disabled",
    ]);
  });

  it("a non-admin cannot change it", async () => {
    expect((await call("PUT", URL, { enabled: true }, DEV)).statusCode).toBe(403);
    expect(getSettings().session_transfer_enabled).toBe(false);
  });

  it.each([[{}], [{ enabled: "yes" }], [null]])("400 for a body without a boolean enabled: %j", async (body) => {
    const res = await call("PUT", URL, body);
    expect(res.statusCode).toBe(400);
    expect(getSettings().session_transfer_enabled).toBe(false);
  });
});
