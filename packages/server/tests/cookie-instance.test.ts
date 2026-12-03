import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { CookieConfig } from "@a-workbench/shared";
import {
  resolveCookieAuth,
  instanceUrlFromConfig,
  connectionOrigin,
  validateCookieInstance,
  cookieOrigin,
  instanceRequestError,
  __deps,
} from "../src/auth/cookie-instance";
import { isPrivateAddress, isPrivateHost } from "../src/auth/instance-url";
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

  it("keeps a non-default port: the instance's, the default instance's, or the loginUrl's", () => {
    expect(connectionOrigin(withInstance, '{"instanceUrl":"https://uat.example.org:8443/x"}')).toBe("https://uat.example.org:8443");
    expect(cookieOrigin({ ...withInstance, instance: { label: "u", default: "https://grafana.example.com:8443" } })).toBe(
      "https://grafana.example.com:8443"
    );
    expect(cookieOrigin({ ...base, loginUrl: "https://grafana.example.com:9443/login" })).toBe("https://grafana.example.com:9443");
    // A loginUrl on another host (an IdP) says nothing about the app's port.
    expect(cookieOrigin({ ...base, loginUrl: "https://accounts.idp.example/login" })).toBe("https://grafana.example.com");
  });
});

describe("isPrivateAddress / isPrivateHost", () => {
  it("classifies every non-public range, including CGNAT, NAT64 and mapped forms", () => {
    const priv = [
      "0.1.2.3",
      "10.1.2.3",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.168.1.1",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:10.0.0.1",
      "::ffff:a9fe:a9fe",
      "64:ff9b::a00:1",
      "64:ff9b::6440:1",
      "64:ff9b:1::1",
      "2002:a00:1::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
    ];
    for (const ip of priv) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "100.128.0.1", "93.184.215.14", "::ffff:8.8.8.8", "64:ff9b::808:808", "2606:4700::1111"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it("isPrivateHost judges bracketed and dotted literals the same way", () => {
    for (const h of ["[::1]", "[fd00::1]", "[64:ff9b::a00:1]", "100.64.1.1", "localhost", "a.localhost"]) {
      expect(isPrivateHost(h), h).toBe(true);
    }
    expect(isPrivateHost("grafana.example.com")).toBe(false);
  });
});

describe("validateCookieInstance", () => {
  const ENV = "GRAFANA_ALLOWED_INSTANCES";
  const realBlocked = __deps.isBlockedRequest;
  const realLookup = __deps.lookupAll;
  const dns = new Map<string, string[]>();
  beforeEach(() => {
    delete process.env[ENV];
    __deps.isBlockedRequest = async () => false;
    dns.clear();
    __deps.lookupAll = async (host) => {
      const a = dns.get(host);
      if (a) return a;
      if (host.endsWith(".example.org") || host.endsWith(".example.com")) return ["93.184.215.14"];
      throw Object.assign(new Error("nx"), { code: "ENOTFOUND" });
    };
    resetSettingsForTest();
  });
  afterEach(() => {
    delete process.env[ENV];
    __deps.isBlockedRequest = realBlocked;
    __deps.lookupAll = realLookup;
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
      vouched: false,
    });
  });

  it("blank input means the manifest default", async () => {
    expect(await validateCookieInstance("grafana", withInstance, "")).toEqual({ ok: true, origin: "https://grafana.example.com", vouched: true });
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

  it("refuses a name when any address it resolves to is private (each range), or when it does not resolve", async () => {
    for (const addr of ["10.0.0.5", "100.64.3.4", "127.0.0.1", "169.254.169.254", "fd00::5", "fe80::1", "64:ff9b::a00:5", "::ffff:192.168.0.1", "::", "224.0.0.5"]) {
      dns.set("mixed.example.org", ["93.184.215.14", addr]);
      const r = await validateCookieInstance("grafana", withInstance, "https://mixed.example.org");
      expect(r.ok, addr).toBe(false);
      if (!r.ok) expect(r.error).toContain("_ALLOWED_INSTANCES");
    }
    expect((await validateCookieInstance("grafana", withInstance, "https://nowhere.invalid")).ok).toBe(false);
  });

  it("an allowlisted origin (or the default) skips the private-address check: the way to use an internal instance", async () => {
    dns.set("grafana.internal-net.example.org", ["10.20.30.40"]);
    dns.set("grafana.example.com", ["10.0.0.1"]);
    expect((await validateCookieInstance("grafana", withInstance, "https://grafana.internal-net.example.org")).ok).toBe(false);
    expect((await validateCookieInstance("grafana", withInstance, "https://grafana.example.com")).ok).toBe(true);
    process.env[ENV] = "https://grafana.internal-net.example.org";
    expect(await validateCookieInstance("grafana", withInstance, "https://grafana.internal-net.example.org")).toEqual({
      ok: true,
      origin: "https://grafana.internal-net.example.org",
      vouched: true,
    });
  });

  it("the error for a bad shape no longer promises any public origin and names the allowlist", async () => {
    const r = await validateCookieInstance("grafana", withInstance, "https://10.0.0.5");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).not.toContain("public https origin");
      expect(r.error).toContain("GRAFANA_ALLOWED_INSTANCES");
    }
  });

  it("instanceRequestError re-applies the checks to a stored instance before a request", async () => {
    // No instance stored, or no instance support: the manifest host, nothing to check.
    expect(await instanceRequestError("grafana", withInstance, undefined)).toBeNull();
    expect(await instanceRequestError("grafana", base, "https://uat.example.org")).toBeNull();
    expect(await instanceRequestError("grafana", withInstance, "https://uat.example.org")).toBeNull();
    // An allowlist set later refuses rows stored before it.
    process.env[ENV] = "https://payments.example.org";
    expect(await instanceRequestError("grafana", withInstance, "https://uat.example.org")).toContain("GRAFANA_ALLOWED_INSTANCES");
    delete process.env[ENV];
    // So does a later blocklist entry.
    setSettingsForTest({ browser_blocked_domains: ["example.org"] });
    expect(await instanceRequestError("grafana", withInstance, "https://uat.example.org")).toContain("blocked");
    resetSettingsForTest();
    // A name that now resolves privately (rebinding at rest) is refused.
    dns.set("uat.example.org", ["100.64.0.9"]);
    expect(await instanceRequestError("grafana", withInstance, "https://uat.example.org")).toContain("private");
  });

  it("an integration without instance support takes no instance URL", async () => {
    expect((await validateCookieInstance("grafana", base, "https://uat.example.org")).ok).toBe(false);
  });
});
