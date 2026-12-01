import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify from "fastify";

// METRICS_TOKEN varies per test, so config is (re)mocked with vi.doMock and
// the route module reimported fresh each time rather than vi.mock'd once at
// the top (config is read once, at module-eval time, by metrics-route.ts).
async function buildApp(metricsToken: string | undefined) {
  vi.resetModules();
  vi.doMock("../src/config", () => ({
    config: { METRICS_TOKEN: metricsToken },
  }));
  const { registerMetricsRoute } = await import("../src/telemetry/metrics-route");
  const app = Fastify();
  registerMetricsRoute(app);
  await app.ready();
  return app;
}

describe("GET /metrics", () => {
  afterEach(() => {
    vi.doUnmock("../src/config");
  });

  it("404s with no Authorization header when no token is configured (closed by default)", async () => {
    const app = await buildApp(undefined);
    const res = await app.inject({ method: "GET", url: "/metrics" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("404s an unauthenticated request even when a token is configured", async () => {
    const app = await buildApp("scrape-secret");
    const res = await app.inject({ method: "GET", url: "/metrics" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("404s the wrong token", async () => {
    const app = await buildApp("scrape-secret");
    const res = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: "Bearer wrong" },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("serves metrics for the correct bearer token", async () => {
    const app = await buildApp("scrape-secret");
    const res = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: "Bearer scrape-secret" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/plain/);
    await app.close();
  });
});

describe("internal metrics listener (METRICS_PORT)", () => {
  afterEach(() => {
    vi.doUnmock("../src/config");
  });

  async function load(cfg: Record<string, unknown>) {
    vi.resetModules();
    vi.doMock("../src/config", () => ({ config: { PORT: "3000", METRICS_HOST: "127.0.0.1", ...cfg } }));
    return import("../src/telemetry/metrics-route");
  }

  async function freePort(): Promise<number> {
    const net = await import("node:net");
    return new Promise((resolve) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const port = (s.address() as { port: number }).port;
        s.close(() => resolve(port));
      });
    });
  }

  it("serves /metrics without a credential and 404s every other path", async () => {
    const { buildMetricsApp } = await load({});
    const app = buildMetricsApp();
    const ok = await app.inject({ method: "GET", url: "/metrics" });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toContain("text/plain");
    for (const url of ["/", "/api/auth/me", "/mcp", "/metrics/extra"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(404);
    }
    await app.close();
  });

  it("starts nothing when METRICS_PORT is unset", async () => {
    const { startMetricsListener } = await load({});
    expect(await startMetricsListener()).toBeNull();
  });

  it("refuses a port equal to the main port or out of range, and still returns", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const bad of ["3000", "0", "70000"]) {
      const { startMetricsListener } = await load({ METRICS_PORT: bad });
      expect(await startMetricsListener()).toBeNull();
    }
    expect(err).toHaveBeenCalledTimes(3);
    err.mockRestore();
  });

  it("listens on the configured port and answers a scrape", async () => {
    const port = await freePort();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { startMetricsListener } = await load({ METRICS_PORT: String(port) });
    const app = await startMetricsListener();
    expect(app).not.toBeNull();
    const res = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("# HELP");
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(404);
    await app!.close();
    log.mockRestore();
  });

  it("does not stop startup when the port is already taken", async () => {
    const port = await freePort();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await (await load({ METRICS_PORT: String(port) })).startMetricsListener();
    const second = await (await load({ METRICS_PORT: String(port) })).startMetricsListener();
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    await first!.close();
    log.mockRestore();
    err.mockRestore();
  });
});
