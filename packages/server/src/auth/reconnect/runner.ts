import type { CookieConfig, ReconnectStep } from "@a-workbench/shared";
import { registry } from "../../plugins/registry";
import { auditLogger } from "../../audit/logger";
import { readSecretValue, touchUsed } from "../../vault/store";
import { openPrivateTab, closePrivateTab, getWarmSession, captureLiveCookies, pressKey, type PageHandle } from "../browser-session";
import { storeCookies, getCookies, hasValidCookies, isCookieExpired, type CookieData, type CookieSel } from "../cookie";
import { getReconnectState, updateReconnectState, getConnectionConfigObject, type ReconnectState } from "./state";
import { resolveCookieAuth, instanceUrlFromConfig, cookieOrigin, instanceRequestError, type InstanceRefusal } from "../cookie-instance";
import { clickSelector, fillSelector, waitForSelector, waitForUrl, currentUrl, StepError, type ReconnectReason } from "./dom";
import { mayOwnBrowser } from "./affinity";
import { isConnectInProgress } from "./connect-lock";

export const RECONNECT_COOLDOWN_MS = 600_000;
const DEFAULT_RUN_MS = 30_000;
const DEFAULT_STEP_MS = 10_000;
const CRED_RE = /\{\{cred:([a-z0-9_]+)\}\}/g;

export type ReconnectOutcome =
  | { ok: true }
  | {
      ok: false;
      // INSTANCE_DNS_UNAVAILABLE: the instance host could not be looked up for a
      // transient reason. Nothing ran and nothing is recorded: retry later.
      reason: ReconnectReason | "COOLDOWN" | "BUSY" | "NOT_OWNER" | "NO_RECIPE" | "INSTANCE_DNS_UNAVAILABLE";
      step?: number;
    };

type RecipeAuth = CookieConfig & Required<Pick<CookieConfig, "session" | "reconnect">>;

