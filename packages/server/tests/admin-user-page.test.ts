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
  verifyApiKey: vi.fn(async (key: string) => (key === "admin-key" ? "user-admin" : null)),
  getUserById: vi.fn(async (id: string) => {
    if (id === "user-admin") return { id, email: "admin@example.com" };
    if (id === "user-dev") return { id, email: "dev@example.com" };
    return null;
  }),
}));

import { registerAdminRoutes } from "../src/api/admin-routes";
import { db } from "../src/db";
import { registry } from "../src/plugins/registry";
import { getConnectionStats } from "../src/admin/connections";
import { setPermission } from "../src/permissions/store";
import { getSpace, spaceContractHash } from "../src/spaces/store";

const ADMIN = { authorization: "Bearer admin-jwt" };
const DEV = { authorization: "Bearer dev-jwt" };
const NOW = Math.floor(Date.now() / 1000);

registry.register({
  integration: {
    name: "acme-zeta",
    version: "1.0.0",
    displayName: "Zeta Mail",
    auth: { type: "oauth2", authorizationUrl: "", tokenUrl: "", scopes: [] },
  } as any,
  tools: [
    { name: "acme_zeta_send", description: "x", integration: "acme-zeta", inputSchema: z.object({}), handler: async () => ({}) } as any,
  ],
});
registry.register({
  integration: {
    name: "acme-alpha",
    version: "1.0.0",
    displayName: "Alpha Docs",
    auth: { type: "oauth2", authorizationUrl: "", tokenUrl: "", scopes: [] },
  } as any,
  tools: [
    { name: "acme_alpha_read", description: "x", integration: "acme-alpha", inputSchema: z.object({}), handler: async () => ({}) } as any,
  ],
});

async function get(url: string, headers: Record<string, string> = ADMIN) {
  const app = Fastify();
  await registerAdminRoutes(app);
  return app.inject({ method: "GET", url, headers });
}

const audit = () => db.all("SELECT * FROM audit_log");

async function seedConn(userId: string, integration: string, o: { expires?: number | null; refresh?: boolean; created?: number } = {}) {
  await db.run(
    "INSERT INTO connections (user_id, integration, access_token, refresh_token, expires_at, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [userId, integration, Buffer.from("tok-abc"), o.refresh ? Buffer.from("rt-abc") : null, o.expires ?? null, "scope-a scope-b", o.created ?? NOW]
  );
}

async function seedSpace(name: string, o: { owner?: string; title?: string; mode?: "viewer" | "owner"; hash?: string | null; updated?: number; tools?: string[] } = {}) {
  await db.run(
    "INSERT INTO spaces (name, owner_id, title, description, tools, visibility, access_mode, delegated_tools_hash, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, 'users', ?, ?, ?, ?)",
    [name, o.owner ?? "user-dev", o.title ?? name, JSON.stringify(o.tools ?? []), o.mode ?? "viewer", o.hash ?? null, o.updated ?? 1000, o.updated ?? 1000]
  );
}

const ACTIONS = JSON.stringify({
  send: { description: "Send", steps: [{ tool: "acme_zeta_send", args: {} }] },
});

// A delegated Space with actions, confirmed against its current contract.
async function seedDelegated(name: string, o: { updated?: number; actions?: boolean; confirm?: boolean; owner?: string } = {}) {
  const withActions = o.actions ?? true;
  await db.run(
    "INSERT INTO spaces (name, owner_id, title, description, tools, actions, visibility, access_mode, delegated_tools_hash, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, 'users', 'owner', NULL, ?, ?)",
    [name, o.owner ?? "user-dev", name, JSON.stringify(["acme_zeta_send"]), withActions ? ACTIONS : null, o.updated ?? 1000, o.updated ?? 1000]
  );
  const space = (await getSpace(name))!;
  const hash = o.confirm === false ? "stale-hash" : spaceContractHash(space);
  await db.run("UPDATE spaces SET delegated_tools_hash = ? WHERE name = ?", [hash, name]);
}

async function allowDelegation(userId: string) {
  await setPermission({ userId, capability: "spaces.delegate_access", effect: "allow", grantedBy: "user-admin" });
}

beforeAll(() => {
  registry.setDisabledPredicate(() => false);
});

beforeEach(async () => {
  for (const t of ["audit_log", "connections", "custom_apps", "space_shares", "spaces", "user_permissions", "users"]) {
    await db.exec(`DELETE FROM ${t}`);
  }
  await db.run("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)", ["user-admin", "admin@example.com", NOW]);
  await db.run("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)", ["user-dev", "dev@example.com", NOW]);
});

const URLS = [
  "/api/admin/users/user-dev",
  "/api/admin/users/user-dev/connections",
  "/api/admin/users/user-dev/spaces",
];

