import { describe, it, expect, beforeEach, vi } from "vitest";
import Fastify from "fastify";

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
    SERVER_PUBLIC_URL: "https://wb.example.com/",
    PORTAL_URL: "https://portal.example.com",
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
  verifyApiKey: vi.fn(async (key: string) => (key === "wb_admin_key" ? { id: "user-admin", email: "admin@example.com" } : null)),
  getUserById: vi.fn(async (id: string) => {
    if (id === "user-admin") return { id, email: "admin@example.com" };
    if (id === "user-dev") return { id, email: "dev@example.com" };
    return null;
  }),
}));

import { registerAdminRoutes } from "../src/api/admin-routes";
import { db } from "../src/db";
import { spaceCsp } from "../src/spaces/routes";
import { getSettings, loadSettings, resetSettingsForTest, setSettingsForTest } from "../src/settings/instance-settings";
import { normaliseSpaceOrigin, normaliseSpaceOriginsInput, parseSpaceOrigins } from "../src/settings/space-origins";

const ADMIN = { authorization: "Bearer admin-jwt" };
const DEV = { authorization: "Bearer dev-jwt" };
const URL = "/api/admin/space-origins";
const BASE = "https://wb.example.com https://portal.example.com";

function baseCsp(o = BASE, extra: Record<string, string> = {}): string {
  const e = (k: string) => (extra[k] ? ` ${extra[k]}` : "");
  return [
    "sandbox allow-scripts allow-forms",
    "default-src 'none'",
    `script-src 'self' ${o} 'unsafe-inline' 'unsafe-eval'${e("script")}`,
    `style-src 'self' ${o} 'unsafe-inline'${e("style")}`,
    `img-src 'self' ${o} data: blob:${e("img")}`,
    `font-src 'self' ${o} data:${e("font")}`,
    `media-src 'self' ${o} data: blob:${e("media")}`,
    "connect-src 'none'",
    "form-action 'none'",
    `frame-src ${extra.frame ?? "'none'"}`,
    "base-uri 'none'",
    `frame-ancestors ${o}`,
  ].join("; ");
}

