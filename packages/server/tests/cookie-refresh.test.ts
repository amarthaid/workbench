import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const reconnect = vi.fn();
vi.mock("../src/auth/reconnect/runner", async (orig) => ({
  ...(await orig<typeof import("../src/auth/reconnect/runner")>()),
  reconnectSession: (...a: unknown[]) => reconnect(...a),
}));

import { validateCookieRefresh, validateCookieInstanceBlock, type CookieConfig } from "@a-workbench/shared";
import { db } from "../src/db";
import { registry } from "../src/plugins/registry";
import { storeCookies, getCookies } from "../src/auth/cookie";
import { getReconnectState, updateReconnectState } from "../src/auth/reconnect/state";
import { createContext } from "../src/plugins/context";
import { parseSetCookie, mergeCookies, buildCookieHeader, pathMatch } from "../src/auth/set-cookie";
import { matchesRefresh, refreshCookieSession, REFRESH_HOLD_MS, __resetRefreshState } from "../src/auth/cookie-refresh";
import { stripInvalidRecipe } from "../src/plugins/loader";

const U = "user-ctx-refresh";
const I = "acme-cookie";
const HOST = "app.example.com";
const baseAuth = {
  type: "cookie" as const,
  loginUrl: `https://${HOST}/login`,
  targetDomain: HOST,
  cookieDomains: [HOST],
};
const ROTATE = { method: "POST" as const, path: "/api/user/auth-tokens/rotate", when: { status: [401], bodyIncludes: "session.token.rotate" } };
const withRefresh = { ...baseAuth, session: { dead: { status: [401] }, refresh: ROTATE } };
const jar = (cookies: Array<{ name: string; value: string; domain?: string; path?: string }>) => ({
  domain: HOST,
  cookies: cookies.map((c) => ({ domain: HOST, path: "/", expires: 9999999999, ...c })),
  capturedAt: 1,
});
const res = (status: number, body: string, setCookies: string[] = []) =>
  new Response(body, { status, headers: setCookies.map((c) => ["set-cookie", c] as [string, string]) });
const rotateBody = '{"message":"Unauthorized","messageId":"session.token.rotate"}';
const cookieSent = (call: unknown[]) => new Headers((call[1] as RequestInit).headers).get("cookie");
const stored = async () => (await getCookies(U, I))!.cookies.map((c) => `${c.name}=${c.value}`).sort();

let fetchMock: ReturnType<typeof vi.fn>;
const withAuth = (auth: object) => vi.spyOn(registry, "getIntegration").mockReturnValue({ name: I, version: "1", auth } as never);

