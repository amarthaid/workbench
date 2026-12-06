import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";

let tmp: string;
vi.mock("../../src/spaces/dir", () => ({ spacesRoot: () => tmp }));

import { config } from "../../src/config";
import { db } from "../../src/db";
import { installAuditContext } from "../../src/audit/context";
import { signSession } from "../../src/auth/session";
import { registerSpaceApiRoutes } from "../../src/spaces/api";
import { checkConsent } from "../../src/spaces/approvals";
import { getConsentRow, getSpace, grantConsent, isStaticSpace, setShares, spaceContractHash, upsertSpace } from "../../src/spaces/store";
import { setPermission } from "../../src/permissions/store";
import { storeCookies } from "../../src/auth/cookie";
import { storeToken } from "../../src/auth/tokens";
import { _resetRateLimitForTest } from "../../src/spaces/rate-limit";
import { registerFixtures } from "./fixtures";
import { resetSpacesDb, seedUser, writeSpaceFiles } from "./helpers";

let app: FastifyInstance;
const tokens: Record<string, string> = {};
const as = (u: string) => ({ authorization: `Bearer ${tokens[u]}` });
const prevRaw = config.SPACES_DELEGATED_RAW_CALLS;

const detail = async (user: string) => (await app.inject({ method: "GET", url: "/api/spaces/s1", headers: as(user) })).json();
const call = (user: string, body: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/api/spaces/s1/call", headers: as(user), payload: body });
const kv = (user: string, method: "GET" | "PUT" | "DELETE", key?: string, payload?: unknown) =>
  app.inject({
    method,
    url: key === undefined ? "/api/spaces/s1/kv" : `/api/spaces/s1/kv/${encodeURIComponent(key)}`,
    headers: as(user),
    ...(payload !== undefined ? { payload: payload as any } : {}),
  });
const consentRows = () => db.all<{ user_id: string }>("SELECT user_id FROM space_consents WHERE space_name = ?", ["s1"]);

async function connectAll(user: string) {
  await storeToken(user, "acme-oauth", { accessToken: "tok-abc", scopes: "" });
  await storeCookies(user, "acme-cookie", {
    domain: "app.example.com",
    cookies: [{ name: "sid", value: `sid-${user}`, domain: "app.example.com", path: "/", expires: 9999999999 }],
    capturedAt: 1,
  });
}

async function deploy(tools: string[], actions: any = null) {
  await upsertSpace({ name: "s1", ownerId: "u1", title: "Notes", tools, actions, visibility: "users" });
}

beforeAll(() => registerFixtures());

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spaces-static-"));
  await resetSpacesDb();
  _resetRateLimitForTest();
  config.SPACES_DELEGATED_RAW_CALLS = false;
  for (const [id, email] of [
    ["u1", "dev@example.com"],
    ["u2", "qa@example.com"],
    ["u3", "ops@example.com"],
  ]) {
    await seedUser(id, email);
    tokens[id] = await signSession({ userId: id, email });
  }
  await deploy([]);
  await setShares("s1", "u1", ["qa@example.com"]);
  writeSpaceFiles(tmp, "s1", { "index.html": "<p>s1</p>" });
  app = Fastify();
  installAuditContext(app);
  await registerSpaceApiRoutes(app);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  config.SPACES_DELEGATED_RAW_CALLS = prevRaw;
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("isStaticSpace", () => {
  it("is true with no tools and no actions, whether actions is null or {}", () => {
    expect(isStaticSpace({ tools: [], actions: null })).toBe(true);
    expect(isStaticSpace({ tools: [], actions: {} })).toBe(true);
  });
  it("is false with a tool or an action", () => {
    expect(isStaticSpace({ tools: ["acme_list_items"], actions: null })).toBe(false);
    expect(isStaticSpace({ tools: ["acme_list_items"], actions: {} })).toBe(false);
    expect(isStaticSpace({ tools: [], actions: { a: { description: "d", steps: [] } as any } })).toBe(false);
  });
  it("a corrupt actions column with no tools is static; with stored tools it is not", async () => {
    await db.run("UPDATE spaces SET actions = ? WHERE name = ?", ["{not json", "s1"]);
    const corrupt = (await getSpace("s1"))!;
    expect(corrupt.actions).toEqual({});
    expect(isStaticSpace(corrupt)).toBe(true);
    await db.run("UPDATE spaces SET tools = ? WHERE name = ?", [JSON.stringify(["acme_list_items"]), "s1"]);
    const withTools = (await getSpace("s1"))!;
    expect(withTools.actions).toEqual({});
    expect(isStaticSpace(withTools)).toBe(false);
  });
});

describe("a static Space", () => {
  it("is consented for a viewer who never approved, and the detail says static", async () => {
    const d = await detail("u2");
    expect(d).toMatchObject({ static: true, consented: true });
    expect(d).not.toHaveProperty("reconsent_reason");
    expect(await detail("u1")).toMatchObject({ static: true, consented: true });
    expect(await consentRows()).toEqual([]);
  });

  it("checkConsent answers true without a row", async () => {
    const space = (await getSpace("s1"))!;
    expect(await checkConsent(space, "u2", {})).toEqual({ consented: true });
    expect(await getConsentRow("s1", "u2")).toBeNull();
  });

  it("runs the per-viewer store without consent", async () => {
    expect((await kv("u2", "PUT", "prefs", { value: { theme: "dark" } })).json()).toEqual({ ok: true });
    expect((await kv("u2", "GET", "prefs")).json()).toEqual({ value: { theme: "dark" } });
    expect((await kv("u2", "GET")).json()).toEqual({ keys: ["prefs"] });
    expect((await kv("u1", "GET")).json()).toEqual({ keys: [] });
    expect((await kv("u2", "DELETE", "prefs")).json()).toEqual({ ok: true });
    expect((await kv("u2", "GET")).json()).toEqual({ keys: [] });
    expect(await consentRows()).toEqual([]);
  });

  it("records an open without consent", async () => {
    const res = await app.inject({ method: "POST", url: "/api/spaces/s1/open", headers: as("u2") });
    expect(res.json()).toEqual({ recorded: true });
  });

  it("still declares nothing: /call is TOOL_NOT_DECLARED and /action is ACTION_DENIED", async () => {
    expect((await call("u2", { tool: "acme_list_items" })).json()).toMatchObject({ code: "TOOL_NOT_DECLARED" });
    const act = await app.inject({ method: "POST", url: "/api/spaces/s1/action", headers: as("u2"), payload: { action: "anything" } });
    expect(act.json()).toMatchObject({ code: "ACTION_DENIED" });
  });

  it("keeps access rules: a viewer it is not shared with gets 404 everywhere", async () => {
    expect((await app.inject({ method: "GET", url: "/api/spaces/s1", headers: as("u3") })).statusCode).toBe(404);
    expect((await kv("u3", "GET")).statusCode).toBe(404);
    expect((await kv("u3", "PUT", "k", { value: 1 })).statusCode).toBe(404);
    expect((await call("u3", { tool: "acme_list_items" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/spaces/s1/open", headers: as("u3") })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/spaces/s1/consent", headers: as("u3"), payload: {} })).statusCode).toBe(404);
  });

  it("POST /consent is a no-op success, with or without a hash, and writes no row", async () => {
    const post = (payload?: unknown) =>
      app.inject({ method: "POST", url: "/api/spaces/s1/consent", headers: as("u2"), ...(payload !== undefined ? { payload: payload as any } : {}) });
    expect((await post()).json()).toEqual({ ok: true });
    expect((await post({ consent_hash: "0".repeat(64) })).json()).toEqual({ ok: true });
    expect(await consentRows()).toEqual([]);
  });

  it("DELETE /consent succeeds", async () => {
    const res = await app.inject({ method: "DELETE", url: "/api/spaces/s1/consent", headers: as("u2") });
    expect(res.json()).toEqual({ ok: true });
    expect(await detail("u2")).toMatchObject({ consented: true });
  });

  it("cannot be delegated: ACTIONS_REQUIRED (the empty-tools case)", async () => {
    await setPermission({ userId: "u1", capability: "spaces.delegate_access", effect: "allow", grantedBy: "admin" });
    const cur = (await getSpace("s1"))!;
    const res = await app.inject({
      method: "PATCH",
      url: "/api/spaces/s1/sharing",
      headers: as("u1"),
      payload: { delegate_access: true, tools_hash: spaceContractHash(cur) },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "ACTIONS_REQUIRED" });
    expect((await getSpace("s1"))!.accessMode).toBe("viewer");
  });
});

describe("transitions", () => {
  it("static to tools: the viewer must approve, and their store survives", async () => {
    expect((await kv("u2", "PUT", "prefs", { value: 1 })).statusCode).toBe(200);
    await deploy(["acme_list_items"]);
    await setShares("s1", "u1", ["qa@example.com"]);
    expect(await detail("u2")).toMatchObject({ static: false, consented: false });
    expect((await call("u2", { tool: "acme_list_items" })).json().code).toBe("CONSENT_REQUIRED");
    expect((await kv("u2", "GET", "prefs")).json().code).toBe("CONSENT_REQUIRED");

    await connectAll("u2");
    const shown = (await detail("u2")).consent_hash;
    expect((await app.inject({ method: "POST", url: "/api/spaces/s1/consent", headers: as("u2"), payload: { consent_hash: shown } })).json()).toEqual({ ok: true });
    expect(await detail("u2")).toMatchObject({ consented: true });
    expect((await kv("u2", "GET", "prefs")).json()).toEqual({ value: 1 });
  });

  it("tools to static: consented without asking; an old row matches again only for the identical list", async () => {
    await deploy(["acme_list_items"]);
    await setShares("s1", "u1", ["qa@example.com"]);
    await grantConsent((await getSpace("s1"))!, "u2");
    expect(await detail("u2")).toMatchObject({ consented: true });

    await deploy([]);
    await setShares("s1", "u1", ["qa@example.com"]);
    expect(await detail("u2")).toMatchObject({ static: true, consented: true });
    // The row is left in place; it is simply not consulted.
    expect(await consentRows()).toEqual([{ user_id: "u2" }]);

    // A different tool comes back: the old hash no longer matches.
    await deploy(["acme_delete_item"]);
    await setShares("s1", "u1", ["qa@example.com"]);
    expect(await detail("u2")).toMatchObject({ static: false, consented: false, reconsent_reason: "tools" });

    // The identical list comes back: the old approval applies again (existing hash semantics).
    await deploy(["acme_list_items"]);
    await setShares("s1", "u1", ["qa@example.com"]);
    expect(await detail("u2")).toMatchObject({ consented: true });
  });
});