// Test seams: the liveness probe (the only network call the runner makes
// itself) and the settle time after a goto.
export const __deps = {
  async probe(url: string, cookieHeader: string): Promise<number> {
    const res = await fetch(url, { headers: { Cookie: cookieHeader }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
    return res.status;
  },
  GOTO_SETTLE_MS: 500,
};

/**
 * False inside the cooldown that follows (a) any recipe run, whatever its
 * outcome (`recipeAt`; a success whose session dies within the window
 * predicted nothing), or (b) a failed attempt (`last`). A fast-path success
 * holds nothing (it typed no credential) and cannot shorten (a): it never
 * writes `recipeAt`. Only a portal-session clear after the run lifts either.
 */
export function canAttemptReconnect(state: ReconnectState, now = Date.now()): boolean {
  const held = (t: number | undefined) =>
    t !== undefined && now - t < RECONNECT_COOLDOWN_MS && !(state.clearedAt !== undefined && state.clearedAt >= t);
  if (held(state.recipeAt)) return false;
  if (state.last && !state.last.ok && held(state.last.at)) return false;
  return true;
}

const locks = new Map<string, Promise<ReconnectOutcome>>();

/** Recipe runs in flight per user, across integrations. */
const runningByUser = new Map<string, number>();

/** True while a reconnect recipe runs for this user (it drives a private tab in the user's browser). */
export function isReconnectRunning(userId: string): boolean {
  return (runningByUser.get(userId) ?? 0) > 0;
}

/**
 * The last recipe run per user+integration, kept in this process as well as
 * in connections.config. The DB copy dies with the row, and DELETE
 * /api/connections/:i plus session import both take an API key, so an agent
 * could otherwise drop the row and re-import to reset the cooldown (or delete
 * it mid-run so the failure is never written). Recipes only run on the
 * process that owns the user's chromium (affinity.ts), so this copy is
 * consulted wherever a run can start.
 */
const lastRuns = new Map<string, { recipeAt?: number; failAt?: number }>();

function remember(key: string, patch: { recipeAt?: number; failAt?: number }): void {
  const now = Date.now();
  for (const [k, v] of lastRuns) {
    if (Math.max(v.recipeAt ?? 0, v.failAt ?? 0) <= now - RECONNECT_COOLDOWN_MS) lastRuns.delete(k);
  }
  lastRuns.set(key, { ...lastRuns.get(key), ...patch });
}

/**
 * DB state merged with this process's record: the later recipe run, and this
 * process's failure when it is newer than what the DB holds. canAttemptReconnect
 * applies `clearedAt` to each timestamp, so a portal clear still lifts them.
 */
function withRemembered(key: string, state: ReconnectState): ReconnectState {
  const mem = lastRuns.get(key);
  if (!mem) return state;
  const out: ReconnectState = { ...state };
  if (mem.recipeAt !== undefined && (state.recipeAt === undefined || mem.recipeAt > state.recipeAt)) out.recipeAt = mem.recipeAt;
  if (mem.failAt !== undefined && (!state.last || state.last.at < mem.failAt)) out.last = { at: mem.failAt, ok: false };
  return out;
}

/** Test seam: forget this process's record of recent recipe runs. */
export function __resetRunMemory(): void {
  lastRuns.clear();
}

/**
 * Revive one cookie session. `sel` names the connection (one account of a
 * multi-account cookie integration); omitted is the legacy one row. The
 * recipe runs with that connection's effective auth (its instance host), and
 * the cookies go back to the same row.
 */
export async function reconnectSession(userId: string, integration: string, sel?: CookieSel): Promise<ReconnectOutcome> {
  // Counted from the call, not from the first await, so a release request
  // checked in between still sees the run.
  runningByUser.set(userId, (runningByUser.get(userId) ?? 0) + 1);
  try {
    return await reconnectSessionOnce(userId, integration, sel);
  } finally {
    const n = (runningByUser.get(userId) ?? 1) - 1;
    if (n > 0) runningByUser.set(userId, n);
    else runningByUser.delete(userId);
  }
}

async function reconnectSessionOnce(userId: string, integration: string, sel?: CookieSel): Promise<ReconnectOutcome> {
  const manifestAuth = registry.getIntegration(integration)?.auth;
  if (!manifestAuth || manifestAuth.type !== "cookie" || !manifestAuth.reconnect || !manifestAuth.session) {
    return { ok: false, reason: "NO_RECIPE" };
  }
  if (!mayOwnBrowser()) {
    // Not our chromium to drive. Mark the session dead; record no attempt.
    await updateReconnectState(userId, integration, { deadAt: Date.now() }, sel);
    return { ok: false, reason: "NOT_OWNER" };
  }
  const cfg = await getConnectionConfigObject(userId, integration, sel);
  const instanceUrl = instanceUrlFromConfig(cfg);
  const auth = resolveCookieAuth(manifestAuth, instanceUrl) as RecipeAuth;
  // The probe is a server-side request: to the instance's full origin (port
  // kept), and only while the instance still passes the checks.
  const origin = cookieOrigin(manifestAuth, instanceUrl);
  const refusal = () => instanceRequestError(integration, manifestAuth, instanceUrl);
  // Keyed by host, not connection id: one account per host is the model, and
  // a host survives an agent deleting and re-importing the row, so the
  // in-memory cooldown copy still holds. Without an instance the host is the
  // manifest's, the same single key per user and integration as before.
  const key = `${userId}:${integration}:${auth.targetDomain.toLowerCase()}`;
  let p = locks.get(key);
  if (!p) {
    p = attempt(userId, integration, auth, key, sel, { origin, refusal });
    locks.set(key, p);
    // .finally() chains a second promise; swallow its rejection or a failed
    // run becomes an unhandled rejection.
    void p.finally(() => locks.delete(key)).catch(() => {});
  }
  return p;
}

function allowedHosts(auth: RecipeAuth): string[] {
  return [auth.targetDomain, ...(auth.cookieDomains ?? []), ...(auth.reconnect.allowHosts ?? [])]
    .map((d) => d.replace(/^\./, "").toLowerCase());
}

/**
 * Hosts a credential may be typed on, matched exactly by the page-side check.
 * Narrower than navigation: a cookie domain like `.example.com` must not let
 * every subdomain receive the password.
 */
function credentialHosts(auth: RecipeAuth): string[] {
  return [auth.targetDomain, ...(auth.reconnect.allowHosts ?? [])]
    .map((d) => d.replace(/^\./, "").toLowerCase());
}

/**
 * `""`/`about:blank` pass only before the first goto: the fresh tab's blank
 * page. Afterwards an empty href means the evaluate failed, so fail closed.
 */
function hostOk(href: string, allowed: string[], navigated: boolean): boolean {
  if (!navigated && (href === "about:blank" || href === "")) return true;
  try {
    const h = new URL(href).hostname.toLowerCase();
    return allowed.some((d) => h === d || h.endsWith("." + d));
  } catch {
    return false;
  }
}

/**
 * Per-run abort flag. Racing a promise against the deadline stops *waiting*
 * on it but cannot cancel it: an orphaned fill could still finish its vault
 * read and deliver the plaintext. Everything that could move a credential or
 * act on the page checks this first.
 */
interface RunCtl { aborted: boolean }

/** No attempt was made (the browser had no room for a tab): record nothing. */
class RunBusy extends Error {}

function assertLive(run: RunCtl): void {
  if (run.aborted) throw new StepError("TIMEOUT");
}

/** Race `p` against the run deadline; expiry aborts the run and is StepError("TIMEOUT"). */
async function withDeadline<T>(p: Promise<T>, deadline: number, run: RunCtl): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    run.aborted = true;
    p.catch(() => {});
    throw new StepError("TIMEOUT");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      run.aborted = true; // synchronously, before anything else can observe the expiry
      reject(new StepError("TIMEOUT"));
    }, remaining);
  });
  try {
    return await Promise.race([p, expiry]);
  } finally {
    clearTimeout(timer);
    // The loser keeps running until the tab closes; never let it reject unhandled.
    p.catch(() => {});
  }
}