beforeEach(async () => {
  reconnect.mockReset();
  __resetRefreshState();
  await db.run("DELETE FROM connections WHERE user_id = ?", [U]);
  await storeCookies(U, I, jar([{ name: "grafana_session", value: "old" }, { name: "pref", value: "dark" }]));
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("parseSetCookie", () => {
  const url = new URL(`https://${HOST}/api/user/auth-tokens/rotate`);
  const now = 1_000_000;

  it("host-only cookie: request host, Path attribute, Max-Age from now", () => {
    const u = parseSetCookie("grafana_session=abc; Path=/; Max-Age=600; HttpOnly; SameSite=Lax", url, now)!;
    expect(u.remove).toBe(false);
    expect(u.cookie).toMatchObject({ name: "grafana_session", value: "abc", domain: HOST, path: "/", expires: now + 600, httpOnly: true, sameSite: "Lax" });
  });

  it("default path is the request directory", () => {
    expect(parseSetCookie("a=1", url, now)!.cookie.path).toBe("/api/user/auth-tokens");
  });

  it("Domain attribute is kept with a leading dot when it domain-matches the request host", () => {
    expect(parseSetCookie("a=1; Domain=app.example.com", url, now)!.cookie.domain).toBe(".app.example.com");
    expect(parseSetCookie("a=1; Domain=other.example.org", url, now)).toBeNull();
  });

  it("Max-Age <= 0 or a past Expires is a delete; Max-Age wins over Expires", () => {
    expect(parseSetCookie("a=; Max-Age=0", url, now)!.remove).toBe(true);
    expect(parseSetCookie("a=; Expires=Thu, 01 Jan 1970 00:00:00 GMT", url, now)!.remove).toBe(true);
    const both = parseSetCookie("a=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=60", url, now)!;
    expect(both.remove).toBe(false);
    expect(both.cookie.expires).toBe(now + 60);
  });

  it("malformed headers are ignored", () => {
    expect(parseSetCookie("novalue", url, now)).toBeNull();
    expect(parseSetCookie("=x", url, now)).toBeNull();
  });
});

describe("mergeCookies", () => {
  const c = (name: string, value: string, domain = HOST, path = "/") => ({ name, value, domain, path });
  it("replaces by name+domain+path, keeps the rest, reports no change for identical values", () => {
    const existing = [c("s", "1"), c("p", "x"), c("s", "other-path", HOST, "/api")];
    const r = mergeCookies(existing, [{ cookie: c("s", "2", "." + HOST), remove: false }]);
    expect(r.changed).toBe(true);
    expect(r.cookies.map((k) => `${k.name}=${k.value}@${k.path}`)).toEqual(["s=2@/", "p=x@/", "s=other-path@/api"]);
    expect(mergeCookies(r.cookies, [{ cookie: c("p", "x"), remove: false }]).changed).toBe(false);
    expect(mergeCookies(r.cookies, [{ cookie: c("gone", ""), remove: true }]).changed).toBe(false);
  });
});

describe("Cookie header path rules (RFC 6265 5.4)", () => {
  const c = (name: string, value: string, path: string) => ({ name, value, domain: HOST, path, expires: 9999999999 });

  it("path-match: equal, or a prefix ending at a / boundary", () => {
    expect(pathMatch("/api/x", "/")).toBe(true);
    expect(pathMatch("/api/x", "/api")).toBe(true);
    expect(pathMatch("/api/x", "/api/")).toBe(true);
    expect(pathMatch("/apix", "/api")).toBe(false);
    expect(pathMatch("/api", "/api/session")).toBe(false);
  });

  it("longer paths first, then stored order; non-matching paths are left out", () => {
    const data = { domain: HOST, capturedAt: 1, cookies: [c("s", "root", "/"), c("p", "1", "/"), c("s", "renewed", "/api/session")] };
    expect(buildCookieHeader(data, HOST, "/api/x")).toBe("s=root; p=1");
    expect(buildCookieHeader(data, HOST, "/api/session/renew")).toBe("s=renewed; s=root; p=1");
  });

  it("a Set-Cookie without Path at /api/session/renew is not sent to /api/x; on its own path it goes first", async () => {
    withAuth(baseAuth);
    fetchMock
      .mockResolvedValueOnce(res(200, "{}", ["grafana_session=renewed"]))
      .mockResolvedValueOnce(res(200, "ok"))
      .mockResolvedValueOnce(res(200, "ok"));
    const ctx = await createContext(U, I);
    await ctx.http(`https://${HOST}/api/session/renew`);
    // Stored beside the captured Path=/ cookie, with the default path.
    const kept = (await getCookies(U, I))!.cookies.filter((k) => k.name === "grafana_session").map((k) => `${k.value}@${k.path}`);
    expect(kept.sort()).toEqual(["old@/", "renewed@/api/session"]);
    await ctx.http(`https://${HOST}/api/x`);
    expect(cookieSent(fetchMock.mock.calls[1])).toBe("grafana_session=old; pref=dark");
    await ctx.http(`https://${HOST}/api/session/other`);
    expect(cookieSent(fetchMock.mock.calls[2])).toBe("grafana_session=renewed; grafana_session=old; pref=dark");
  });
});

describe("validateCookieRefresh and the loader", () => {
  const cfg = (refresh: unknown) => ({ ...baseAuth, session: { dead: { status: [401] }, refresh } }) as unknown as CookieConfig;

  it("accepts the Grafana block and rejects bad shapes", () => {
    expect(validateCookieRefresh(cfg(ROTATE))).toEqual([]);
    expect(validateCookieRefresh(cfg({ path: "/x" }))).toEqual([]);
    expect(validateCookieRefresh(cfg({ path: "x" }))).toHaveLength(1);
    expect(validateCookieRefresh(cfg({ path: "//evil.example.org/x" }))).toHaveLength(1);
    expect(validateCookieRefresh(cfg({ path: "https://evil.example.org/x" }))).toHaveLength(1);
    expect(validateCookieRefresh(cfg({ path: "/x", method: "DELETE" }))).toHaveLength(1);
    expect(validateCookieRefresh(cfg({ path: "/x", when: { status: [] } }))).toHaveLength(1);
    expect(validateCookieRefresh(cfg({ path: "/x", when: { bodyIncludes: "" } }))).toHaveLength(1);
  });

  it("an invalid refresh block is dropped at load, a valid recipe stays", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const auth = { ...cfg({ path: "no-slash" }), reconnect: { steps: [{ goto: "loginUrl" }] } } as CookieConfig;
    const m = { name: I, auth };
    stripInvalidRecipe(m);
    expect(auth.session!.refresh).toBeUndefined();
    expect(auth.reconnect).toBeDefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("session refresh disabled"));
  });
});

