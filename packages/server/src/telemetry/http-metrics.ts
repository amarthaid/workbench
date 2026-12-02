import type { FastifyRequest } from "fastify";
import { registry } from "../plugins/registry";
import { httpRequestsTotal, httpRequestDuration } from "./metrics";

const PROXY_ROUTE = "/c/:integration/*";

/**
 * The `integration` label: the integration name on the curl proxy route, only
 * when it is registered (the caller controls the path segment, so anything
 * else would mint unbounded label values), `unknown` otherwise, and "" on
 * every other route.
 */
export function integrationLabel(route: string, params: unknown): string {
  if (route !== PROXY_ROUTE) return "";
  const name = (params as { integration?: unknown } | null | undefined)?.integration;
  return typeof name === "string" && registry.getIntegration(name) ? name : "unknown";
}

export function recordHttpRequest(request: FastifyRequest, statusCode: number, seconds: number): void {
  // An unmatched request has no pattern, and its raw URL must not stand in:
  // every id would become its own label, and a path can carry a credential.
  const route = request.routeOptions?.url ?? "unmatched";
  if (route === "/metrics") return;
  const labels = {
    method: request.method,
    route,
    status: String(statusCode),
    integration: integrationLabel(route, request.params),
  };
  httpRequestsTotal.inc(labels);
  httpRequestDuration.observe(labels, seconds);
}