describe.each(URLS)("GET %s gate", (url) => {
  it("403 for a signed-in non-admin", async () => {
    expect((await get(url, DEV)).statusCode).toBe(403);
  });
  it("401 for an admin's API key: the gate is session-only", async () => {
    expect((await get(url, { "x-workbench-api-key": "admin-key" })).statusCode).toBe(401);
    expect((await get(url, { authorization: "Bearer admin-key" })).statusCode).toBe(401);
  });
  it("401 with no credential", async () => {
    expect((await get(url, {})).statusCode).toBe(401);
  });
  it("is read-only: writes no audit row", async () => {
    expect((await get(url)).statusCode).toBe(200);
    expect(await audit()).toEqual([]);
  });
});

describe.each(URLS.map((u) => u.replace("user-dev", "nobody")))("GET %s", (url) => {
  it("404 user_not_found for an unknown user", async () => {
    const res = await get(url);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "user_not_found" });
  });
});

describe("GET /users/:id", () => {
  it("returns the list row fields plus the detail fields", async () => {
    await db.run("UPDATE users SET api_key_hash = ?, google_sub = ?, identity_synced_at = ? WHERE id = ?", [
      "hash-abc",
      "g-sub-1",
      1700000000000,
      "user-dev",
    ]);
    await seedConn("user-dev", "acme-zeta");
    await seedConn("user-dev", "acme-alpha");
    await seedSpace("one", { mode: "owner", hash: "x" });
    await seedSpace("two");
    await seedSpace("theirs", { owner: "user-admin", mode: "owner", hash: "x" });
    await db.run("INSERT INTO audit_log (user_id, action, tool, success, created_at) VALUES (?, 'TOOL_CALL', 't', 1, ?)", ["user-dev", 1234]);

    const res = await get("/api/admin/users/user-dev");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual({
      id: "user-dev",
      email: "dev@example.com",
      created_at: NOW,
      disabled_at: null,
      status: "active",
      has_api_key: true,
      connection_count: 2,
      custom_app_count: 0,
      last_activity: 1234,
      spaces_owned: 2,
      delegated_spaces: 1,
      provider: "google",
      identity_synced_at: 1700000000000,
    });
    // Same fields as the list row.
    const list = (await get("/api/admin/users")).json().users.find((u: { id: string }) => u.id === "user-dev");
    expect(body).toMatchObject(list);
    expect(JSON.stringify(body)).not.toContain("g-sub-1");
    expect(JSON.stringify(body)).not.toContain("hash-abc");
  });

  it("provider: keycloak wins over google, none is null, sub is never returned", async () => {
    await db.run("UPDATE users SET google_sub = ?, keycloak_sub = ? WHERE id = ?", ["g-sub-1", "kc-sub-1", "user-dev"]);
    const both = (await get("/api/admin/users/user-dev")).json();
    expect(both.provider).toBe("keycloak");
    expect(JSON.stringify(both)).not.toContain("kc-sub-1");
    const none = (await get("/api/admin/users/user-admin")).json();
    expect(none.provider).toBeNull();
    expect(none.identity_synced_at).toBeNull();
    expect(none.spaces_owned).toBe(0);
    expect(none.delegated_spaces).toBe(0);
  });

  it("reports a disabled user", async () => {
    await db.run("UPDATE users SET disabled_at = ? WHERE id = ?", [NOW, "user-dev"]);
    const body = (await get("/api/admin/users/user-dev")).json();
    expect(body.status).toBe("disabled");
    expect(body.disabled_at).toBe(NOW);
  });
});