async function call(method: "GET" | "PUT", url: string, payload?: unknown, headers: Record<string, string> = ADMIN) {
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

describe("normaliseSpaceOrigin", () => {
  it.each([
    ["https://www.youtube-nocookie.com", "https://www.youtube-nocookie.com"],
    ["HTTPS://Player.Vimeo.COM", "https://player.vimeo.com"],
    ["https://cdn.example.com:443", "https://cdn.example.com"],
    ["https://cdn.example.com:8443", "https://cdn.example.com:8443"],
    ["https://cdn.example.com.", "https://cdn.example.com"],
    ["https://cdn.example.com/", "https://cdn.example.com"],
    ["https://cdn.example.com/lib@1.2.3/", "https://cdn.example.com/lib@1.2.3/"],
    ["https://cdn.example.com/a/b.js", "https://cdn.example.com/a/b.js"],
    ["https://cdn.example.com/a%20b/", "https://cdn.example.com/a%20b/"],
    ["https://xn--bcher-kva.example.com", "https://xn--bcher-kva.example.com"],
  ])("accepts %s", (raw, want) => {
    expect(normaliseSpaceOrigin(raw)).toEqual({ ok: true, origin: want });
  });

  it.each([
    ["http://cdn.example.com", "only https"],
    ["cdn.example.com", "must start with https://"],
    ["//cdn.example.com", "must start with https://"],
    ["ftp://cdn.example.com", "only https"],
    ["https://", "no host"],
    ["https://user:pw@cdn.example.com", "credentials"],
    ["https://user@cdn.example.com", "credentials"],
    ["https://cdn.example.com?x=1", "query"],
    ["https://cdn.example.com/a#frag", "fragment"],
    ["https://*.example.com", "wildcard"],
    ["https://cdn.example.com/*", "wildcard"],
    ["*", "wildcard"],
    ["https://127.0.0.1", "IP"],
    ["https://10.0.0.1:8443/x/", "IP"],
    ["https://[::1]", "IP"],
    ["https://[2001:db8::1]/", "IP"],
    ["https://2130706433", "IP"],
    ["https://0x7f.0.0.1", "IP"],
    ["https://localhost", "two labels"],
    ["https://app.localhost", "localhost"],
    ["https://intranet", "two labels"],
    ["https://a..example.com", "valid hostname"],
    ["https://-a.example.com", "valid hostname"],
    ["https://cdn.example.com:0", "port"],
    ["https://cdn.example.com:99999", "port"],
    ["https://cdn.example.com:", "port"],
    ["https://cdn.example.com/a/../b/", ".."],
    ["https://cdn.example.com/./", "."],
    ["https://bücher.example.com", "not allowed"],
    ["", "empty"],
    ["x".repeat(201), "longer than 200"],
    [`https://cdn.example.com/${"a".repeat(180)}/`.padEnd(201, "a"), "longer than 200"],
    [null, "string"],
    [42, "string"],
    [{}, "string"],
  ])("rejects %j", (raw, why) => {
    const r = normaliseSpaceOrigin(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(why);
  });

  it("accepts a 200 character entry and refuses 201", () => {
    const base = "https://cdn.example.com/";
    expect(normaliseSpaceOrigin(base + "a".repeat(200 - base.length)).ok).toBe(true);
    expect(normaliseSpaceOrigin(base + "a".repeat(201 - base.length)).ok).toBe(false);
  });

  // The header-injection guard: nothing that could end a source expression,
  // start a new directive or a new header may get through.
  describe("header injection guard", () => {
    const attacks = [
      "https://a.example.com; script-src *",
      "https://a.example.com ; connect-src *",
      "https://a.example.com;connect-src https://evil.example.com",
      "https://a.example.com, https://evil.example.com",
      "https://a.example.com 'unsafe-eval'",
      "https://a.example.com https://evil.example.com",
      "https://a.example.com\nSet-Cookie: x=1",
      "https://a.example.com\r\nX-Evil: 1",
      "https://a.example.com\r",
      "https://a.example.com\t",
      "https://a.example.com\0",
      "https://a.example.com\u0000;",
      "https://a.example.com\u007f",
      "https://a.example.com ",
      "https://a.example.com ",
      "https://a.example.com/a;b/",
      "https://a.example.com/a,b/",
      "https://a.example.com/a'b/",
      'https://a.example.com/a"b/',
      "https://a.example.com/a`b/",
      "https://a.example.com/a b/",
      "https://a.example.com/a\\b/",
      "https://a.example.com/<script>/",
      "https://a.example.com/{x}/",
      "https://a.example.com/a|b/",
      "https://a.example.com/a^b/",
      "https://a.example.com/a(b)/",
      "https://a.example.com/a=b/",
      "https://a.example.com/a&b/",
      "https://a.example.com/a$b/",
      "https://a.example.com/a!b/",
      "https://a.example.com/а/",
      " https://a.example.com",
      "https://a.example.com ",
      "'self'",
      "data:",
      "blob:",
      "'none'",
      "'unsafe-inline'",
      "https:",
    ];
    it.each(attacks)("refuses %j", (raw) => {
      expect(normaliseSpaceOrigin(raw).ok).toBe(false);
    });
    it("every accepted origin is made only of header-safe characters", () => {
      const r = normaliseSpaceOrigin("https://cdn.example.com/lib@1.2.3/x_y-z~w+v%20/");
      expect(r.ok && /^[A-Za-z0-9._~:/@%+-]+$/.test(r.origin)).toBe(true);
    });
  });
});

describe("normaliseSpaceOriginsInput", () => {
  it("normalises uses to canonical order without duplicates", () => {
    const r = normaliseSpaceOriginsInput([{ origin: "https://a.example.com", uses: ["code", "embed", "code"] }]);
    expect(r).toEqual({ ok: true, entries: [{ origin: "https://a.example.com", uses: ["embed", "code"] }] });
  });
  it("accepts the link use, ordered last: embed, media, code, link", () => {
    const r = normaliseSpaceOriginsInput([{ origin: "https://a.example.com", uses: ["link", "code", "embed", "media", "link"] }]);
    expect(r).toEqual({ ok: true, entries: [{ origin: "https://a.example.com", uses: ["embed", "media", "code", "link"] }] });
    expect(normaliseSpaceOriginsInput([{ origin: "https://docs.example.com", uses: ["link"] }])).toEqual({
      ok: true,
      entries: [{ origin: "https://docs.example.com", uses: ["link"] }],
    });
  });
  it("names link among the allowed uses when a use is unknown", () => {
    const r = normaliseSpaceOriginsInput([{ origin: "https://a.example.com", uses: ["links"] }]);
    expect(!r.ok && r.message).toContain("embed, media, code, link");
  });
  it("rejects duplicates after normalisation, naming the entry", () => {
    const r = normaliseSpaceOriginsInput([
      { origin: "https://A.example.com:443/", uses: ["embed"] },
      { origin: "https://a.example.com", uses: ["media"] },
    ]);
    expect(r).toMatchObject({ ok: false, error: "invalid_origins" });
    expect(!r.ok && r.message).toContain("entry 2");
    expect(!r.ok && r.message).toContain("https://a.example.com");
    expect(!r.ok && r.message).toContain("more than once");
  });
  it("keeps a host and the same host with a path apart", () => {
    const r = normaliseSpaceOriginsInput([
      { origin: "https://a.example.com", uses: ["embed"] },
      { origin: "https://a.example.com/lib/", uses: ["code"] },
    ]);
    expect(r.ok).toBe(true);
  });
  it.each([
    [[{ origin: "https://a.example.com", uses: [] }], "at least one use"],
    [[{ origin: "https://a.example.com" }], "at least one use"],
    [[{ origin: "https://a.example.com", uses: ["connect"] }], "unknown use"],
    [[{ origin: "https://a.example.com", uses: "embed" }], "at least one use"],
    [[{ origin: "http://a.example.com", uses: ["embed"] }], "entry 1"],
  ])("rejects %j", (raw, text) => {
    const r = normaliseSpaceOriginsInput(raw);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toContain(text);
  });
  it.each([["x"], [null], [{}], [[1]], [["https://a.example.com"]], [[null]]])("invalid_body for %j", (raw) => {
    const r = normaliseSpaceOriginsInput(raw);
    expect(r).toMatchObject({ ok: false, error: "invalid_body" });
  });
  it("caps the list at 100 entries", () => {
    const mk = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ origin: `https://h${i}.example.com`, uses: ["media"] }));
    expect(normaliseSpaceOriginsInput(mk(100)).ok).toBe(true);
    const r = normaliseSpaceOriginsInput(mk(101));
    expect(r).toMatchObject({ ok: false, error: "invalid_origins" });
    expect(!r.ok && r.message).toContain("100");
  });
});

