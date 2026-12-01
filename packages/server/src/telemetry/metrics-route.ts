import crypto from "crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { config } from "../config";
import { metricsRegistry } from "./metrics";

/**
 * GET /metrics. Closed unless a scrape credential is configured
 * (config.METRICS_TOKEN): this page carries Prometheus process/app metrics,
 * including the full internal route table (every matched route pattern,
 * even ones absent from the public SPA bundle) and per-integration
 * tool-execution counters — previously served to anyone with no
 * authentication at all.
 *
 * 404 rather than 401 on every failure path (missing token, wrong token, or
 * the deployment never configuring one at all): an anonymous caller learns
 * nothing about whether the route exists or why it failed.
 */
export function registerMetricsRoute(app: FastifyInstance): void {
  app.get("/metrics", async (request, reply) => {
    if (!config.METRICS_TOKEN) return reply.status(404).send();
    const header = String(request.headers.authorization ?? "");
    const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
    const a = Buffer.from(presented);
    const b = Buffer.from(config.METRICS_TOKEN);
    if (a.length === 0 || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return reply.status(404).send();
    }
    reply.header("Content-Type", metricsRegistry.contentType);
    return metricsRegistry.metrics();
  });
}

/**
 * The internal metrics app: GET /metrics and nothing else, no credential. It
 * exists on its own port (METRICS_PORT) that is never routed from outside, so
 * reachability is the access control. Every other path, including the request
 * for the app's own routes, is a bare 404.
 */
export function buildMetricsApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  app.get("/metrics", async (_request, reply) => {
    reply.header("Content-Type", metricsRegistry.contentType);
    return metricsRegistry.metrics();
  });
  app.setNotFoundHandler((_request, reply) => reply.status(404).send());
  return app;
}

/**
 * Start the internal listener when METRICS_PORT is set. A bad value or a port
 * equal to the main one is logged and skipped: the server must still start, and
 * /metrics on the main port keeps its token rule.
 */
export async function startMetricsListener(): Promise<FastifyInstance | null> {
  if (!config.METRICS_PORT) return null;
  const port = parseInt(config.METRICS_PORT, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || String(port) === String(config.PORT)) {
    console.error(`[metrics] METRICS_PORT=${config.METRICS_PORT} is not usable (must be 1-65535 and differ from PORT); internal listener not started`);
    return null;
  }
  const app = buildMetricsApp();
  try {
    await app.listen({ port, host: config.METRICS_HOST });
  } catch (err) {
    console.error(`[metrics] could not listen on ${config.METRICS_HOST}:${port}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  console.log(`[metrics] internal listener on ${config.METRICS_HOST}:${port}`);
  return app;
}
