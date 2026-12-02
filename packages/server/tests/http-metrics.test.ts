import { describe, it, expect, beforeEach, vi } from "vitest";
import { metricsRegistry } from "../src/telemetry/metrics";
import { recordHttpRequest } from "../src/telemetry/http-metrics";
import { registry } from "../src/plugins/registry";

const req = (route: string, params: Record<string, string> = {}) =>
  ({ method: "GET", routeOptions: { url: route }, params }) as any;

async function sample(name: string, labels: Record<string, string>) {
  const m = await metricsRegistry.getSingleMetricAsString(name);
  return m.split("\n").filter((l) => Object.entries(labels).every(([k, v]) => l.includes(`${k}="${v}"`)));
}

beforeEach(() => {
  metricsRegistry.resetMetrics();
  vi.spyOn(registry, "getIntegration").mockImplementation((n: string) => (n === "acme" ? ({ name: "acme" } as any) : undefined));
});

describe("workbench_http_requests_total integration label", () => {
  it("carries a registered integration name on /c/:integration/* routes", async () => {
    recordHttpRequest(req("/c/:integration/*", { integration: "acme" }), 200, 0.01);
    expect(await sample("workbench_http_requests_total", { route: "/c/:integration/*", integration: "acme" })).toHaveLength(1);
  });

  it("collapses unregistered names to unknown so callers cannot mint label values", async () => {
    recordHttpRequest(req("/c/:integration/*", { integration: "evil-1" }), 403, 0.01);
    recordHttpRequest(req("/c/:integration/*", { integration: "evil-2" }), 403, 0.01);
    const lines = await sample("workbench_http_requests_total", { route: "/c/:integration/*" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('integration="unknown"');
    expect(lines[0]).not.toContain("evil");
  });

  it("is the empty string on every other route, for both metrics", async () => {
    recordHttpRequest(req("/api/things/:id", { id: "7" }), 200, 0.01);
    recordHttpRequest(req("unmatched"), 404, 0.01);
    const c = await sample("workbench_http_requests_total", { integration: "" });
    expect(c).toHaveLength(2);
    const h = await sample("workbench_http_request_duration_seconds", { integration: "", route: "unmatched" });
    expect(h.length).toBeGreaterThan(0);
  });
});