describe("parseSpaceOrigins (stored value)", () => {
  it("keeps good entries and drops anything unsafe or malformed", () => {
    const out = parseSpaceOrigins([
      { origin: "https://a.example.com", uses: ["embed"], added_by: "admin@example.com", added_at: 5 },
      { origin: "https://b.example.com; connect-src *", uses: ["embed"] },
      { origin: "https://C.example.com", uses: ["embed"] }, // not canonical as stored
      { origin: "https://d.example.com", uses: ["nope"] },
      { origin: "https://a.example.com", uses: ["media"] }, // duplicate
      "https://e.example.com",
      null,
    ]);
    expect(out).toEqual([{ origin: "https://a.example.com", uses: ["embed"], added_by: "admin@example.com", added_at: 5 }]);
    expect(parseSpaceOrigins("junk")).toEqual([]);
  });
  it("keeps a stored link entry", () => {
    expect(parseSpaceOrigins([{ origin: "https://docs.example.com", uses: ["link", "media"] }])).toEqual([
      { origin: "https://docs.example.com", uses: ["media", "link"], added_by: null, added_at: null },
    ]);
  });
});

describe("spaceCsp with trusted origins", () => {
  const set = (list: { origin: string; uses: ("embed" | "media" | "code" | "link")[] }[]) =>
    setSettingsForTest({ space_origins: list.map((e) => ({ ...e, added_by: null, added_at: null })) });

  it("an empty list gives today's exact policy", () => {
    expect(spaceCsp()).toBe(baseCsp());
  });

  it("embed adds nothing: the portal plays videos, so frame-src stays 'none'", () => {
    set([{ origin: "https://www.youtube-nocookie.com", uses: ["embed"] }]);
    expect(spaceCsp()).toBe(baseCsp());
  });

  it("link adds nothing: the portal opens links, the Space never navigates", () => {
    set([{ origin: "https://docs.example.com", uses: ["link"] }]);
    expect(spaceCsp()).toBe(baseCsp());
  });

  it("media opens img-src, media-src and font-src only", () => {
    const o = "https://cdn.example.com";
    set([{ origin: o, uses: ["media"] }]);
    expect(spaceCsp()).toBe(baseCsp(BASE, { img: o, media: o, font: o }));
  });

  it("code opens style-src and script-src only", () => {
    const o = "https://cdn.example.com/chart.js@4.4.1/";
    set([{ origin: o, uses: ["code"] }]);
    expect(spaceCsp()).toBe(baseCsp(BASE, { script: o, style: o }));
  });

  it("several entries and uses, in list order, each once per directive", () => {
    set([
      { origin: "https://a.example.com", uses: ["embed", "media", "code"] },
      { origin: "https://b.example.com", uses: ["embed"] },
      { origin: "https://c.example.com/lib/", uses: ["code", "media"] },
    ]);
    expect(spaceCsp()).toBe(
      baseCsp(BASE, {
        img: "https://a.example.com https://c.example.com/lib/",
        media: "https://a.example.com https://c.example.com/lib/",
        font: "https://a.example.com https://c.example.com/lib/",
        script: "https://a.example.com https://c.example.com/lib/",
        style: "https://a.example.com https://c.example.com/lib/",
      })
    );
  });

  it("does not repeat an origin the policy already lists", () => {
    set([{ origin: "https://portal.example.com", uses: ["media", "code"] }]);
    expect(spaceCsp()).toBe(baseCsp());
  });

  it("frame-src is 'none' whatever the list holds", () => {
    set([{ origin: "https://a.example.com", uses: ["embed", "media", "code", "link"] }]);
    expect(spaceCsp().split("; ")).toContain("frame-src 'none'");
  });

  it("never touches connect-src, form-action, base-uri, default-src, sandbox or frame-ancestors", () => {
    set([{ origin: "https://a.example.com", uses: ["embed", "media", "code", "link"] }]);
    const parts = spaceCsp().split("; ");
    for (const fixed of [
      "sandbox allow-scripts allow-forms",
      "default-src 'none'",
      "connect-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
      `frame-ancestors ${BASE}`,
    ]) {
      expect(parts).toContain(fixed);
    }
    expect(spaceCsp()).not.toContain("connect-src https");
  });

  it("an explicit origins argument still works", () => {
    expect(spaceCsp(["https://x.example.com"])).toBe(baseCsp("https://x.example.com"));
  });
});