function cookieHeaderFor(cookies: { name: string; value: string }[]): string {
  return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
}

interface ProbeTarget {
  /** The connection's origin, port included (cookieOrigin). */
  origin: string;
  /** Why the stored instance may not be reached now (instanceRequestError), or null. */
  refusal: () => Promise<InstanceRefusal | null>;
}

/**
 * "alive" or "dead" from the probe; "refused" when the instance checks stop
 * the request; "dns" when its host could not be looked up for a transient
 * reason (nothing is known about the session).
 */
type ProbeResult = "alive" | "dead" | "refused" | "dns";

async function probeAlive(auth: RecipeAuth, cookies: { name: string; value: string }[], target: ProbeTarget): Promise<ProbeResult> {
  const probe = auth.session.probe!;
  const refusal = await target.refusal();
  if (refusal) return refusal.code === "INSTANCE_DNS_UNAVAILABLE" ? "dns" : "refused";
  const status = await __deps.probe(`${target.origin}${probe.path}`, cookieHeaderFor(cookies));
  return probe.alive.includes(status) ? "alive" : "dead";
}

// Swallowed side-effect failures are logged by code only: an error message
// from a destination or the DB could echo a value.
function warn(what: string, code: string): void {
  console.warn(`[reconnect] ${what} failed (${code})`);
}