describe("instance block validation at load", () => {
  const withInst = (over: Partial<CookieConfig> & { instance?: CookieConfig["instance"] }) =>
    ({ ...baseAuth, instance: { label: "App URL", default: `https://${HOST}` }, ...over }) as CookieConfig;

  it("accepts a default and loginUrl on targetDomain (case, trailing dot and port ignored)", () => {
    expect(validateCookieInstanceBlock(withInst({}))).toEqual([]);
    expect(validateCookieInstanceBlock(withInst({ instance: { label: "x", default: "https://App.Example.com.:8443" } }))).toEqual([]);
    expect(validateCookieInstanceBlock(withInst({ targetDomain: "app.example.com." }))).toEqual([]);
    expect(validateCookieInstanceBlock(withInst({ loginUrl: "/login" }))).toEqual([]);
    expect(validateCookieInstanceBlock(baseAuth as CookieConfig)).toEqual([]);
  });

  it("rejects a default or loginUrl on another host", () => {
    expect(validateCookieInstanceBlock(withInst({ instance: { label: "x", default: "https://other.example.com" } }))).toHaveLength(1);
    expect(validateCookieInstanceBlock(withInst({ loginUrl: "https://sso.example.com/login" }))).toHaveLength(1);
    expect(validateCookieInstanceBlock(withInst({ instance: { label: "x", default: "not a url" } }))).toHaveLength(1);
  });

  it("a mismatched instance block is dropped loudly at load; the rest of the manifest stays", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const auth = withInst({
      instance: { label: "x", default: "https://other.example.com" },
      session: { dead: { status: [401] }, refresh: ROTATE },
      reconnect: { steps: [{ goto: "loginUrl" }] },
    });
    stripInvalidRecipe({ name: I, auth });
    expect(auth.instance).toBeUndefined();
    expect(auth.targetDomain).toBe(HOST);
    expect(auth.session!.refresh).toBeDefined();
    expect(auth.reconnect).toBeDefined();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("per-connection instance disabled"));
    const ok = withInst({});
    stripInvalidRecipe({ name: I, auth: ok });
    expect(ok.instance).toBeDefined();
  });
});

