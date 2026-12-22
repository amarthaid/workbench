import Fastify from "fastify";
import { config } from "./config";
import { registerMcpRoute } from "./mcp/route";
import { registerApiRoutes } from "./api/routes";
import { registerAdminRoutes } from "./api/admin-routes";
import { registerOAuthRoutes } from "./api/oauth-routes";
import { registerOAuthRedirectRoute } from "./api/oauth-redirect";
import { registerPortal } from "./portal";
import { registerRobots } from "./robots";
import { registerJotRoutes } from "./jots/routes";
import { registerSpaceRoutes } from "./spaces/routes";
import { registerSpaceApiRoutes } from "./spaces/api";
import { registerApprovalRoutes } from "./approvals/routes";
import { backfillDelegatedConsents } from "./spaces/approvals";
import { backfillDelegationPins, wireAccountPauses } from "./spaces/pins";
import { registerCurlProxy } from "./api/curl-proxy";
import { registerRestRoutes } from "./api/rest-routes";
import { registerWorkspaceRoutes } from "./workspace/routes";
import { registerAudioRoutes } from "./audio/routes";
import { initBrowserAudio } from "./audio/manager";
import { loggerOptions } from "./telemetry/logger";
import { shutdownAllPulse } from "./audio/pulse";
import { registerVaultRoutes } from "./vault/routes";
import { startRecentReaper } from "./vault/recent";
import { startAppScheduler, startSchedulerWatch } from "./scheduler";
import type { Scheduler } from "./scheduler/runner";
import type { AuditConsumer } from "./audit/consumer";
import { loadPlugins } from "./plugins/loader";
import { registry } from "./plugins/registry";
import { isIntegrationDisabled, loadSettings, startSettingsPoll } from "./settings/instance-settings";
import { migrateCustomAppsPolicy } from "./permissions/custom-apps-migration";
import { startBrowserReaper, closeAllBrowserSessions, startReleaseWatcher, stopReleaseWatcher } from "./auth/browser-session";
import { registerCdpBridgeRoutes, startChannelReaper } from "./auth/cdp-bridge";
import { isBrowserBusy } from "./auth/browser-busy";
import { profilesBaseDir, thisLeaseName, leaseIntervalMs } from "./auth/profile-chromium";
import { startHostLease, type HostLease } from "./auth/profile-lease";
import cluster from "node:cluster";
import { availableParallelism } from "node:os";
import { db } from "./db.js";
import { closeRoomBus } from "./spaces/rooms/bus";
import "./telemetry/tracing";
import { recordHttpRequest } from "./telemetry/http-metrics";
import { browserHostLeaseFailures } from "./telemetry/metrics";
import { registerMetricsRoute, startMetricsListener } from "./telemetry/metrics-route";
import { flushAuditDestinations, startConfiguredAuditConsumer } from "./audit/destinations";
import { flushNotifications, logNotificationsStatusOnce } from "./notifications";
import { installAuditContext } from "./audit/context";
import { trustProxyOption } from "./trust-proxy";
import { buildShutdownSteps, createSignalHandler, drainWorkers, isDraining, primaryExitCode, runShutdown } from "./shutdown";
import type { FastifyInstance } from "fastify";

// Set once the app exists, so a SIGTERM can drain it. A signal before then
// has no HTTP to drain.
let liveApp: FastifyInstance | null = null;
let appScheduler: Scheduler | null = null;
let auditConsumer: AuditConsumer | null = null;
// This process's liveness lease on the shared profiles volume. Other hosts
// read it to tell a live chromium lock from a dead one; see
// auth/profile-lease.ts.
let hostLease: HostLease | null = null;