async function attempt(
  userId: string,
  integration: string,
  auth: RecipeAuth,
  key: string,
  sel: CookieSel | undefined,
  target: ProbeTarget
): Promise<ReconnectOutcome> {
  const state = await getReconnectState(userId, integration, sel);
  // A human mid-connect owns the browser. `activeProfiles` is not this signal:
  // a warm chromium holds it for its whole life.
  if (isConnectInProgress(userId)) return { ok: false, reason: "BUSY" };

  const started = Date.now();
  const deadline = started + (auth.reconnect.timeoutMs ?? DEFAULT_RUN_MS);
  const capture = () => captureLiveCookies(userId, auth.targetDomain, auth.cookieDomains);

  const run: RunCtl = { aborted: false };
  let tabId: string | null = null;
  // Idempotent: the failure path closes first, `finally` is the safety net.
  const closeOnce = async () => {
    if (!tabId) return;
    const id = tabId;
    tabId = null;
    await closePrivateTab(userId, id).catch(() => false);
  };
  let phase = "verify"; // label for the failure record: "open", "step i", or "verify"
  let recipeAt: number | undefined; // set once the recipe has a tab: a run that counts
  let stepIndex = -1;
  try {
    // Fast path: the profile may already hold a live app session. Only capture
    // and probe fall through to the recipe; a commit failure is a failure.
    if (auth.session.probe && getWarmSession(userId)) {
      let live: CookieData | null = null;
      let dnsDown = false;
      try {
        const data = await withDeadline(capture(), deadline, run);
        if (data.cookies.length) {
          const probed = await withDeadline(probeAlive(auth, data.cookies, target), deadline, run);
          if (probed === "alive") live = data;
          dnsDown = probed === "dns";
        }
      } catch { /* fall through to the recipe */ }
      if (live) return await commit(userId, integration, live, started, undefined, sel);
      // The probe never left: the profile's session may well be alive. Typing
      // a credential now would be a guess, so nothing runs and nothing counts.
      if (dnsDown) return dnsUnavailable(userId, integration, sel);
    }

    // The cooldown holds the RECIPE (it types credentials), not the fast path
    // above: a session the profile can still hand back is never refused.
    if (!canAttemptReconnect(withRemembered(key, state))) {
      // Only ever asked on a dead or expired session: keep it marked dead.
      await updateReconnectState(userId, integration, { deadAt: Date.now() }, sel);
      return { ok: false, reason: "COOLDOWN" };
    }

    // An instance the allowlist or blocklist no longer accepts gets no
    // credential typed into it. Nothing ran: no recipe run is recorded. A
    // transient lookup failure is not a verdict either way: retry later.
    const refusal = await target.refusal();
    if (refusal?.code === "INSTANCE_DNS_UNAVAILABLE") return dnsUnavailable(userId, integration, sel);
    if (refusal) {
      await updateReconnectState(userId, integration, { deadAt: Date.now() }, sel);
      return { ok: false, reason: "HOST_NOT_ALLOWED" };
    }

    phase = "open";
    const openP = openPrivateTab(userId);
    // A tab that opens only after the run was abandoned would otherwise leak.
    openP.then((r) => { if (run.aborted && r.ok) void closePrivateTab(userId, r.tab.id).catch(() => false); }, () => {});
    const opened = await withDeadline(openP, deadline, run);
    // Tab limit: the browser is full, not broken. Like BUSY, nothing is recorded.
    if (!opened.ok) throw new RunBusy();
    tabId = opened.tab.id;
    // From here the recipe may type a credential: the window starts now, in
    // memory first (the DB copy is written with the outcome).
    recipeAt = Date.now();
    remember(key, { recipeAt });
    const page: PageHandle = opened.tab;
    const allowed = allowedHosts(auth);
    const credHosts = credentialHosts(auth);
    const bindings = state.bindings ?? {};
    const usedNames: string[] = [];
    let navigated = false;

    // Plaintext lives only in the returned string, which goes straight to
    // fillSelector's CallArgument. Errors carry the reason code alone.
    const resolveValue = async (v: string): Promise<string> => {
      let out = v;
      for (const [, k] of [...v.matchAll(CRED_RE)]) {
        const name = bindings[k];
        const secret = name ? await readSecretValue(userId, name) : null;
        assertLive(run); // the run may have been abandoned during the vault read
        if (secret === null) throw new StepError("CREDENTIAL_UNBOUND");
        usedNames.push(name!);
        out = out.split(`{{cred:${k}}}`).join(secret);
      }
      return out;
    };

    for (const [i, step] of auth.reconnect.steps.entries()) {
      stepIndex = i;
      phase = `step ${i}`;
      assertLive(run);
      const href = await withDeadline(currentUrl(page), deadline, run);
      if (!hostOk(href, allowed, navigated)) throw new StepError("HOST_NOT_ALLOWED");
      const timeoutMs = Math.min(stepTimeout(step), deadline - Date.now());
      if (timeoutMs <= 0) throw new StepError("TIMEOUT");
      await withDeadline(runStep(page, step, auth, target.origin, timeoutMs, credHosts, resolveValue, run), deadline, run);
      if ("goto" in step) navigated = true;
    }

    stepIndex = -1;
    phase = "verify";
    const data = await withDeadline(capture(), deadline, run);
    if (!data.cookies.length) throw new StepError("NO_COOKIES");
    if (auth.session.probe) {
      if ((await withDeadline(probeAlive(auth, data.cookies, target), deadline, run)) !== "alive") throw new StepError("PROBE_FAILED");
    } else {
      const href = await withDeadline(currentUrl(page), deadline, run);
      if (!href || href.startsWith(auth.loginUrl)) throw new StepError("PROBE_FAILED");
    }
    if (usedNames.length) await touchUsed(userId, usedNames).catch(() => warn("vault touchUsed", "TOUCH_FAILED"));
    return await commit(userId, integration, data, started, recipeAt, sel);
  } catch (e) {
    // Stop every orphaned step from acting, and take the page away from it,
    // before spending time on the state and audit writes.
    run.aborted = true;
    await closeOnce();
    if (e instanceof RunBusy) return { ok: false, reason: "BUSY" };
    const reason: ReconnectReason = e instanceof StepError ? e.reason : "BROWSER_ERROR";
    const now = Date.now();
    const last = { at: now, ok: false, error: `${phase}: ${reason}` };
    remember(key, { failAt: now }); // first: the DB write below may write nothing (row gone) or throw
    await updateReconnectState(userId, integration, { deadAt: now, last, ...(recipeAt !== undefined ? { recipeAt } : {}) }, sel);
    await auditLogger
      .log({ user_id: userId, integration, action: "REFRESH", success: false, error: reason, duration_ms: now - started })
      .catch(() => warn("audit log REFRESH", reason));
    return { ok: false, reason, ...(stepIndex >= 0 ? { step: stepIndex } : {}) };
  } finally {
    await closeOnce();
  }
}

/**
 * The instance host could not be looked up (transient). Keep the session
 * marked dead so the next call tries again, but record no attempt: no `last`,
 * no `recipeAt`, nothing in this process's run memory, so no cooldown.
 */