describe("ctx.http Set-Cookie absorption", () => {
  it("merges a new value into the stored jar and sends it next time", async () => {
    withAuth(baseAuth);
    fetchMock
      .mockResolvedValueOnce(res(200, "ok", ["grafana_session=new; Path=/; HttpOnly", "grafana_session_expiry=123; Path=/"]))
      .mockResolvedValueOnce(res(200, "ok"));
    const ctx = await createContext(U, I);
    await ctx.http(`https://${HOST}/api/a`);
    expect(await stored()).toEqual(["grafana_session=new", "grafana_session_expiry=123", "pref=dark"]);
    await ctx.http(`https://${HOST}/api/b`);
    expect(cookieSent(fetchMock.mock.calls[1])).toBe("grafana_session=new; pref=dark; grafana_session_expiry=123");
    // A brand new context reads the persisted cookies.
    fetchMock.mockResolvedValueOnce(res(200, "ok"));
    await (await createContext(U, I)).http(`https://${HOST}/api/c`);
    expect(cookieSent(fetchMock.mock.calls[2])).toBe("grafana_session=new; pref=dark; grafana_session_expiry=123");
  });

  it("Max-Age=0 deletes the cookie", async () => {
    withAuth(baseAuth);
    fetchMock.mockResolvedValueOnce(res(200, "ok", ["pref=; Path=/; Max-Age=0"]));
    await (await createContext(U, I)).http(`https://${HOST}/api/a`);
    expect(await stored()).toEqual(["grafana_session=old"]);
  });

  it("a cookie for another domain is ignored", async () => {
    withAuth(baseAuth);
    fetchMock.mockResolvedValueOnce(res(200, "ok", ["evil=1; Domain=example.com; Path=/", "x=1; Domain=other.example.org"]));
    await (await createContext(U, I)).http(`https://${HOST}/api/a`);
    expect(await stored()).toEqual(["grafana_session=old", "pref=dark"]);
  });

  it("no write when nothing changed", async () => {
    withAuth(baseAuth);
    const before = await db.get<{ updated_at: number }>("SELECT updated_at FROM connections WHERE user_id = ?", [U]);
    await db.run("UPDATE connections SET updated_at = 1 WHERE user_id = ?", [U]);
    // Same value, path and expiry as stored: nothing to write.
    fetchMock.mockResolvedValueOnce(res(200, "ok", [`pref=dark; Path=/; Expires=${new Date(9999999999 * 1000).toUTCString()}`]));
    await (await createContext(U, I)).http(`https://${HOST}/api/a`);
    const after = await db.get<{ updated_at: number }>("SELECT updated_at FROM connections WHERE user_id = ?", [U]);
    expect(before).toBeDefined();
    expect(after!.updated_at).toBe(1);
  });
});