describe("GET /users/:id/connections", () => {
  it("returns thin rows sorted by display name, with the overview's needs-reconnect rule", async () => {
    await seedConn("user-dev", "acme-zeta", { expires: NOW + 3600, created: 500 });
    await seedConn("user-dev", "acme-alpha", { expires: NOW - 10, refresh: false, created: 600 });
    await seedConn("user-dev", "gone-plugin", { expires: null, created: 700 });
    await seedConn("user-admin", "acme-zeta");

    const res = await get("/api/admin/users/user-dev/connections");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      connections: [
        { integration: "acme-alpha", integration_name: "Alpha Docs", kind: "integration", status: "needs_reconnect", connected_at: 600 },
        { integration: "gone-plugin", integration_name: "gone-plugin", kind: "integration", status: "connected", connected_at: 700 },
        { integration: "acme-zeta", integration_name: "Zeta Mail", kind: "integration", status: "connected", connected_at: 500 },
      ],
    });
    expect(res.body).not.toContain("scope-a");
    expect(res.body).not.toContain("tok-abc");
  });

  it("lists custom-app connections and matches connection_count; header-auth apps have no row", async () => {
    await seedConn("user-dev", "acme-zeta", { created: 500 });
    await db.run("INSERT INTO custom_apps (id, user_id, name, base_url, metadata) VALUES (?, ?, ?, ?, ?)", [
      "abc123", "user-dev", "Acme Tracker", "https://mcp.example.com", "{}",
    ]);
    await seedConn("user-dev", "custom:abc123", { created: 800, expires: NOW - 5 });
    // A header-auth app: credential on custom_apps, no connections row.
    await db.run("INSERT INTO custom_apps (id, user_id, name, base_url, metadata) VALUES (?, ?, ?, ?, ?)", [
      "hdr456", "user-dev", "Acme Keyed", "https://keyed.example.com", "{}",
    ]);
    await seedConn("user-dev", "custom:gone789", { created: 900 });

    const { connections } = (await get("/api/admin/users/user-dev/connections")).json();
    expect(connections).toEqual([
      { integration: "custom:abc123", integration_name: "Acme Tracker", kind: "custom_app", status: "needs_reconnect", connected_at: 800 },
      { integration: "custom:gone789", integration_name: "Custom app", kind: "custom_app", status: "connected", connected_at: 900 },
      { integration: "acme-zeta", integration_name: "Zeta Mail", kind: "integration", status: "connected", connected_at: 500 },
    ]);
    const user = (await get("/api/admin/users/user-dev")).json();
    expect(connections.length).toBe(user.connection_count);
    expect(user.custom_app_count).toBe(2);
    expect(JSON.stringify(connections)).not.toContain("example.com");
  });

  it("an expired token with a refresh token is still connected", async () => {
    await seedConn("user-dev", "acme-zeta", { expires: NOW - 10, refresh: true });
    const [row] = (await get("/api/admin/users/user-dev/connections")).json().connections;
    expect(row.status).toBe("connected");
  });

  it("agrees with the overview counts", async () => {
    await seedConn("user-dev", "acme-zeta", { expires: NOW - 10 });
    await seedConn("user-dev", "acme-alpha", { expires: NOW + 100 });
    const rows = (await get("/api/admin/users/user-dev/connections")).json().connections as { integration: string; status: string }[];
    const stats = await getConnectionStats(NOW);
    for (const s of stats.integrations) {
      const mine = rows.find((r) => r.integration === s.integration);
      expect(mine?.status === "needs_reconnect" ? 1 : 0).toBe(s.needs_reconnect);
    }
  });

  it("an empty list for a user with none", async () => {
    expect((await get("/api/admin/users/user-dev/connections")).json()).toEqual({ connections: [] });
  });
});

describe("GET /users/:id/spaces", () => {
  it("lists owned Spaces newest first, delegation in effect or not", async () => {
    await allowDelegation("user-dev");
    await seedSpace("old", { title: "Old", updated: 1000 });
    await seedDelegated("live", { updated: 3000 });
    await seedDelegated("paused", { updated: 2000, confirm: false });
    await seedSpace("not-mine", { owner: "user-admin", updated: 9000 });

    const res = await get("/api/admin/users/user-dev/spaces");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      truncated: false,
      spaces: [
        { name: "live", title: "live", visibility: "users", delegate_access: true, delegation_suspended: false, updated_at: 3000 },
        { name: "paused", title: "paused", visibility: "users", delegate_access: true, delegation_suspended: true, updated_at: 2000 },
        { name: "old", title: "Old", visibility: "users", delegate_access: false, delegation_suspended: false, updated_at: 1000 },
      ],
    });
  });

  const flag = async (name: string) =>
    (await get("/api/admin/users/user-dev/spaces")).json().spaces.find((s: { name: string }) => s.name === name)
      .delegation_suspended;

  it("(a) delegated with actions and everything valid is not suspended", async () => {
    await allowDelegation("user-dev");
    await seedDelegated("ok");
    expect(await flag("ok")).toBe(false);
  });

  it("(b) delegated without actions, raw calls off, is suspended", async () => {
    await allowDelegation("user-dev");
    await seedDelegated("raw", { actions: false });
    expect(await flag("raw")).toBe(true);
  });

  it("(c) delegated but the owner's permission is not granted is suspended", async () => {
    await seedDelegated("noperm");
    expect(await flag("noperm")).toBe(true);
  });

  it("(d) contract changed since the owner confirmed is suspended", async () => {
    await allowDelegation("user-dev");
    await seedDelegated("changed", { confirm: false });
    expect(await flag("changed")).toBe(true);
  });

  it("caps at 200 and says so", async () => {
    for (let i = 0; i < 201; i++) await seedSpace(`s-${String(i).padStart(3, "0")}`, { updated: 1000 + i });
    const body = (await get("/api/admin/users/user-dev/spaces")).json();
    expect(body.spaces).toHaveLength(200);
    expect(body.truncated).toBe(true);
    expect(body.spaces[0].name).toBe("s-200");
  });
});
