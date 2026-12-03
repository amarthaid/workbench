import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { CookieConfig } from "@a-workbench/shared";
import {
  resolveCookieAuth,
  instanceUrlFromConfig,
  connectionOrigin,
  validateCookieInstance,
  __deps,
} from "../src/auth/cookie-instance";
import { resetSettingsForTest, setSettingsForTest } from "../src/settings/instance-settings";

const base: CookieConfig = {
  type: "cookie",
  loginUrl: "https://grafana.example.com/login?next=%2F",
  targetDomain: "grafana.example.com",
  cookieDomains: ["grafana.example.com"],
  session: { probe: { path: "/api/user", alive: [200] }, dead: { status: [401] } },
  reconnect: {
    allowHosts: ["accounts.idp.example"],
    steps: [
      { goto: "loginUrl" },
      { goto: "https://grafana.example.com/login/generic_oauth" },
      { goto: "/login/sso" },
      { goto: "https://accounts.idp.example/signin" },
      { waitUrl: "https://grafana.example.com/" },
      { waitUrl: "/d/" },
      { click: "#go" },
    ],
  },
};
const withInstance: CookieConfig = {
  ...base,
  instance: { label: "Grafana URL", placeholder: "https://grafana.example.com", default: "https://grafana.example.com" },
};

describe("resolveCookieAuth", () => {
  it("returns the manifest auth unchanged without an instance block (back-compat)", () => {
    expect(resolveCookieAuth(base, "https://uat.example.org")).toBe(base);
  });

  it("returns the manifest auth unchanged when the connection has no instance URL", () => {
    expect(resolveCookieAuth(withInstance, undefined)).toBe(withInstance);
    expect(resolveCookieAuth(withInstance, null)).toBe(withInstance);
  });

  it("swaps host, cookie domains and default-host URLs for the instance origin", () => {
    const eff = resolveCookieAuth(withInstance, "https://uat-grafana.example.org");
    expect(eff.targetDomain).toBe("uat-grafana.example.org");
    expect(eff.cookieDomains).toEqual(["uat-grafana.example.org"]);
    expect(eff.loginUrl).toBe("https://uat-grafana.example.org/login?next=%2F");
    expect(eff.reconnect!.steps).toEqual([
      { goto: "loginUrl" },
      { goto: "https://uat-grafana.example.org/login/generic_oauth" },
      { goto: "https://uat-grafana.example.org/login/sso" },
      // The identity provider is another host: left alone, and still allowed.
      { goto: "https://accounts.idp.example/signin" },
      { waitUrl: "https://uat-grafana.example.org/" },
      { waitUrl: "https://uat-grafana.example.org/d/" },
      { click: "#go" },
    ]);
    expect(eff.reconnect!.allowHosts).toEqual(["accounts.idp.example"]);
    expect(eff.session).toEqual(base.session);
    // The manifest object is never mutated.
    expect(withInstance.targetDomain).toBe("grafana.example.com");
  });

  it("keeps a non-default port in the origin", () => {
    const eff = resolveCookieAuth(withInstance, "https://grafana.acme.example:8443");
    expect(eff.loginUrl).toBe("https://grafana.acme.example:8443/login?next=%2F");
    expect(eff.targetDomain).toBe("grafana.acme.example");
  });

  it("ignores a stored instance URL that does not normalize (defensive)", () => {
    expect(resolveCookieAuth(withInstance, "http://grafana.example.org")).toBe(withInstance);
  });
});

describe("instanceUrlFromConfig / connectionOrigin", () => {
  it("reads instanceUrl from JSON text or an object, tolerating junk", () => {
    expect(instanceUrlFromConfig('{"instanceUrl":"https://a.example","reconnect":{}}')).toBe("https://a.example");
    expect(instanceUrlFromConfig({ instanceUrl: "https://b.example" })).toBe("https://b.example");
    expect(instanceUrlFromConfig("not json")).toBeUndefined();
    expect(instanceUrlFromConfig(null)).toBeUndefined();
  });

  it("is the instance origin, else the manifest host", () => {
    expect(connectionOrigin(withInstance, '{"instanceUrl":"https://uat.example.org"}')).toBe("https://uat.example.org");
    expect(connectionOrigin(withInstance, null)).toBe("https://grafana.example.com");
    expect(connectionOrigin(base, '{"instanceUrl":"https://uat.example.org"}')).toBe("https://grafana.example.com");
  });
});

describe("validateCookieInstance", () => {
  const ENV = "GRAFANA_ALLOWED_INSTANCES";
  const realBlocked = __deps.isBlockedRequest;
  beforeEach(() => {
    delete process.env[ENV];
    __deps.isBlockedRequest = async () => false;
    resetSettingsForTest();
  });
  afterEach(() => {
    delete process.env[ENV];
    __deps.isBlockedRequest = realBlocked;
    resetSettingsForTest();
  });

  it("rejects plain http, userinfo and private or loopback literals", async () => {
    for (const raw of [
      "http://grafana.example.org",
      "https://user:pw@grafana.example.org",
      "https://10.0.0.5",
      "https://169.254.169.254",
      "https://localhost:3000",
      "not a url",
    ]) {
      const r = await validateCookieInstance("grafana", withInstance, raw);
      expect(r.ok, raw).toBe(false);
    }
  });

  it("allowlist unset: any public https origin, normalized to its origin", async () => {
    expect(await validateCookieInstance("grafana", withInstance, " https://uat.example.org/some/path?q=1 ")).toEqual({
      ok: true,
      origin: "https://uat.example.org",
    });
  });

  it("blank input means the manifest default", async () => {
    expect(await validateCookieInstance("grafana", withInstance, "")).toEqual({ ok: true, origin: "https://grafana.example.com" });
  });

  it("allowlist set: only listed origins and the default", async () => {
    process.env[ENV] = "https://uat.example.org, https://payments.example.org";
    expect((await validateCookieInstance("grafana", withInstance, "https://uat.example.org")).ok).toBe(true);
    expect((await validateCookieInstance("grafana", withInstance, "https://grafana.example.com")).ok).toBe(true);
    const r = await validateCookieInstance("grafana", withInstance, "https://other.example.org");
    expect(r).toEqual({ ok: false, error: expect.stringContaining("GRAFANA_ALLOWED_INSTANCES") });
  });

  it("refuses a host the browser blocklist refuses", async () => {
    setSettingsForTest({ browser_blocked_domains: ["blocked.example"] });
    const r = await validateCookieInstance("grafana", withInstance, "https://grafana.blocked.example");
    expect(r.ok).toBe(false);
  });

  it("refuses a host the agent network guard refuses (internal name, resolves to loopback)", async () => {
    __deps.isBlockedRequest = async (u) => u.startsWith("https://sneaky.example.org");
    expect((await validateCookieInstance("grafana", withInstance, "https://sneaky.example.org")).ok).toBe(false);
    expect((await validateCookieInstance("grafana", withInstance, "https://fine.example.org")).ok).toBe(true);
  });

  it("an integration without instance support takes no instance URL", async () => {
    expect((await validateCookieInstance("grafana", base, "https://uat.example.org")).ok).toBe(false);
  });
});