describe("ctx.http session.refresh", () => {
  it("401 with the rotate message: one refresh, then the retry succeeds with the new cookie", async () => {
    withAuth(withRefresh);
    await updateReconnectState(U, I, { deadAt: 5 });
    fetchMock
      .mockResolvedValueOnce(res(401, rotateBody))
      .mockResolvedValueOnce(res(200, "{}", ["grafana_session=rotated; Path=/; HttpOnly"]))
      .mockResolvedValueOnce(res(200, "ok"));
    const ctx = await createContext(U, I);
    const out = await ctx.http(`https://${HOST}/api/search`, { method: "POST", body: '{"q":1}' });
    expect(out.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1][0]).toBe(`https://${HOST}/api/user/auth-tokens/rotate`);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: "POST", redirect: "manual" });
    expect(cookieSent(fetchMock.mock.calls[1])).toBe("grafana_session=old; pref=dark");
    expect(cookieSent(fetchMock.mock.calls[2])).toBe("grafana_session=rotated; pref=dark");
    expect(fetchMock.mock.calls[2][1].body).toBe('{"q":1}');
    expect(reconnect).not.toHaveBeenCalled();
    const st = await getReconnectState(U, I);
    expect(st.deadAt).toBeUndefined();
    expect(st.last).toBeUndefined();
    expect(st.recipeAt).toBeUndefined();
  });

  it("not triggered when the body does not match; the dead path runs as before", async () => {
    withAuth(withRefresh);
    fetchMock.mockResolvedValueOnce(res(401, '{"message":"invalid API key"}'));
    const ctx = await createContext(U, I);
    const out = await ctx.http(`https://${HOST}/api/search`);
    expect(out.status).toBe(401);
    expect(await out.text()).toContain("invalid API key");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await getReconnectState(U, I)).deadAt).toBeTypeOf("number");
  });

  it("concurrent calls share one refresh", async () => {
    withAuth(withRefresh);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let rotations = 0;
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith("/rotate")) {
        rotations++;
        await gate;
        return res(200, "{}", ["grafana_session=rotated; Path=/"]);
      }
      const sent = new Headers(init.headers).get("cookie") ?? "";
      return sent.includes("grafana_session=rotated") ? res(200, "ok") : res(401, rotateBody);
    });
    const calls = [1, 2, 3].map(async (i) => (await createContext(U, I)).http(`https://${HOST}/api/${i}`));
    await vi.waitFor(() => expect(rotations).toBe(1));
    // Let the other callers reach the shared refresh before it settles.
    await new Promise((r) => setTimeout(r, 20));
    release();
    const results = await Promise.all(calls);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(rotations).toBe(1);
  });

  it("refresh failure falls back to the dead path, reconnect runs as before", async () => {
    withAuth({ ...withRefresh, reconnect: { steps: [{ goto: "loginUrl" }] } });
    fetchMock
      .mockResolvedValueOnce(res(401, rotateBody))
      .mockResolvedValueOnce(res(401, "no"))
      .mockResolvedValueOnce(res(200, "ok"));
    reconnect.mockImplementation(async () => {
      await storeCookies(U, I, jar([{ name: "grafana_session", value: "relogged" }]));
      return { ok: true };
    });
    const ctx = await createContext(U, I);
    const out = await ctx.http(`https://${HOST}/api/search`);
    expect(out.status).toBe(200);
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(cookieSent(fetchMock.mock.calls[2])).toBe("grafana_session=relogged");
  });

  it("refresh failure without a recipe marks the session dead and returns the original response", async () => {
    withAuth(withRefresh);
    fetchMock.mockResolvedValueOnce(res(401, rotateBody)).mockRejectedValueOnce(new Error("network down"));
    const ctx = await createContext(U, I);
    const out = await ctx.http(`https://${HOST}/api/search`);
    expect(out.status).toBe(401);
    expect(await out.text()).toBe(rotateBody);
    expect((await getReconnectState(U, I)).deadAt).toBeTypeOf("number");
  });

  it("retry still dead after a good refresh goes to the dead path", async () => {
    withAuth(withRefresh);
    fetchMock
      .mockResolvedValueOnce(res(401, rotateBody))
      .mockResolvedValueOnce(res(200, "{}", ["grafana_session=rotated; Path=/"]))
      .mockResolvedValueOnce(res(401, rotateBody));
    const out = await (await createContext(U, I)).http(`https://${HOST}/api/search`);
    expect(out.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect((await getReconnectState(U, I)).deadAt).toBeTypeOf("number");
  });

  it("streamed body: refreshes but does not retry, and does not mark the session dead", async () => {
    withAuth(withRefresh);
    fetchMock
      .mockResolvedValueOnce(res(401, rotateBody))
      .mockResolvedValueOnce(res(200, "{}", ["grafana_session=rotated; Path=/"]));
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("x")); c.close(); } });
    const ctx = await createContext(U, I);
    const out = await ctx.http(`https://${HOST}/api/x`, { method: "POST", body, duplex: "half" } as RequestInit);
    expect(out.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await getReconnectState(U, I)).deadAt).toBeUndefined();
    expect(await stored()).toEqual(["grafana_session=rotated", "pref=dark"]);
  });

  it("plugins without refresh: a 401 goes straight to the dead path", async () => {
    withAuth({ ...baseAuth, session: { dead: { status: [401] } } });
    fetchMock.mockResolvedValueOnce(res(401, rotateBody));
    const out = await (await createContext(U, I)).http(`https://${HOST}/api/search`);
    expect(out.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await getReconnectState(U, I)).deadAt).toBeTypeOf("number");
  });

  it("without `when`, only the full session.dead rule triggers a refresh (redirectTo included)", async () => {
    const session = { dead: { status: [302], redirectTo: "/login" }, refresh: { path: "/api/renew" } };
    const url = `https://${HOST}/api/x`;
    const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });
    expect(await matchesRefresh(redirect("/dashboards"), session, url)).toBe(false);
    expect(await matchesRefresh(redirect("/login?next=x"), session, url)).toBe(true);
    expect(await matchesRefresh(res(401, ""), session, url)).toBe(false);
    // With `when`, its own statuses decide (bodyIncludes optional).
    expect(await matchesRefresh(res(401, "x"), { ...session, refresh: { path: "/r", when: { status: [401] } } }, url)).toBe(true);
  });

  it("a good refresh that does not cure the response holds refreshes for this connection for a while", async () => {
    withAuth(withRefresh);
    fetchMock.mockImplementation(async (u: string) => (u.endsWith("/rotate") ? res(200, "{}") : res(401, rotateBody)));
    const ctx = await createContext(U, I);
    await ctx.http(`https://${HOST}/api/1`);
    const rotations = () => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith("/rotate")).length;
    expect(rotations()).toBe(1);
    await ctx.http(`https://${HOST}/api/2`);
    await ctx.http(`https://${HOST}/api/3`);
    expect(rotations()).toBe(1);
    // After the hold, a refresh is tried again.
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + REFRESH_HOLD_MS + 1);
    await ctx.http(`https://${HOST}/api/4`);
    expect(rotations()).toBe(2);
  });

  it("a failed refresh (non-2xx or thrown) holds refreshes for this connection, then tries again", async () => {
    for (const fail of [() => res(500, "down"), () => Promise.reject(new Error("network down"))]) {
      __resetRefreshState();
      fetchMock.mockReset();
      vi.restoreAllMocks();
      withAuth(withRefresh);
      fetchMock.mockImplementation(async (u: string) => (u.endsWith("/rotate") ? fail() : res(401, rotateBody)));
      const ctx = await createContext(U, I);
      const rotations = () => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith("/rotate")).length;
      expect((await ctx.http(`https://${HOST}/api/1`)).status).toBe(401);
      expect(rotations()).toBe(1);
      // Within the hold: straight to the dead path, no refresh sent.
      expect((await ctx.http(`https://${HOST}/api/2`)).status).toBe(401);
      expect(rotations()).toBe(1);
      expect((await getReconnectState(U, I)).deadAt).toBeTypeOf("number");
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + REFRESH_HOLD_MS + 1);
      await ctx.http(`https://${HOST}/api/3`);
      expect(rotations()).toBe(2);
    }
  });

  it("the refresh request carries a timeout signal", async () => {
    withAuth(withRefresh);
    fetchMock
      .mockResolvedValueOnce(res(401, rotateBody))
      .mockResolvedValueOnce(res(200, "{}", ["grafana_session=rotated; Path=/"]))
      .mockResolvedValueOnce(res(200, "ok"));
    await (await createContext(U, I)).http(`https://${HOST}/api/search`);
    expect(fetchMock.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal);
  });

  it("a call without a selection and one naming the same row by id share one flight", async () => {
    const row = await db.get<{ id: number }>("SELECT id FROM connections WHERE user_id = ?", [U]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let rotations = 0;
    fetchMock.mockImplementation(async () => {
      rotations++;
      await gate;
      return res(200, "{}");
    });
    const t = { userId: U, integration: I, session: withRefresh.session, origin: `https://${HOST}`, allowed: [HOST] };
    const a = refreshCookieSession(t);
    const b = refreshCookieSession({ ...t, sel: { connectionId: row!.id } });
    await vi.waitFor(() => expect(rotations).toBe(1));
    await new Promise((r) => setTimeout(r, 10));
    release();
    expect(await Promise.all([a, b])).toEqual([true, true]);
    expect(rotations).toBe(1);
  });
});