async function dnsUnavailable(userId: string, integration: string, sel: CookieSel | undefined): Promise<ReconnectOutcome> {
  await updateReconnectState(userId, integration, { deadAt: Date.now() }, sel);
  return { ok: false, reason: "INSTANCE_DNS_UNAVAILABLE" };
}

function stepTimeout(step: ReconnectStep): number {
  return ("timeoutMs" in step && step.timeoutMs) || DEFAULT_STEP_MS;
}

/**
 * `recipeAt` is set when the recipe ran; it is persisted with the success. A
 * fast-path commit (no `recipeAt`) writes `last` only and leaves any earlier
 * `recipeAt` alone, so it can never shorten the recipe's window.
 */
async function commit(
  userId: string,
  integration: string,
  data: CookieData,
  started: number,
  recipeAt?: number,
  sel?: CookieSel
): Promise<ReconnectOutcome> {
  const last = { at: Date.now(), ok: true };
  // Back to the row the run was for (the legacy one row when unselected).
  const id = await storeCookies(userId, integration, data, sel); // clears deadAt
  await updateReconnectState(userId, integration, { last, ...(recipeAt !== undefined ? { recipeAt } : {}) }, { connectionId: id });
  await auditLogger
    .log({ user_id: userId, integration, action: "REFRESH", success: true, duration_ms: Date.now() - started })
    .catch(() => warn("audit log REFRESH", "OK"));
  return { ok: true };
}

async function runStep(
  page: PageHandle,
  step: ReconnectStep,
  auth: RecipeAuth,
  origin: string,
  timeoutMs: number,
  credHosts: string[],
  resolveValue: (v: string) => Promise<string>,
  run: RunCtl
): Promise<void> {
  if ("goto" in step) {
    const url = step.goto === "loginUrl" ? auth.loginUrl
      : /^https?:\/\//i.test(step.goto) ? step.goto
      : `${origin}${step.goto}`; // the connection's origin, port kept (cookieOrigin)
    await page.cdp.send("Page.navigate", { url });
    if (__deps.GOTO_SETTLE_MS > 0) await new Promise((r) => setTimeout(r, __deps.GOTO_SETTLE_MS));
    return;
  }
  if ("click" in step) {
    try {
      await clickSelector(page, step.click, timeoutMs);
    } catch (e) {
      if (step.optional && e instanceof StepError && e.reason === "SELECTOR_NOT_FOUND") return;
      throw e;
    }
    return;
  }
  if ("fill" in step) {
    // fillSelector waits for the element and re-checks the host in the same
    // call that writes the value, bound to the verified element.
    // The abort checks bracket the plaintext: after the vault read (inside
    // resolveValue), right here, and again just before delivery.
    const value = await resolveValue(step.value);
    assertLive(run);
    await fillSelector(page, step.fill, value, timeoutMs, credHosts, () => run.aborted);
    return;
  }
  if ("press" in step) { assertLive(run); await pressKey(page, step.press); return; }
  if ("waitFor" in step) { await waitForSelector(page, step.waitFor, timeoutMs); return; }
  if ("waitUrl" in step) { await waitForUrl(page, step.waitUrl, timeoutMs); return; }
}

/**
 * Connected-check for cookie integrations that also revives a session found
 * dead earlier (e.g. overnight), so the first call of the day works instead of
 * answering NOT_CONNECTED.
 *
 * `autoReconnect: false` (a call made on someone else's behalf, a delegated
 * Space): connected only when a live session already exists. Nothing runs in
 * the user's browser, not even the fast path, and no stored login is typed.
 */
export async function ensureCookieSession(
  userId: string,
  integration: string,
  opts?: { autoReconnect?: boolean; connectionId?: number }
): Promise<boolean> {
  const sel = opts?.connectionId !== undefined ? { connectionId: opts.connectionId } : undefined;
  if (await hasValidCookies(userId, integration, sel)) return true;
  const data = await getCookies(userId, integration, sel);
  if (!data) return false; // never connected: nothing to revive
  const state = await getReconnectState(userId, integration, sel);
  if (!isCookieExpired(data) && !state.deadAt) return true;
  if (opts?.autoReconnect === false) return false;
  // Dead (a response said so) or every stored cookie's expiry has passed,
  // which no response ever reports because ctx.http refuses to send them.
  const auth = registry.getIntegration(integration)?.auth;
  // No cooldown check here: the runner applies it after its fast path, so a
  // session the profile still holds is recovered even inside the window.
  if (auth?.type !== "cookie" || !auth.reconnect) return false;
  const outcome = await (sel ? reconnectSession(userId, integration, sel) : reconnectSession(userId, integration));
  return outcome.ok;
}