async function main() {
  const app = Fastify({
    logger: loggerOptions,
    ...trustProxyOption(config.TRUST_PROXY),
  });
  // Before any route: every handler runs with its request's audit context.
  installAuditContext(app);
  if (config.CLIENT_IP_HEADER && config.TRUST_PROXY === undefined) {
    app.log.warn(
      `CLIENT_IP_HEADER=${config.CLIENT_IP_HEADER} is ignored: set TRUST_PROXY to the proxies allowed to send it`
    );
  }

  const { initDb } = await import("./db.js");
  await initDb();
  // Custom apps moved from an instance policy to a per-user permission. Once,
  // arbitrated by a marker row, so it is safe on every worker and replica.
  await migrateCustomAppsPolicy();
  // Load instance settings before any request can be served, and keep them fresh
  // against changes made through other workers or pods.
  await loadSettings();
  registry.setDisabledPredicate(isIntegrationDisabled);
  startSettingsPoll();
  await loadPlugins();
  // Delegated consents given before approval modes existed: record what they approved.
  try {
    await backfillDelegatedConsents();
  } catch (e) {
    console.error(`[spaces] consent backfill failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Multiple accounts: pause delegated Spaces on an unverifiable reconnect, and
  // pin delegation that predates the pin. Both are no-ops with the flag off.
  wireAccountPauses();
  try {
    await backfillDelegationPins();
  } catch (e) {
    console.error(`[spaces] delegation pin backfill failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  await registerApiRoutes(app);
  await registerAdminRoutes(app);
  await registerOAuthRoutes(app);
  await registerOAuthRedirectRoute(app);
  startBrowserReaper();
  startChannelReaper();
  // Before the first spawn can happen: a lock this process writes must never
  // be read by another host as belonging to a dead one.
  if (!isDraining()) {
    hostLease = startHostLease({
      baseDir: profilesBaseDir(),
      name: thisLeaseName(),
      intervalMs: leaseIntervalMs(),
      onFailures: (n) => browserHostLeaseFailures.set(n),
    });
    startReleaseWatcher({ isBusy: isBrowserBusy });
  }

  // HTTP metrics — track every request except /metrics itself.
  app.addHook("onRequest", async (request) => {
    (request as { _metricStart?: number })._metricStart = Date.now();
  });
  app.addHook("onResponse", async (request, reply) => {
    const start = (request as { _metricStart?: number })._metricStart;
    if (!start) return;
    recordHttpRequest(request, reply.statusCode, (Date.now() - start) / 1000);
  });

  registerMetricsRoute(app);

  // Live-view CDP bridge: REST + SSE, no WebSocket upgrade anywhere in the
  // browser-facing path. See auth/cdp-bridge.ts.
  registerCdpBridgeRoutes(app);
  registerMcpRoute(app);

  // Plain-REST twin of /mcp — same credentials and same execution engine,
  // without JSON-RPC framing or the MCP result cap.
  await registerRestRoutes(app);

  await registerCurlProxy(app);
  await registerWorkspaceRoutes(app);
  await registerAudioRoutes(app);
  if (config.BROWSER_AUDIO_ENABLED) initBrowserAudio();
  await registerVaultRoutes(app);
  await registerJotRoutes(app);
  // Spaces: the server owns only /s/_sdk/*, /s/upload/:token and
  // /s/:name/app/:sig/*; /s/:name itself falls through to the portal SPA.
  await registerSpaceRoutes(app);
  await registerSpaceApiRoutes(app);
  await registerApprovalRoutes(app);
  logNotificationsStatusOnce();
  startRecentReaper();
  // Expiry sweeps. In the default mode the worker process runs them and this
  // one only complains if nobody does.
  if (config.SCHEDULER_MODE === "inline") appScheduler = startAppScheduler();
  else startSchedulerWatch();
  // The audit writer, when it was asked to run here and not in the worker.
  if (config.AUDIT_CONSUMER_MODE === "inline") auditConsumer = startConfiguredAuditConsumer();

  registerRobots(app);

  // Serve the built portal (static + SPA fallback). Registered last so API,
  // MCP, and the CDP bridge routes take precedence and the SPA fallback only
  // catches genuine client-route 404s.
  await registerPortal(app);

  // A SIGTERM during boot: do not start listening on a process that is leaving.
  if (isDraining()) return;
  liveApp = app;
  await app.listen({ port: parseInt(config.PORT), host: "0.0.0.0" });
  console.log(`Server running on port ${config.PORT}`);
  await startMetricsListener();
}

if (config.CLUSTER_ENABLED) {
  const numWorkers = availableParallelism();
  if (cluster.isPrimary) {
    console.log(`[cluster] primary ${process.pid} — forking ${numWorkers} workers`);
    for (let i = 0; i < numWorkers; i++) cluster.fork();
    let stopping = false;
    cluster.on("exit", (worker, code) => {
      if (stopping) return;
      console.warn(`[cluster] worker ${worker.process.pid} exited (code=${code}), restarting`);
      cluster.fork();
    });
    // The pod's SIGTERM reaches the primary only. Pass it on and wait: a
    // worker whose primary exits first is disconnected and dies on the spot,
    // with no graceful shutdown and its chromium SIGKILLed.
    const workersNow = () => Object.values(cluster.workers ?? {}).filter((w) => w !== undefined);
    const onSignal = createSignalHandler({
      onFirst: (signal) => {
        stopping = true;
        console.log(`[cluster] ${signal} received, stopping workers`);
        // Workers bound themselves by SHUTDOWN_TIMEOUT_MS; a little slack for their exit.
        void drainWorkers(workersNow(), signal, config.SHUTDOWN_TIMEOUT_MS + 2000).then((r) => {
          if (r.killed) console.warn(`[cluster] ${r.killed} worker(s) killed after the shutdown deadline`);
          if (r.failed) console.warn(`[cluster] ${r.failed} worker(s) did not shut down cleanly`);
          process.exit(primaryExitCode(r));
        });
      },
      onForce: (signal) => {
        console.warn(`[cluster] second ${signal}, killing workers now`);
        for (const w of workersNow()) { try { w.process.kill("SIGKILL"); } catch { /* gone */ } }
        process.exit(1);
      },
    });
    process.on("SIGTERM", () => onSignal("SIGTERM"));
    process.on("SIGINT", () => onSignal("SIGINT"));
  } else {
    registerShutdown();
    main().catch(console.error);
  }
} else {
  registerShutdown();
  main().catch(console.error);
}

function registerShutdown() {
  // `on` not `once`, through a handler that ignores a repeat within a second:
  // Ctrl-C reaches the cluster primary and its workers, and the primary then
  // forwards it, so one key press can arrive twice and must not fall through
  // to the default handler and kill the process mid-drain. A second signal
  // after that is someone asking again (Ctrl-C twice in dev): exit now.
  const onSignal = createSignalHandler({
    onFirst: (signal) => {
      const budget = config.SHUTDOWN_TIMEOUT_MS;
      console.log(`[shutdown] ${signal} received, draining (deadline ${budget}ms)`);
      stopReleaseWatcher();
      void appScheduler?.stop();
      void auditConsumer?.stop();
      void runShutdown(
        buildShutdownSteps(
          {
            app: () => liveApp,
            closeBrowsers: closeAllBrowserSessions,
            stopLease: async () => { await hostLease?.stop(); },
            stopPulse: shutdownAllPulse,
            flushAudit: (ms, o) =>
              Promise.all([flushAuditDestinations(ms, o), o.final ? flushNotifications(ms) : undefined]),
            // The room bus's Redis connections go with the database: room
            // streams were already ended with the other long-lived responses.
            closeDb: async () => { await closeRoomBus(); await db.close(); },
          },
          budget
        ),
        { deadlineMs: budget, exit: (code) => process.exit(code) }
      );
    },
    onForce: (signal) => {
      console.warn(`[shutdown] second ${signal}, exiting now`);
      process.exit(1);
    },
  });
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT",  () => onSignal("SIGINT"));
  // A crash must not leave PulseAudio daemons behind. 'exit' handlers run
  // synchronously: shutdownAllPulse sends the kills before its first await.
  process.once("exit", () => { void shutdownAllPulse(); });
}
