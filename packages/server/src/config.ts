import { z } from "zod";
import { isValidUserAgent, USER_AGENT_MAX_LENGTH, USER_AGENT_OFF } from "./auth/browser-identity";

// Comma-separated allowlist of admin emails. Trimmed and lowercased once here so
// every comparison elsewhere is a plain `includes`. Empty entries are dropped:
// ADMIN_EMAILS="," must not produce an entry that matches a user with no email.
export function parseAdminEmails(raw: string): string[] {
  return raw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length > 0);
}

// PostgreSQL is the only database. Outside tests there is no default.
const databaseUrl = z
  .string({ message: "DATABASE_URL is required (postgres://user:pass@host:5432/db)" })
  .refine((v) => v.startsWith("postgres://") || v.startsWith("postgresql://"), {
    message: "DATABASE_URL must be a postgres:// or postgresql:// URL",
  });
// Only so a test can parse a partial environment; the suite's real database is
// set by vitest.config.ts.
const TEST_DATABASE_URL = "postgres://postgres:postgres@127.0.0.1:5432/workbench_test";

export const configSchema = z.object({
  PORT: z.string().default("3000"),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  ENCRYPTION_KEY: z.string().length(64).default(
    process.env.NODE_ENV === "test"
      ? "0000000000000000000000000000000000000000000000000000000000000000"
      : ""
  ),
  // PostgreSQL is the only database. No default: a server that boots against
  // the wrong database is worse than one that refuses to boot.
  DATABASE_URL: process.env.NODE_ENV === "test" ? databaseUrl.default(TEST_DATABASE_URL) : databaseUrl,
  // Where files live on disk: browser profiles, jots, Spaces. Each has its own
  // override (BROWSER_PROFILES_DIR, JOTS_DIR, SPACES_DIR); this is their parent.
  DATA_DIR: z.string().default("./data"),
  PLUGINS_DIR: z.string().default("./plugins"),
  // Where the scheduler (expiry sweeps, src/scheduler) runs. `worker`: only in
  // the worker process (`npm run worker`), the web processes run none.
  // `inline`: in the web processes too, for a deployment without a worker.
  // Either way a job fires once per interval for the whole deployment.
  SCHEDULER_MODE: z.enum(["worker", "inline"]).default("worker"),
  // Also sweep the file workspace and the browser profiles from the scheduler.
  // Off by default: the process running it must have those volumes mounted.
  SCHEDULER_DISK_SWEEPS: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  // Where audit events go: a comma-separated list of `db` (the DATABASE_URL
  // database), `stdout` and `kafka`.
  // `kafka` is always a copy: listing it also writes the database
  // (src/audit/destinations.ts).
  AUDIT_LOG_DEST: z
    .string()
    .default("db")
    .refine(
      (v) => v.split(",").map((s) => s.trim()).filter(Boolean).length > 0
        && v.split(",").map((s) => s.trim()).filter(Boolean).every((s) => ["db", "stdout", "kafka"].includes(s)),
      { message: "AUDIT_LOG_DEST must be a comma-separated list of db, stdout, kafka" }
    ),
  // Tool-call arguments / results in the audit log (src/audit/payload.ts):
  // off (default), args, or full (args + result). Sanitised and capped per
  // value (arguments and result each have their own cap, in UTF-8 bytes of the
  // JSON text); stored in `audit_payload` and carried in the Kafka / stdout
  // events. Curl proxy bodies are never recorded.
  AUDIT_PAYLOAD: z.enum(["off", "args", "full"]).default("off"),
  // At most 256 KiB each, so an event carrying both stays under Kafka's
  // default 1 MB message limit (message.max.bytes).
  AUDIT_PAYLOAD_ARGS_MAX_BYTES: z.coerce.number().int().min(256).max(262_144).default(8192),
  AUDIT_PAYLOAD_RESULT_MAX_BYTES: z.coerce.number().int().min(256).max(262_144).default(8192),
  // The audit log through Kafka (only read when AUDIT_LOG_DEST lists kafka):
  // the server publishes and waits for the broker, a consumer writes the
  // database (src/audit/kafka.ts, src/audit/consumer.ts).
  // Where that consumer runs. `worker`: in the worker process. `inline`: in
  // the server processes. Any number may run; they share one consumer group.
  AUDIT_CONSUMER_MODE: z.enum(["worker", "inline"]).default("worker"),
  AUDIT_LOG_KAFKA_GROUP_ID: z.string().min(1).default("workbench-audit-writer"),
  // How long a tool call waits for the broker to acknowledge its event before
  // the event is written to the database directly instead.
  AUDIT_LOG_KAFKA_PUBLISH_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2000),
  AUDIT_LOG_KAFKA_BROKERS: z.string().optional(), // comma-separated host:port
  AUDIT_LOG_KAFKA_TOPIC: z.string().default("audit-log"),
  AUDIT_LOG_KAFKA_CLIENT_ID: z.string().default("workbench"),
  AUDIT_LOG_KAFKA_SSL: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  // More than one account per integration. Off: one connection row per user and
  // integration, exactly as before. On: the boot migration swaps the unique key
  // so a second row can exist. Turn it on only once every worker runs code that
  // no longer upserts on (user_id, integration).
  MULTI_ACCOUNT_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  AUDIT_LOG_KAFKA_SASL_MECHANISM: z.enum(["plain", "scram-sha-256", "scram-sha-512"]).optional(),
  AUDIT_LOG_KAFKA_SASL_USERNAME: z.string().optional(),
  AUDIT_LOG_KAFKA_SASL_PASSWORD: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  KEYCLOAK_ISSUER_URL: z.string().url().optional(),
  KEYCLOAK_CLIENT_ID: z.string().optional(),
  KEYCLOAK_CLIENT_SECRET: z.string().optional(),
  // Name of the ID token claim whose list of strings becomes the user's
  // provider groups ("idp:<name>") at each Keycloak sign-in. A leading "/" on an
  // entry (Keycloak group paths) is stripped. Dot paths reach nested claims.
  KEYCLOAK_GROUPS_CLAIM: z.string().min(1).default("groups"),
  // How old provider-sourced groups and attributes may be before a Space action
  // that reads them fails with REAUTH_REQUIRED. The default matches the session
  // lifetime. 0 turns the check off. Admin-set values are never stale.
  IDENTITY_MAX_AGE_HOURS: z.coerce.number().min(0).default(24),
  SERVER_PUBLIC_URL: z.string().url().default("http://localhost:3000"),
  SESSION_SECRET: z.string().min(32).default(
    process.env.NODE_ENV === "test"
      ? "test-session-secret-32-chars-long!!"
      : ""
  ),
  // Who may use /api/admin/* and the portal's Admin page. Empty (the default)
  // means nobody: admin is off unless an operator names an admin.
  ADMIN_EMAILS: z.string().default("").transform(parseAdminEmails),
  // When true, a first sign-in (Google or Keycloak) creates the user `pending`
  // until an admin approves it. Admins (ADMIN_EMAILS) are never held, and users
  // that already exist are never moved to pending. Needs ADMIN_EMAILS (checked
  // below): with nobody to approve, every signup would be stranded. Turn it on
  // only after a rolling deploy finishes (see docs/findings/2026-11-27-maker-checker.md).
  REQUIRE_SIGNUP_APPROVAL: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  // How often each process re-reads instance_settings, so a change an admin made
  // through another worker or pod reaches this one. A change made through this
  // process applies immediately.
  INSTANCE_SETTINGS_POLL_SECONDS: z.coerce.number().int().positive().default(5),
  PORTAL_URL: z.string().url().default("http://localhost:5173"),
  // Slack notifications (src/notifications). A bot token from a Slack app
  // installed in the workspace, with chat:write, users:read and
  // users:read.email. Unset: notifications are off. The error never echoes the
  // value.
  SLACK_NOTIFY_BOT_TOKEN: z
    .string()
    .optional()
    .transform((v) => v?.trim() || undefined)
    .refine((v) => v === undefined || /^xoxb-/.test(v), {
      message: "SLACK_NOTIFY_BOT_TOKEN must be a Slack bot token (starts with xoxb-)",
    }),
  // Optional channel id (C... or G...) that also gets sign-up notifications.
  // The bot must be invited to it.
  SLACK_NOTIFY_ADMIN_CHANNEL: z
    .string()
    .optional()
    .transform((v) => v?.trim() || undefined)
    .refine((v) => v === undefined || /^[CG][A-Z0-9]{6,}$/.test(v), {
      message: "SLACK_NOTIFY_ADMIN_CHANNEL must be a Slack channel id, e.g. C0123456789",
    }),
  // Notifications waiting to be sent, held in memory. Past it new ones are dropped.
  NOTIFY_QUEUE_MAX: z.coerce.number().int().positive().default(1000),
  PORTAL_DIST_DIR: z.string().default("./portal"),
  // Upper bound on graceful shutdown after SIGTERM/SIGINT: drain HTTP, close
  // every chromium this process owns, flush audit, close the DB. The process
  // exits when this runs out even if a step hangs. Keep it below the pod's
  // terminationGracePeriodSeconds minus the preStop sleep.
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(25_000),
  CONNECT_TTL_SECONDS: z.coerce.number().int().positive().default(600),
  OAUTH_ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  BROWSER_PROFILES_DIR: z.string().optional(),
  BROWSER_SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  // Tabs one user may hold open in their chromium at once. Bounds an agent
  // that calls browser_start in a loop; the idle reaper bounds the rest.
  BROWSER_TAB_LIMIT: z.coerce.number().int().positive().default(8),
  // How long a chromium launch may take to bring DevTools up. A cold start in
  // a container measured 5.3s; the old fixed 40×100ms budget failed the first
  // call of every fresh container and passed the second.
  BROWSER_LAUNCH_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  // How long a spawn waits for a chromium SingletonLock held by a live owner
  // (another pod, or another worker on this host) to be released after asking
  // it to close that browser. The owner normally closes it in 1-2 s; past
  // this the request fails with the retryable BROWSER_BUSY_ELSEWHERE and the
  // lock is left alone. A lock whose host lease is stale is cleared at once,
  // without waiting. Capped well under the browser forward hop's 30 s timeout
  // (auth/affinity-forward.ts), so the error, not a timeout, reaches the client.
  BROWSER_LOCK_WAIT_MS: z.coerce.number().int().nonnegative().max(25_000).default(10_000),
  // A host is alive while its lease file on the shared profiles volume
  // (<profiles>/.hosts/) was touched within this window. Each process touches
  // its lease every TTL/4 (at most every 5 s). Keep it well above the NFS
  // attribute cache time (a few seconds) and any clock skew between nodes.
  BROWSER_HOST_LEASE_TTL_MS: z.coerce.number().int().min(4_000).default(20_000),
  // Whole-profile deletion after this many days unused. Deleting a profile logs
  // that user out of every cookie-auth integration, so it is deliberately far
  // more conservative than the cache trim, which costs nothing. 0 = never.
  BROWSER_PROFILE_TTL_DAYS: z.coerce.number().int().nonnegative().default(30),
  BROWSER_PROFILE_REAP_INTERVAL_SECONDS: z.coerce.number().int().positive().default(3600),
  BROWSER_DISK_CACHE_MB: z.coerce.number().int().nonnegative().default(32),
  // Virtual speaker + mic per user's chromium so an agent can take part in a
  // browser call (docs/superpowers/specs/2026-10-07-browser-audio-pipeline-design.md).
  // Off: no PulseAudio daemon, no devices, the audio tools answer AUDIO_DISABLED.
  // TEST ONLY. Lets agent tabs load loopback URLs (chromium e2e fixtures on
  // 127.0.0.1). Agent tabs otherwise fail every request to loopback, because
  // every user's chromium debug endpoint listens there
  // (src/auth/agent-net-guard.ts). Ignored when NODE_ENV is "production".
  BROWSER_ALLOW_LOOPBACK: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  // Loopback ports agent tabs MAY open, comma-separated (e.g. "8080"), so
  // a local developer can point the agent at a dev server. Honoured in every
  // environment. Never opens a live chromium debug port or this server's own
  // port, even when listed (src/auth/browser-url.ts).
  BROWSER_LOOPBACK_ALLOW_PORTS: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isInteger(n) && n > 0 && n < 65536)
    ),
  // Turn off chromium's native passkey (WebAuthn) dialog in every tab and
  // give each page an empty virtual authenticator, so a login page's
  // navigator.credentials.get/create fails at once (NotAllowedError) and the
  // site offers its password path. The native dialog is browser UI: the live
  // view never shows it and nothing can dismiss it (src/auth/passkey-suppress.ts).
  BROWSER_DISABLE_PASSKEYS: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((v) => v === "true" || v === "1"),
  // Launch chromium with --disable-blink-features=AutomationControlled, so
  // navigator.webdriver is false. Google's sign-in refuses a browser that
  // reports automation ("This browser or app may not be secure"), which breaks
  // a Google login in the capture browser (src/auth/browser-identity.ts).
  BROWSER_HIDE_AUTOMATION: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((v) => v === "true" || v === "1"),
  // The user agent chromium sends. Unset or empty: the one chromium itself
  // reports when headed on this OS, built from the binary's version (headless
  // chromium says "HeadlessChrome", which Google's sign-in refuses). "off":
  // chromium's own (headless) user agent. Anything else is passed verbatim
  // (surrounding whitespace trimmed): printable ASCII, at most 512 characters.
  BROWSER_USER_AGENT: z
    .string()
    .optional()
    .transform((v) => {
      const s = v?.trim();
      if (!s) return undefined;
      return s.toLowerCase() === USER_AGENT_OFF ? USER_AGENT_OFF : s;
    })
    .refine((v) => v === undefined || isValidUserAgent(v), {
      message: `BROWSER_USER_AGENT must be printable ASCII on one line, at most ${USER_AGENT_MAX_LENGTH} characters (or "off")`,
    }),
  BROWSER_AUDIO_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  // Hard cap on one audio session, so a forgotten uplink cannot hold a
  // chromium and two child processes forever. Above slaude's own 120-minute
  // call cap, so the client ends a long call before the server does.
  BROWSER_AUDIO_MAX_MINUTES: z.coerce.number().int().positive().max(1440).default(180),
  // How long a fresh audio session waits for its first SSE reader or uplink
  // before ending "idle" (afterwards the allowance is 60 s). Long enough for a
  // human to approve the call in the voice client.
  BROWSER_AUDIO_FIRST_ATTACH_SECONDS: z.coerce.number().int().positive().max(3600).default(600),
  JOTS_DIR: z.string().optional(),
  JOTS_MAX_BYTES: z.coerce.number().int().positive().default(5_242_880),
  JOTS_MAX_FILES: z.coerce.number().int().positive().default(1000),
  JOTS_UPLOAD_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  // Where Space files live. Default: `spaces/` under DATA_DIR, like
  // JOTS_DIR. Spaces reuse the jot upload TTL.
  SPACES_DIR: z.string().optional(),
  // Space upload limits, applied like JOTS_MAX_* (per file and to the whole
  // decompressed bundle, again to a patch's merged tree). Larger than the jot
  // cap so a Space can ship a short explainer video.
  SPACES_MAX_BYTES: z.coerce.number().int().positive().default(52_428_800),
  SPACES_MAX_FILES: z.coerce.number().int().positive().default(1000),
  // true: a Space with delegated access and no actions keeps the raw call route
  // (any declared tool, any input, with the owner's access). Default false: a
  // delegated Space must use actions. A stopgap for deployments that need time
  // to migrate.
  SPACES_DELEGATED_RAW_CALLS: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  // The agent file workspace. Its own mount, deliberately: RWX on a shared PVC
  // solves visibility between pods, not capacity, and a growing per-user tree
  // sharing a volume with tokens.db is
  // docs/findings/2026-08-06-browser-profile-disk-growth.md all over again.
  WORKSPACE_DIR: z.string().default("./data/workspace"),
  // Retention is age only: a file older than this is deleted whether or not
  // anything is using it, and a read does not extend its life. That is what
  // lets the reaper run out of process with no liveness state.
  WORKSPACE_TTL_HOURS: z.coerce.number().int().positive().default(24),
  WORKSPACE_MAX_FILE_BYTES: z.coerce.number().int().positive().default(104_857_600),
  WORKSPACE_MAX_BYTES_PER_USER: z.coerce.number().int().positive().default(268_435_456),
  WORKSPACE_PRESIGN_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  // Maximum connections per worker pool. With CLUSTER_ENABLED the total
  // connection count is PG_POOL_MAX × worker count — keep this low enough
  // that (workers × PG_POOL_MAX) stays well under Postgres max_connections.
  PG_POOL_MAX: z.coerce.number().int().positive().default(2),
  // Milliseconds to wait for a free pool slot before rejecting. 0 = unlimited.
  PG_CONNECT_TIMEOUT_MS: z.coerce.number().int().nonnegative().default(5000),
  // Enable cluster mode — forks os.availableParallelism() worker processes.
  CLUSTER_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  // Space rooms (src/spaces/rooms): live presence and small messages between
  // viewers of one Space. Redis carries them between processes; unset means
  // an in-process bus, which is only correct with a single process, so with
  // CLUSTER_ENABLED and no REDIS_URL rooms answer ROOM_UNAVAILABLE.
  REDIS_URL: z.string().optional(),
  // The off switch: false answers ROOM_UNAVAILABLE everywhere; Spaces keep working.
  ROOMS_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((v) => v === "true" || v === "1"),
  // Open room streams one process accepts before refusing new ones.
  ROOM_MAX_STREAMS: z.coerce.number().int().min(1).max(100000).default(2000),
  // Dedicated scrape credential for GET /metrics (Prometheus process/app
  // metrics, including the full internal route table and tool-execution
  // counters). Unset = the endpoint is closed: metrics were previously
  // served to anyone with no authentication at all, which handed an
  // unauthenticated caller the route table and connected-integration names
  // for free. Set this and point the scraper's Authorization: Bearer header
  // at it to re-enable scraping.
  METRICS_TOKEN: z.string().optional(),
  // A second, internal listener that serves only GET /metrics with no
  // credential, for scrapers that cannot send a Bearer header (annotation-based
  // Prometheus discovery). It is safe only because nothing routes to it: do not
  // list this port on a Service, ingress or gateway, and keep it off the public
  // network. Unset = no such listener. The main port's /metrics is unchanged
  // (closed unless METRICS_TOKEN is set).
  METRICS_PORT: z.string().regex(/^\d{1,5}$/, "METRICS_PORT must be a port number").optional(),
  // Interface for that listener. 0.0.0.0 reaches the pod IP; use 127.0.0.1 for a
  // sidecar scraper.
  METRICS_HOST: z.string().default("0.0.0.0"),
  // Internal URL for /mcp — used to route browser tools/call requests through
  // the mesh so that Istio's consistent-hash DestinationRule (keyed on
  // X-Browser-Session) places Chromium on the same replica for every call.
  // Set to the k8s ClusterIP service URL, e.g. http://a-workbench/mcp.
  // Leave unset for single-replica or local-dev deployments.
  INTERNAL_MCP_URL: z.string().url().optional(),
  // Comma-separated hostnames custom MCP apps may use even though they are
  // private (RFC1918, or a name that resolves privately), e.g. an internal
  // n8n. Exact hostnames only, no wildcards, no IPs. Everything else private
  // stays blocked. Operator-set: a user cannot widen it.
  CUSTOM_APP_ALLOWED_HOSTS: z
    .string()
    .optional()
    .transform((v): string[] =>
      (v ?? "")
        .split(",")
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean)
    ),
  // Which proxies in front of the server to trust for X-Forwarded-For, so
  // request.ip (and so the audit log's source_ip and the request log's remoteAddress)
  // is the client and not the load balancer. Unset = trust none (the direct
  // peer is the address). "true" = trust every hop (only when nothing can
  // reach the server except through your proxy); a number = that many hops;
  // otherwise a comma-separated list of proxy IPs / CIDRs (include the pod
  // range when INTERNAL_MCP_URL forwards between replicas).
  TRUST_PROXY: z
    .string()
    .optional()
    .transform((v): boolean | number | string[] | undefined => {
      const s = v?.trim();
      if (!s || s === "false") return undefined;
      if (s === "true") return true;
      if (/^\d+$/.test(s)) return Number(s);
      return s.split(",").map((x) => x.trim()).filter(Boolean);
    }),
  // A single-value header a CDN puts the real client address in, e.g.
  // cf-connecting-ip (Cloudflare), true-client-ip, x-real-ip. Believed only
  // when the connection comes from a peer TRUST_PROXY trusts, and only when it
  // is a valid IP; otherwise the X-Forwarded-For / socket address stands.
  // Ignored without TRUST_PROXY (src/trust-proxy.ts).
  CLIENT_IP_HEADER: z
    .string()
    .optional()
    .transform((v) => v?.trim().toLowerCase() || undefined)
    .refine((v) => v === undefined || /^[a-z0-9-]{1,64}$/.test(v), {
      message: "CLIENT_IP_HEADER must be a header name, e.g. cf-connecting-ip",
    }),
});

// Cross-field rules. REQUIRE_SIGNUP_APPROVAL with nobody to approve would lock
// every new person out with no way to let them in, so the server refuses to
// start instead of running in that state.
// `configSchema` stays the plain object so callers can read its shape; the server
// itself parses with this one.
export const bootConfigSchema = configSchema.superRefine((c, ctx) => {
  if (c.REQUIRE_SIGNUP_APPROVAL && c.ADMIN_EMAILS.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["REQUIRE_SIGNUP_APPROVAL"],
      message: "REQUIRE_SIGNUP_APPROVAL=true needs at least one email in ADMIN_EMAILS (nobody could approve signups)",
    });
  }
});

export const config = bootConfigSchema.parse(process.env);
