import { listCustomApps, integrationKey, type CustomApp } from "./store";
import { resolveAuthHeaders } from "./auth";
import { discoverTools } from "./client";
import { withTimeout } from "./timeout";
import { can } from "../permissions/store";

export interface IndexedTool {
  /** Namespaced name exposed to the agent: `${appName}__${remoteName}`. */
  name: string;
  /** `connections.integration` key, e.g. `app:<id>`. */
  integration: string;
  appId: string;
  baseUrl: string;
  remoteName: string;
  description: string;
  /** 2025-spec tool metadata (readOnlyHint/destructiveHint) — preserved. */
  title?: string;
  annotations?: unknown;
  /** JSON Schema passthrough from the remote server. */
  inputSchema: unknown;
}

// App names become the tool prefix (`name__tool`); "My app" must not produce
// a tool name with a space in it.
function slugify(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return s || "app";
}

export function namespacedName(appName: string, remoteName: string): string {
  return `${slugify(appName)}__${remoteName}`;
}

// Per-user cache of discovered tools. Live discovery happens at connect and is
// re-run lazily once this TTL lapses — the remote tool list is not immutable.
const cache = new Map<string, { at: number; tools: IndexedTool[] }>();
const TTL_MS = 60_000;
// A hung app must not stall search_tools/execute_tools forever.
const DISCOVERY_TIMEOUT_MS = 10_000;

// Single-flight: concurrent search_tools calls on a cold cache share one
// discovery, instead of N serial tools/list round-trips to the same server.
const inflight = new Map<string, Promise<IndexedTool[]>>();

export function invalidateIndex(userId: string): void {
  cache.delete(userId);
}

export async function ensureIndex(userId: string): Promise<IndexedTool[]> {
  // Checked before the cache, so a revoke takes effect without waiting for the
  // cached index to expire. One read per call, so one per tool listing.
  if (!(await can(userId, "custom_apps.create"))) return [];

  const cached = cache.get(userId);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.tools;

  let run = inflight.get(userId);
  if (!run) {
    run = discover(userId);
    inflight.set(userId, run);
    void run.finally(() => inflight.delete(userId));
  }
  return run;
}

/**
 * The cached index without waiting for discovery, for listings that only need
 * a tool count (the portal Apps page). The cache is per process with a short
 * TTL, so with several pods most page loads would otherwise wait on a live
 * tools/list against every custom server. Returns the cached tools whatever
 * their age, and null when this process never indexed the user; a missing or
 * stale entry starts one background discovery (shared with ensureIndex through
 * the single-flight map) so the next load has it.
 */
export async function peekIndex(userId: string): Promise<IndexedTool[] | null> {
  if (!(await can(userId, "custom_apps.create"))) return [];
  const cached = cache.get(userId);
  if (!cached || Date.now() - cached.at >= TTL_MS) {
    // ensureIndex re-reads the permission; one extra read is the price of
    // reusing its single-flight instead of duplicating it here.
    ensureIndex(userId).catch(() => {});
  }
  return cached ? cached.tools : null;
}

async function discover(userId: string): Promise<IndexedTool[]> {
  // Never throw — executeSingle's contract is "never throws", and a DB hiccup
  // here would otherwise propagate up through getToolForUser. Degrade to "no
  // app tools this cycle" instead.
  let customApps: CustomApp[] = [];
  try {
    customApps = await listCustomApps(userId);
  } catch {
    customApps = [];
  }

  // Discover every app in parallel; each app's whole slice (token refresh +
  // tools/list) is bounded by the timeout, so one hung server can't serialize
  // the page or leak an unbounded refresh past the deadline.
  const settled = await Promise.allSettled(
    customApps.map((c) =>
      withTimeout(DISCOVERY_TIMEOUT_MS, async (): Promise<IndexedTool[]> => {
        const headers = await resolveAuthHeaders(userId, c);
        const remote = await discoverTools(userId, c.baseUrl, headers);
        return remote.map((t) => ({
          name: namespacedName(c.name, t.name),
          integration: integrationKey(c.id),
          appId: c.id,
          baseUrl: c.baseUrl,
          remoteName: t.name,
          description: t.description ?? "",
          title: t.title,
          annotations: t.annotations,
          inputSchema: t.inputSchema,
        }));
      }, "discovery")
    )
  );

  const tools: IndexedTool[] = [];
  for (const r of settled) {
    if (r.status === "fulfilled") tools.push(...r.value);
    // rejected = not connected / timeout / discovery failure — skip this app
  }
  cache.set(userId, { at: Date.now(), tools });
  return tools;
}

export async function getToolForUser(userId: string, name: string): Promise<IndexedTool | undefined> {
  const tools = await ensureIndex(userId);
  return tools.find((t) => t.name === name);
}