describe("admin gate", () => {
  it("401 without a session, 403 for a non-admin, 401 for an API key", async () => {
    const body = { origins: [] };
    expect((await call("PUT", URL, body, {})).statusCode).toBe(401);
    expect((await call("PUT", URL, body, DEV)).statusCode).toBe(403);
    expect((await call("PUT", URL, body, { authorization: "Bearer wb_admin_key" })).statusCode).toBe(401);
    expect(await db.all("SELECT 1 FROM instance_settings")).toHaveLength(0);
  });
  it("the API key sent as x-api-key is refused too", async () => {
    expect((await call("PUT", URL, { origins: [] }, { "x-api-key": "wb_admin_key" })).statusCode).toBe(401);
  });
});

describe("GET /api/admin/config", () => {
  it("returns an empty space_origins by default", async () => {
    const body = JSON.parse((await call("GET", "/api/admin/config")).body);
    expect(body.space_origins).toEqual([]);
  });
});

describe("PUT /api/admin/space-origins", () => {
  const put = (origins: unknown, headers = ADMIN) => call("PUT", URL, { origins }, headers);

  it("stores, stamps added_by and added_at, answers and shows the list, and refreshes the snapshot", async () => {
    const before = Math.floor(Date.now() / 1000);
    const res = await put([
      { origin: "https://www.youtube-nocookie.com", uses: ["embed"] },
      { origin: "https://cdn.example.com/lib@1.2.3/", uses: ["code", "media"] },
    ]);
    expect(res.statusCode).toBe(200);
    const list = JSON.parse(res.body).space_origins;
    expect(list).toEqual([
      { origin: "https://www.youtube-nocookie.com", uses: ["embed"], added_by: "admin@example.com", added_at: expect.any(Number) },
      { origin: "https://cdn.example.com/lib@1.2.3/", uses: ["media", "code"], added_by: "admin@example.com", added_at: expect.any(Number) },
    ]);
    expect(list[0].added_at).toBeGreaterThanOrEqual(before);
    // same process: the snapshot and the CSP see it immediately
    expect(getSettings().space_origins).toEqual(list);
    const o = "https://cdn.example.com/lib@1.2.3/";
    expect(spaceCsp()).toBe(baseCsp(BASE, { script: o, style: o, img: o, font: o, media: o }));
    // and so does GET, in the same shape
    const view = JSON.parse((await call("GET", "/api/admin/config")).body);
    expect(view.space_origins).toEqual(list);
    // the stored row survives a reload (another worker's view)
    resetSettingsForTest();
    await loadSettings();
    expect(getSettings().space_origins).toEqual(list);
    const row = await db.get<{ updated_by: string }>("SELECT updated_by FROM instance_settings WHERE key = ?", ["space_origins"]);
    expect(row?.updated_by).toBe("user-admin");
  });

  it("an empty list clears it and removes the hosts from the CSP", async () => {
    await put([{ origin: "https://a.example.com", uses: ["media"] }]);
    expect(spaceCsp()).toContain("img-src 'self' " + BASE + " data: blob: https://a.example.com");
    const res = await put([]);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).space_origins).toEqual([]);
    expect(spaceCsp()).toBe(baseCsp());
  });

  it("keeps added_by and added_at for unchanged origins, stamps new ones", async () => {
    await db.run("INSERT INTO instance_settings (key, value) VALUES (?, ?)", [
      "space_origins",
      JSON.stringify([{ origin: "https://old.example.com", uses: ["embed"], added_by: "former@example.com", added_at: 1000 }]),
    ]);
    const res = await put([
      { origin: "https://old.example.com", uses: ["embed", "media"] },
      { origin: "https://new.example.com", uses: ["media"] },
    ]);
    const list = JSON.parse(res.body).space_origins;
    expect(list[0]).toEqual({ origin: "https://old.example.com", uses: ["embed", "media"], added_by: "former@example.com", added_at: 1000 });
    expect(list[1]).toMatchObject({ origin: "https://new.example.com", added_by: "admin@example.com" });
    expect(list[1].added_at).toBeGreaterThan(1000);
  });

  it("matches unchanged origins after normalisation", async () => {
    await put([{ origin: "https://a.example.com", uses: ["embed"] }]);
    await db.run("UPDATE instance_settings SET value = REPLACE(value, 'admin@example.com', 'first@example.com')");
    await loadSettings();
    const res = await put([{ origin: "HTTPS://A.example.com:443/", uses: ["embed"] }]);
    expect(JSON.parse(res.body).space_origins[0].added_by).toBe("first@example.com");
  });

  it("audits one row per add, removal and change of uses, and none for no change", async () => {
    await put([
      { origin: "https://keep.example.com", uses: ["embed"] },
      { origin: "https://drop.example.com", uses: ["media"] },
      { origin: "https://widen.example.com", uses: ["media"] },
    ]);
    await db.exec("DELETE FROM audit_log");
    const res = await put([
      { origin: "https://keep.example.com", uses: ["embed"] },
      { origin: "https://widen.example.com", uses: ["media", "code"] },
      { origin: "https://added.example.com", uses: ["embed", "code"] },
    ]);
    expect(res.statusCode).toBe(200);
    const rows = await db.all<{ user_id: string; action: string; tool: string; success: number | boolean }>(
      "SELECT user_id, action, tool, success FROM audit_log ORDER BY action, tool"
    );
    expect(rows.map((r) => [r.user_id, r.action, r.tool])).toEqual([
      ["user-admin", "SPACE_ORIGIN_ADD", "admin.space-origins.add https://added.example.com uses=embed,code"],
      ["user-admin", "SPACE_ORIGIN_REMOVE", "admin.space-origins.remove https://drop.example.com uses=media"],
      ["user-admin", "SPACE_ORIGIN_UPDATE", "admin.space-origins.update https://widen.example.com uses=media,code was=media"],
    ]);

    await db.exec("DELETE FROM audit_log");
    await put([
      { origin: "https://keep.example.com", uses: ["embed"] },
      { origin: "https://widen.example.com", uses: ["media", "code"] },
      { origin: "https://added.example.com", uses: ["embed", "code"] },
    ]);
    expect(await db.all("SELECT 1 FROM audit_log")).toHaveLength(0);
  });

  it("round-trips the link use through PUT, GET and the audit log, adding nothing to the CSP", async () => {
    const res = await put([
      { origin: "https://docs.example.com", uses: ["link"] },
      { origin: "https://cdn.example.com", uses: ["link", "media"] },
    ]);
    expect(res.statusCode).toBe(200);
    const list = JSON.parse(res.body).space_origins;
    expect(list.map((e: { origin: string; uses: string[] }) => [e.origin, e.uses])).toEqual([
      ["https://docs.example.com", ["link"]],
      ["https://cdn.example.com", ["media", "link"]],
    ]);
    const view = JSON.parse((await call("GET", "/api/admin/config")).body);
    expect(view.space_origins).toEqual(list);
    const o = "https://cdn.example.com";
    expect(spaceCsp()).toBe(baseCsp(BASE, { img: o, media: o, font: o }));
    const rows = await db.all<{ action: string; tool: string }>("SELECT action, tool FROM audit_log ORDER BY tool");
    expect(rows.map((r) => [r.action, r.tool])).toEqual([
      ["SPACE_ORIGIN_ADD", "admin.space-origins.add https://cdn.example.com uses=media,link"],
      ["SPACE_ORIGIN_ADD", "admin.space-origins.add https://docs.example.com uses=link"],
    ]);
    await db.exec("DELETE FROM audit_log");
    await put([{ origin: "https://docs.example.com", uses: ["embed", "link"] }]);
    const changed = await db.all<{ action: string; tool: string }>("SELECT action, tool FROM audit_log ORDER BY action");
    expect(changed.map((r) => [r.action, r.tool])).toEqual([
      ["SPACE_ORIGIN_REMOVE", "admin.space-origins.remove https://cdn.example.com uses=media,link"],
      ["SPACE_ORIGIN_UPDATE", "admin.space-origins.update https://docs.example.com uses=embed,link was=link"],
    ]);
  });

  it("400 with a message naming the entry, saves nothing and audits nothing", async () => {
    const res = await put([
      { origin: "https://ok.example.com", uses: ["embed"] },
      { origin: "https://bad.example.com; connect-src *", uses: ["embed"] },
    ]);
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error).toBe("invalid_origins");
    expect(body.message).toContain("entry 2");
    expect(await db.all("SELECT 1 FROM instance_settings")).toHaveLength(0);
    expect(await db.all("SELECT 1 FROM audit_log")).toHaveLength(0);
    expect(getSettings().space_origins).toEqual([]);
  });

  it.each([[{}], [{ origins: "x" }], [{ origins: [1] }], [null]])("400 invalid_body for %j", async (payload) => {
    const res = await call("PUT", URL, payload);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("invalid_body");
  });

  it("a header injection attempt over HTTP never reaches the CSP", async () => {
    const res = await put([{ origin: "https://a.example.com\r\nX-Evil: 1", uses: ["embed"] }]);
    expect(res.statusCode).toBe(400);
    expect(spaceCsp()).toBe(baseCsp());
  });

  it("does not disturb the other instance settings", async () => {
    await call("PUT", "/api/admin/config/browser-blocked-domains", { domains: ["blocked.example"] });
    await put([{ origin: "https://a.example.com", uses: ["embed"] }]);
    expect(getSettings().browser_blocked_domains).toEqual(["blocked.example"]);
  });
});
