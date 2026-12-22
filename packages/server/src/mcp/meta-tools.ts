import { MAX_RESULT_CHARS } from "./result-overflow";
import { TokenRefreshError } from "../auth/token-refresh";
import { z } from "zod";
import { effectOf, type ToolEffect } from "@a-workbench/shared";
import { zodToJsonSchema } from "zod-to-json-schema";
import { registry } from "../plugins/registry";
import { createContext } from "../plugins/context";
import { UpstreamStatusError } from "../plugins/upstream-status";
import { auditLogger } from "../audit/logger";
import { getToken, listAccounts } from "../auth/tokens";
import { selectAccount, discoverableAccounts, ACCOUNT_MAX_LENGTH, type AccountView } from "./account-select";
import { ensureIndex, getToolForUser, type IndexedTool } from "../custom-apps/index";
import { rankTools } from "../plugins/search";
import { getCustomApp, listCustomApps, integrationKey, isCustomAppConnected } from "../custom-apps/store";
import { resolveAuthHeaders, upstreamAuthHint, redactHeaderValues } from "../custom-apps/auth";
import { callRemoteTool } from "../custom-apps/client";
import { getUserById } from "../auth/users";
import { hasValidCookies, validCookieRows } from "../auth/cookie";
import { ensureCookieSession } from "../auth/reconnect/runner";
import { withSpan } from "../telemetry/tracing";
import { toolExecutionsTotal, toolExecutionDuration } from "../telemetry/metrics";
import { config } from "../config";
import { createPending, getPending, reapOne } from "../auth/connections";
import { signConnectToken } from "../auth/connect-token";
import { signCurlToken } from "../auth/curl-session";
import { resolveVaultRefs, scrubVaultValues, scrubString, VaultRefError, VaultScrubError } from "../vault/interpolate";
import { touchUsed } from "../vault/store";
import { requestLogFields, currentAuditContext, runWithAuditContext } from "../audit/context";
import { redactInlineSecrets } from "../audit/payload";
import { rememberSubstituted, recentSubstituted } from "../vault/recent";

// `connect` and `get_auth_url` are the same tool under two names (kept for
// backward compatibility) — one description, so the security claim in it
// can't drift between the two copies.
const CONNECT_DESCRIPTION =
  "Begin connecting an integration. Returns a connectionId and a workbench URL for the user to open. The user must be signed in to workbench as the same account this agent is connected to; the link will not work for anyone else. Call wait_for_connection afterward.";

/** What a delegated call's result shows in place of an owner's vault value. */
export const REDACTED_MARKER = "[redacted]";

// A ring value shorter than this only scrubs as a whole-string match, never
// as a substring inside unrelated prose — see the `substringOk` build below.
const VAULT_RECENT_SUBSTRING_MIN_LEN = 8;

// Shape of a meta-tool definition. `inputSchema` is a real Zod schema so we
// can call `.safeParse` directly without hand-rolled casts. `handler` is kept
// loosely typed because each tool has its own ctx/args signature.
interface MetaTool {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  handler: (ctx: never, args: never) => Promise<unknown>;
}

/**
 * Which account a connect call is for, once a person can have several. Only
 * reached with MULTI_ACCOUNT_ENABLED on and the integration already connected;
 * otherwise connect behaves exactly as before.
 *
 * - one account, nothing said: the legacy reconnect of that account.
 * - two or more, nothing said: ACCOUNT_REQUIRED, so the agent asks which.
 * - mode 'add': a new account. mode 'reconnect' (or just `account`): that one.
 */
async function resolveConnectIntent(
  userId: string,
  integration: string,
  opts: { mode?: "add" | "reconnect"; account?: string }
): Promise<{ intent?: string } | { error: string; message: string; accounts: { account: string; label: string | null; default: boolean }[] }> {
  const accounts = await listAccounts(userId, integration);
  const view = accounts.map((a) => ({ account: a.account, label: a.label, default: a.isDefault }));
  if (opts.mode === "add") return { intent: "add" };
  if (opts.account !== undefined) {
    const hit = accounts.find((a) => a.account === opts.account);
    if (!hit) {
      return { error: "ACCOUNT_NOT_FOUND", message: `No account '${opts.account}' for ${integration}.`, accounts: view };
    }
    return { intent: `reconnect:${hit.id}` };
  }
  if (accounts.length >= 2) {
    return {
      error: "ACCOUNT_REQUIRED",
      message: `${integration} has ${accounts.length} accounts. Pass mode 'add' to connect another, or account '<alias>' to reconnect one.`,
      accounts: view,
    };
  }
  if (opts.mode === "reconnect" && accounts.length === 1) return { intent: `reconnect:${accounts[0].id}` };
  return {};
}

// `mode` and `account` only mean something once MULTI_ACCOUNT_ENABLED is on and
// the person already has the integration connected; otherwise they are ignored.
const CONNECT_INPUT = z.object({
  integration: z.string(),
  mode: z.enum(["add", "reconnect"]).optional(),
  account: z.string().optional(),
});

async function startConnect(
  userId: string,
  integration: string,
  opts: { mode?: "add" | "reconnect"; account?: string } = {}
): Promise<
  | { connectionId: string; type: "oauth2" | "cookie"; url: string }
  | { error: string; message?: string; accounts?: { account: string; label: string | null; default: boolean }[] }
> {
  const integ = registry.getIntegration(integration);
  if (!integ) return { error: "Integration not found" };
  if (integ.auth.type === "none") {
    return { error: `${integration} is built-in and always connected — no connect needed.` };
  }
  const ttl = config.CONNECT_TTL_SECONDS;
  if (integ.auth.type !== "cookie" && integ.auth.type !== "oauth2") {
    return { error: `${integration} cannot be connected from the agent — connect it from the portal.` };
  }

  // The link is a claim, not a capability: it names the integration and the
  // workbench user it was minted for, and nothing else. Warming a browser
  // session or building a provider consent URL happens at /api/connect/redeem,
  // once a human has proved they own this account.
  let intent: string | undefined;
  if (config.MULTI_ACCOUNT_ENABLED && integ.auth.type === "oauth2") {
    const connected = (await listAccounts(userId, integration)).length > 0;
    if (connected) {
      const resolved = await resolveConnectIntent(userId, integration, opts);
      if ("error" in resolved) return resolved;
      intent = resolved.intent;
    }
  }
  const rec = await createPending({ userId, integration, type: integ.auth.type, ttlSeconds: ttl, intent });
  const jwt = await signConnectToken(
    { connectionId: rec.connectionId, userId, integration, sessionId: userId },
    ttl
  );
  return {
    connectionId: rec.connectionId,
    type: integ.auth.type,
    url: `${config.PORTAL_URL}/connect/${integration}?t=${jwt}`,
  };
}

// Core single-tool execution: connection check, schema validation, audit, run.
// The per-item engine behind `execute_tools` (batch) and the REST endpoint
// (`POST /rest/:integration`). Never throws — failures come back as { error }.
export type ExecResult =
  // `account` (the alias used) is present only when the person has two or more
  // accounts for the tool's integration.
  | { result: unknown; account?: string }
  | { error: string; integration?: string; message?: string; ref_id?: string; accounts?: AccountView[] };

// `ref_id` names an execution so `{{step:<ref_id>.path}}` (and `return`) can
// read its result. Same grammar as the id segment of the ref itself.
const REF_ID_PATTERN = "^[A-Za-z_][A-Za-z0-9_]*$";
const REF_ID_RE = new RegExp(REF_ID_PATTERN);
const REF_ID_MAX = 64;
const COMPOSE_MAX_EXECUTIONS = 8;
// Compose templates: `{{step:id.path}}` reads an earlier step's result,
// `{{vault:NAME}}` a secret (same name grammar as vault/interpolate.ts). Both
// are matched in ONE pass over the agent-written string, so a value inserted
// for one ref is never re-scanned for another. That is the point: a tool
// output carrying the text `{{vault:x}}` (a PR title, a CSV cell) must reach
// the next tool as that literal text, never as the secret.
const TEMPLATE_REF_RE =
  /\{\{vault:([a-z0-9][a-z0-9_.-]{0,63})\}\}|\{\{step:([A-Za-z_][A-Za-z0-9_]*)((?:\.[^.{}\s]+)*)\}\}/g;
const WHOLE_STEP_REF_RE = /^\{\{step:([A-Za-z_][A-Za-z0-9_]*)((?:\.[^.{}\s]+)*)\}\}$/;
const STEP_REF_OPEN = "{{step:";

class ComposeRefError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComposeRefError";
  }
}

// Own properties only: `{{step:a.constructor}}` or `{{step:a.__proto__}}`
// would otherwise resolve to something that was never in the step result.
function getPath(obj: unknown, path: string[]): unknown {
  let cur = obj;
  for (const key of path) {
    if (cur == null || typeof cur !== "object" || !Object.hasOwn(cur, key)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function lookupStep(id: string, rawPath: string, results: Map<string, unknown>): unknown {
  if (!results.has(id)) throw new ComposeRefError(`unknown step '${id}'`);
  const path = rawPath ? rawPath.slice(1).split(".") : [];
  const got = getPath(results.get(id), path);
  if (got === undefined) throw new ComposeRefError(`missing '${[id, ...path].join(".")}'`);
  return got;
}

// `vault` null leaves `{{vault:...}}` as literal text (vault_* tools, custom
// apps, the return template).
function resolveTemplate(
  value: unknown,
  results: Map<string, unknown>,
  vault: Map<string, string> | null
): unknown {
  if (typeof value === "string") {
    if (value.replace(TEMPLATE_REF_RE, "").includes(STEP_REF_OPEN)) {
      throw new ComposeRefError(`malformed ref in '${value}'`);
    }
    // A whole-value step ref keeps the result's own type (number, object, ...).
    const whole = WHOLE_STEP_REF_RE.exec(value);
    if (whole) return lookupStep(whole[1], whole[2], results);
    return value.replace(TEMPLATE_REF_RE, (m, vaultName?: string, id?: string, path?: string) => {
      if (vaultName !== undefined) return vault?.get(vaultName) ?? m;
      const got = lookupStep(id!, path ?? "", results);
      return typeof got === "string" ? got : JSON.stringify(got);
    });
  }
  if (Array.isArray(value)) return value.map((v) => resolveTemplate(v, results, vault));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveTemplate(v, results, vault);
    }
    return out;
  }
  return value;
}

// `account` is a literal alias, a sibling of `tool` and `args`: it is never
// resolved from {{step:}} or {{vault:}}, so a tool output cannot steer which
// account a later call runs as.
export type Execution = { ref_id?: string; tool: string; args?: Record<string, unknown>; account?: string };

function badRef(e: unknown): string {
  if (e instanceof ComposeRefError) return `BAD_REF: ${e.message}`;
  throw e;
}

// `execute_tools` with `compose: true`: run executions in order, each reading
// earlier results via `{{step:<ref_id>.path}}`. Intermediate payloads stay
// in-process; only the resolved `return` template (or, without one, the last
// result) goes back to the agent, so a CSV/file body never has to enter the
// chat. Stops at the first failing step. The schema has already enforced a
// valid, unique `ref_id` on every execution.
export async function composeTools(
  userId: string,
  steps: Execution[],
  ret: unknown
): Promise<ExecResult> {
  const results = new Map<string, unknown>();
  let last: unknown;
  for (const step of steps) {
    const refId = step.ref_id!;
    const template = step.args ?? {};
    // Vault refs resolve here, against the agent's template only, and the
    // map is handed down so neither plugin nor custom-app execution scans the
    // step-resolved args again. vault_* tools take names literally.
    let vault: Map<string, string> | null = null;
    if (!step.tool.startsWith("vault_")) {
      try {
        vault = (await resolveVaultRefs(userId, template)).substituted;
      } catch (e) {
        if (e instanceof VaultRefError) return { error: e.code, message: e.message, ref_id: refId };
        throw e;
      }
    }
    let args: Record<string, unknown>;
    try {
      args = resolveTemplate(template, results, vault) as Record<string, unknown>;
    } catch (e) {
      return { error: badRef(e), ref_id: refId };
    }
    const out = await executeSingle(userId, step.tool, args, vault ?? undefined, { account: step.account });
    if ("error" in out) return { ...out, ref_id: refId };
    results.set(refId, out.result);
    last = out.result;
  }
  if (ret === undefined) return { result: last };
  try {
    return { result: resolveTemplate(ret, results, null) };
  } catch (e) {
    return { error: badRef(e) };
  }
}

type ExecutionFailure = { index: number; ref_id?: string } & Extract<ExecResult, { error: string }>;
export type ProjectedResult =
  | { result: unknown; errors?: ExecutionFailure[] }
  | { error: string; errors?: ExecutionFailure[] };

// `return` without `compose`: a normal concurrent batch, then the template is
// resolved over the finished results keyed by `ref_id`. Args are not
// interpolated (that is compose's job). Failed executions are listed under
// `errors` — a projection that only names the successful ones would
// otherwise hide a failed write.
export async function projectBatch(
  userId: string,
  executions: Execution[],
  ret: unknown
): Promise<ProjectedResult> {
  const { results } = await executeMany(userId, executions);
  const byRef = new Map<string, unknown>();
  const errors: ExecutionFailure[] = [];
  results.forEach((r, index) => {
    const refId = executions[index].ref_id;
    if ("error" in r) errors.push({ index, ...(refId ? { ref_id: refId } : {}), ...r });
    else if (refId) byRef.set(refId, r.result);
  });
  const withErrors = errors.length > 0 ? { errors } : {};
  try {
    return { result: resolveTemplate(ret, byRef, null), ...withErrors };
  } catch (e) {
    return { error: badRef(e), ...withErrors };
  }
}

const executeToolsInput = z
  .object({
    executions: z
      .array(
        z.object({
          ref_id: z
            .string()
            .max(REF_ID_MAX, `ref_id must be at most ${REF_ID_MAX} characters`)
            .regex(REF_ID_RE, "ref_id must match " + REF_ID_PATTERN)
            .optional(),
          tool: z.string(),
          args: z.record(z.unknown()).default({}),
          account: z.string().min(1).max(ACCOUNT_MAX_LENGTH).optional(),
        })
      )
      .min(1),
    compose: z.boolean().default(false),
    return: z.unknown().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.compose && v.executions.length > COMPOSE_MAX_EXECUTIONS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["executions"],
        message: `compose: true runs at most ${COMPOSE_MAX_EXECUTIONS} executions`,
      });
    }
    const usesRefs = v.compose || v.return !== undefined;
    const seen = new Set<string>();
    v.executions.forEach((e, i) => {
      const path = ["executions", i, "ref_id"];
      if (e.ref_id === undefined) {
        if (v.compose) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: "ref_id is required on every execution with compose: true" });
        }
        return;
      }
      if (!usesRefs) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: "ref_id is only used with compose or return" });
      }
      if (seen.has(e.ref_id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: `Duplicate ref_id '${e.ref_id}'` });
      }
      seen.add(e.ref_id);
    });
  });

const NO_RECONNECT = { autoReconnect: false } as const;

// Runs as `userId` with that user's full power: vault, custom apps, cookie
// auto-reconnect. Never call it on someone else's behalf (a delegated Space
// call): use executeDelegated, which drops those and records the actor.
export async function executeSingle(
  userId: string,
  toolName: string,
  rawArgs: Record<string, unknown>,
  preSubstituted?: Map<string, string>,
  opts?: { account?: string; strictHttp?: boolean; auditArgs?: Record<string, unknown> }
): Promise<ExecResult> {
  const run = { account: opts?.account, strictHttp: opts?.strictHttp, auditArgs: opts?.auditArgs };
  // An ordinary call never carries an actor, even inside a scope that has one.
  const audit = currentAuditContext();
  if (audit?.actor_user_id !== undefined) {
    const { actor_user_id: _actor, ...rest } = audit;
    return runWithAuditContext(rest, () => runSingle(userId, toolName, rawArgs, preSubstituted, run));
  }
  return runSingle(userId, toolName, rawArgs, preSubstituted, run);
}

/**
 * Run a tool on `ownerId`'s access for `actorUserId` (a delegated Space: the
 * owner's connections, the viewer's request). The only way to run with an
 * actor. Audit rows and request log lines carry the actor, and nothing runs on
 * the owner's behalf beyond the tool's own call: no cookie auto-reconnect
 * (which types the stored login into their browser), no vault lookup or
 * substitution (values the owner recently used are still scrubbed from the
 * result, but redacted to "[redacted]", never named), no custom-app fallback. A token refresh on expiry or 401 still
 * happens: it renews the same grant and is audited as the owner.
 *
 * The actor lives in a copy of the request's audit context, scoped to this
 * call by AsyncLocalStorage: the scope ends when the call returns, and the
 * shared request context is never written.
 */
export async function executeDelegated(
  ownerId: string,
  actorUserId: string,
  toolName: string,
  rawArgs: Record<string, unknown>,
  // The owner's connection a delegated Space pinned. Never a caller-supplied
  // alias: a delegated call ignores `account` and reveals no owner account name.
  opts?: { connectionId?: number; strictHttp?: boolean; auditArgs?: Record<string, unknown> }
): Promise<ExecResult> {
  return runWithAuditContext({ ...(currentAuditContext() ?? {}), actor_user_id: actorUserId }, () =>
    runSingle(ownerId, toolName, rawArgs, undefined, {
      actorUserId,
      connectionId: opts?.connectionId,
      strictHttp: opts?.strictHttp,
      auditArgs: opts?.auditArgs,
    })
  );
}

async function runSingle(
  userId: string,
  toolName: string,
  rawArgs: Record<string, unknown>,
  preSubstituted?: Map<string, string>,
  opts?: {
    actorUserId?: string;
    account?: string;
    connectionId?: number;
    strictHttp?: boolean;
    // Recorded instead of the arguments (a Space action: its params, not the resolved arguments).
    auditArgs?: Record<string, unknown>;
  }
): Promise<ExecResult> {
  const actor = opts?.actorUserId;
  // What the audit log may record of the arguments (AUDIT_PAYLOAD): the ones
  // the agent sent, `{{vault:…}}` references unresolved. Never for the vault's
  // own tools, whose arguments are the secrets themselves.
  const auditArgs = toolName.startsWith("vault_") ? undefined : (opts?.auditArgs ?? rawArgs);
  const targetTool = registry.getTool(toolName);
  if (!targetTool && !actor) {
    const appTool = await getToolForUser(userId, toolName);
    if (appTool) {
      // A custom app is one connection per app: there is no account to pick, and
      // the value must never travel upstream.
      if (opts?.account !== undefined && config.MULTI_ACCOUNT_ENABLED) {
        return {
          error: "ACCOUNT_NOT_SUPPORTED",
          integration: appTool.integration,
          message: "Custom apps have a single connection; remove `account` from this call.",
        };
      }
      return executeCustomAppSingle(userId, appTool, rawArgs, preSubstituted);
    }
  }
  return withSpan(
    "execute_single",
    async () => {
      const start = Date.now();

      if (!targetTool) {
        await auditLogger.log({
          user_id: userId,
          tool: toolName,
          action: "EXECUTE",
          args: auditArgs,
          success: false,
          error: "Tool not found",
          duration_ms: Date.now() - start,
        });
        return { error: "Tool not found" };
      }

      const integ = registry.getIntegration(targetTool.integration);
      // Which account this call runs as. With one account (or the flag off) this
      // is a no-op and the call is exactly what it always was.
      const selected = await selectAccount(userId, integ, targetTool.integration, effectOf(targetTool), {
        requested: opts?.account,
        actor: !!actor,
        pinnedConnectionId: opts?.connectionId,
      });
      const acctField = selected.ok && selected.account !== undefined ? { account: selected.account } : {};
      if (!selected.ok) {
        await auditLogger.log({
          user_id: userId,
          integration: targetTool.integration,
          tool: toolName,
          action: "EXECUTE",
          args: auditArgs,
          success: false,
          error: selected.error,
          duration_ms: Date.now() - start,
        });
        return {
          error: selected.error,
          integration: targetTool.integration,
          message: selected.message,
          ...(selected.accounts ? { accounts: selected.accounts } : {}),
        };
      }
      const connectionId = selected.connectionId;
      const isConnected =
        integ?.auth.type === "none"
          ? true
          : integ?.auth.type === "cookie"
            ? await (connectionId !== undefined
                ? ensureCookieSession(userId, targetTool.integration, { ...(actor ? NO_RECONNECT : {}), connectionId })
                : actor
                  ? ensureCookieSession(userId, targetTool.integration, NO_RECONNECT)
                  : ensureCookieSession(userId, targetTool.integration))
            : !!(await (connectionId !== undefined
                ? getToken(userId, targetTool.integration, { connectionId })
                : getToken(userId, targetTool.integration)));

      if (!isConnected) {
        await auditLogger.log({
          user_id: userId,
          integration: targetTool.integration,
          ...acctField,
          tool: toolName,
          action: "EXECUTE",
          args: auditArgs,
          success: false,
          error: "NOT_CONNECTED",
          duration_ms: Date.now() - start,
        });
        return {
          error: "NOT_CONNECTED",
          integration: targetTool.integration,
          message: `${targetTool.integration} not connected. Use connect('${targetTool.integration}') to connect.`,
          ...(selected.multi && selected.accounts ? { accounts: selected.accounts } : {}),
        };
      }

      // Vault references: `{{vault:name}}` → value, before validation so the
      // tool's own zod coercion still applies. The vault's own tools take names
      // as arguments, so a reference there is literal, not a lookup.
      // `preSubstituted` means the caller (compose) already resolved them in
      // its own single pass; scanning again here would resolve refs that
      // arrived inside an earlier step's output.
      // With an actor the owner's vault is never read or touched: references
      // stay literal.
      let effectiveArgs: Record<string, unknown> = rawArgs ?? {};
      let substituted = new Map<string, string>();
      if (!actor && preSubstituted) {
        substituted = preSubstituted;
        if (substituted.size > 0) {
          void touchUsed(userId, [...substituted.keys()]).catch(() => undefined);
        }
      } else if (!actor && !toolName.startsWith("vault_")) {
        try {
          const resolved = await resolveVaultRefs(userId, effectiveArgs);
          effectiveArgs = resolved.args;
          substituted = resolved.substituted;
        } catch (e) {
          if (e instanceof VaultRefError) {
            await auditLogger.log({
              user_id: userId,
              integration: targetTool.integration,
              ...acctField,
              tool: toolName,
              action: "EXECUTE",
              args: auditArgs,
              success: false,
              error: e.code,
              duration_ms: Date.now() - start,
            });
            return { error: e.code, message: e.message };
          }
          throw e;
        }
        if (substituted.size > 0) {
          void touchUsed(userId, [...substituted.keys()]).catch(() => undefined);
        }
      }

      // Values substituted in earlier calls within the recent window. Read
      // the ring BEFORE remembering this call's own substitutions, so a name
      // reused across calls with a different value (e.g. a secret rotated
      // mid-session) still scrubs the stale value too, not just the fresh
      // one.
      const recent = recentSubstituted(userId);
      // With an actor the reader is not the vault's owner: a value the owner
      // recently used is still scrubbed, but to a fixed marker, so the
      // viewer learns neither the value nor the secret's name (a name would
      // also confirm a guessed value).
      const marker = actor ? REDACTED_MARKER : undefined;
      if (substituted.size > 0) rememberSubstituted(userId, substituted);

      // ONE combined list for scrubString/scrubVaultValues below, not two
      // sequential calls: sequential passes defeat the longest-value-first
      // ordering across the substituted/recent boundary (a short ring value
      // can eat part of a longer current-call value first) and can corrupt
      // an already-inserted `{{vault:name}}` placeholder if a later pass's
      // value happens to appear inside that syntax (e.g. the literal
      // "vault"). Deduped by VALUE, not name, so the same name with two
      // different values (the rotation case above) keeps both entries, and
      // an identical value in both sources keeps the current call's name —
      // first occurrence wins, and `substituted` is listed first.
      //
      // `substringOk` holds every value allowed to match inside a larger
      // string. This call's own substitutions always qualify (the agent
      // just opted into using them). A ring value only qualifies once it's
      // at least VAULT_RECENT_SUBSTRING_MIN_LEN chars — a short remembered
      // value (a PIN, a port) otherwise only scrubs where it is the WHOLE
      // string, not wherever it happens to appear in unrelated prose. See
      // docs/site/_content/integrations/vault.md for the trade-off this
      // accepts (a confirmation oracle, disclosed there) in exchange for not
      // over-scrubbing.
      const seenScrubValues = new Set<string>();
      const scrubEntries: Array<readonly [string, string]> = [];
      const substringOk = new Set<string>();
      for (const [name, value] of substituted) {
        if (value === "") continue;
        substringOk.add(value);
        if (!seenScrubValues.has(value)) {
          seenScrubValues.add(value);
          scrubEntries.push([name, value]);
        }
      }
      for (const [name, value] of recent) {
        if (value === "") continue;
        if (value.length >= VAULT_RECENT_SUBSTRING_MIN_LEN) substringOk.add(value);
        if (!seenScrubValues.has(value)) {
          seenScrubValues.add(value);
          scrubEntries.push([name, value]);
        }
      }

      // Validate args against the plugin tool's own schema so that
      // Zod defaults (e.g. pageSize=10) get applied. Without this,
      // we'd blindly forward whatever the caller sent and the plugin
      // would see `undefined` for optional-with-default fields.
      let parsedArgs: unknown = effectiveArgs;
      try {
        const parsed = targetTool.inputSchema.safeParse(effectiveArgs);
        if (!parsed.success) {
          await auditLogger.log({
            user_id: userId,
            integration: targetTool.integration,
            ...acctField,
            tool: toolName,
            action: "EXECUTE",
            args: auditArgs,
            success: false,
            error: "INVALID_ARGS",
            duration_ms: Date.now() - start,
          });
          return {
            error: `Invalid arguments for ${toolName}: ${scrubString(parsed.error?.message ?? "schema mismatch", scrubEntries, substringOk, marker)}`,
          };
        }
        parsedArgs = parsed.data;
      } catch (e) {
        // Unexpected throw during schema parsing (e.g. a malformed schema).
        // Don't swallow silently: record it observably, then fall through
        // with raw args so execution still proceeds.
        const err = scrubString(e instanceof Error ? e.message : String(e), scrubEntries, substringOk, marker);
        await auditLogger.log({
          user_id: userId,
          integration: targetTool.integration,
          ...acctField,
          tool: toolName,
          action: "EXECUTE",
          args: auditArgs,
          success: false,
          error: `SAFEPARSE_ERROR: ${err}`,
          duration_ms: Date.now() - start,
        });
      }

      const strict = opts?.strictHttp ? { strictHttp: true } : {};
      try {
        const toolCtx =
          connectionId !== undefined
            ? await createContext(userId, targetTool.integration, { ...(actor ? NO_RECONNECT : {}), connectionId, ...strict })
            : actor
              ? await createContext(userId, targetTool.integration, { ...NO_RECONNECT, ...strict })
              : opts?.strictHttp
                ? await createContext(userId, targetTool.integration, strict)
                : await createContext(userId, targetTool.integration);
        const result = scrubVaultValues(
          await targetTool.handler(toolCtx, parsedArgs as Record<string, unknown>),
          scrubEntries,
          substringOk,
          marker
        );
        const duration_ms = Date.now() - start;
        await auditLogger.log({
          user_id: userId,
          integration: targetTool.integration,
          ...acctField,
          tool: toolName,
          action: "EXECUTE",
          args: auditArgs,
          success: true,
          result,
          duration_ms,
        });
        console.log(JSON.stringify({
          level: 30,
          msg: "tool executed",
          user_id: userId,
          ...(await requestLogFields(userId)),
          integration: targetTool.integration,
          tool: toolName,
          success: true,
          duration_ms,
        }));
        const durationS = duration_ms / 1000;
        toolExecutionsTotal.inc({ integration: targetTool.integration, tool: toolName, success: "true" });
        toolExecutionDuration.observe({ integration: targetTool.integration, tool: toolName, success: "true" }, durationS);
        return { result, ...(selected.multi && selected.account !== undefined ? { account: selected.account } : {}) };
      } catch (e) {
        if (e instanceof VaultScrubError) {
          // The result could not be scrubbed structurally (e.g. a BigInt or
          // circular value the handler returned). Never fall back to
          // returning it unscrubbed — fail closed instead.
          const duration_ms = Date.now() - start;
          await auditLogger.log({
            user_id: userId,
            integration: targetTool.integration,
            ...acctField,
            tool: toolName,
            action: "EXECUTE",
            args: auditArgs,
            success: false,
            error: e.code,
            duration_ms,
          });
          // Same failure line and metrics as the generic path: a fail-closed
          // scrub is still a failed tool call, and if it were invisible here
          // the only signal would be the model's own error text. No args and
          // no result — the reason we are in this branch is that the result
          // could not be made safe to print.
          console.log(JSON.stringify({
            level: 50,
            msg: "tool execute failed",
            user_id: userId,
            ...(await requestLogFields(userId)),
            integration: targetTool.integration,
            tool: toolName,
            success: false,
            error: e.code,
            duration_ms,
          }));
          const durationS = duration_ms / 1000;
          toolExecutionsTotal.inc({ integration: targetTool.integration, tool: toolName, success: "false" });
          toolExecutionDuration.observe({ integration: targetTool.integration, tool: toolName, success: "false" }, durationS);
          return { error: e.code };
        }
        const err = scrubString(e instanceof Error ? e.message : String(e), scrubEntries, substringOk, marker);
        const duration_ms = Date.now() - start;
        await auditLogger.log({
          user_id: userId,
          integration: targetTool.integration,
          ...acctField,
          tool: toolName,
          action: "EXECUTE",
          args: auditArgs,
          success: false,
          error: err,
          duration_ms,
        });
        console.log(JSON.stringify({
          level: 50,
          msg: "tool execute failed",
          user_id: userId,
          ...(await requestLogFields(userId)),
          integration: targetTool.integration,
          tool: toolName,
          success: false,
          error: redactInlineSecrets(err),
          duration_ms,
        }));
        const durationS = duration_ms / 1000;
        toolExecutionsTotal.inc({ integration: targetTool.integration, tool: toolName, success: "false" });
        toolExecutionDuration.observe({ integration: targetTool.integration, tool: toolName, success: "false" }, durationS);
        // The stored grant is dead (no refresh token, or the provider refused
        // it): the caller's fix is to reconnect, so say NOT_CONNECTED, not a
        // generic upstream failure. A Space maps this to its own NOT_CONNECTED.
        if (e instanceof UpstreamStatusError) {
          return { error: "UPSTREAM_STATUS", message: `Upstream answered ${e.status}.` };
        }
        if (e instanceof TokenRefreshError) {
          return {
            error: "NOT_CONNECTED",
            integration: targetTool.integration,
            message: `${targetTool.integration} needs to be reconnected (${err}). Use connect('${targetTool.integration}').`,
          };
        }
        return { error: err };
      }
    },
    { tool: toolName, integration: targetTool?.integration || "unknown" }
  );
}

// CustomApp execution: an external MCP server registered per-user. Args pass
// through unvalidated (JSON Schema, no zod) — the remote server rejects bad
// args. Vault refs still interpolate and the result is still scrub-checked.
// ponytail: does not wire the recent-substitution ring (scrub covers this
// call's substitutions only). Add it if custom apps start round-tripping
// vault values. Image blocks come back as `_mcpImages` (see callRemoteTool).
export async function executeCustomAppSingle(
  userId: string,
  tool: IndexedTool,
  rawArgs: Record<string, unknown>,
  preSubstituted?: Map<string, string>
): Promise<ExecResult> {
  // Arguments as the agent sent them (vault references unresolved), for AUDIT_PAYLOAD.
  const auditArgs: Record<string, unknown> = rawArgs;
  return withSpan(
    "execute_custom_app",
    async () => {
      const start = Date.now();

      const app = await getCustomApp(userId, tool.appId);
      if (!app) {
        return { error: "CustomApp not found" };
      }

      let authHeaders: Record<string, string>;
      try {
        authHeaders = await resolveAuthHeaders(userId, app);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        await auditLogger.log({
          user_id: userId,
          integration: tool.integration,
          tool: tool.name,
          action: "EXECUTE",
          args: auditArgs,
          success: false,
          error: message,
          duration_ms: Date.now() - start,
        });
        return { error: message, integration: tool.integration };
      }

      // Same contract as executeSingle: `preSubstituted` means compose
      // already resolved the agent's template in one pass, and a second scan
      // here would resolve refs that arrived inside an earlier step's output.
      let effectiveArgs: Record<string, unknown> = rawArgs ?? {};
      let substituted = new Map<string, string>();
      if (preSubstituted) {
        substituted = preSubstituted;
      } else {
        try {
          const resolved = await resolveVaultRefs(userId, effectiveArgs);
          effectiveArgs = resolved.args;
          substituted = resolved.substituted;
        } catch (e) {
          if (e instanceof VaultRefError) {
            return { error: e.code, message: e.message };
          }
          throw e;
        }
      }
      if (substituted.size > 0) {
        void touchUsed(userId, [...substituted.keys()]).catch(() => undefined);
      }

      const scrubEntries: Array<readonly [string, string]> = [];
      const substringOk = new Set<string>();
      for (const [name, value] of substituted) {
        if (value === "") continue;
        substringOk.add(value);
        scrubEntries.push([name, value]);
      }

      try {
        // Image bytes are detached from the scrub: a short secret could match
        // inside base64 and corrupt the picture; they are not text a vault
        // value can legitimately appear in.
        const { _mcpImages, ...remote } = (await callRemoteTool(
          userId, app.baseUrl, authHeaders, tool.remoteName, effectiveArgs
        )) as { _mcpImages?: unknown } & Record<string, unknown>;
        const scrubbed = scrubVaultValues(remote, scrubEntries, substringOk) as {
          content?: Array<{ type?: string; text?: string }>;
          isError?: boolean;
        };
        const result = _mcpImages === undefined ? scrubbed : { ...scrubbed, _mcpImages };
        const duration_ms = Date.now() - start;

        if (result.isError) {
          // The remote MCP server reported a failed tool call — audit, metrics
          // and REST status must reflect that, not a 200 "success".
          const errText = redactHeaderValues(app, (result.content ?? [])
            .filter((b) => b.type === "text")
            .map((b) => b.text ?? "")
            .join("\n")
            .slice(0, 500)) || "Remote tool returned isError";
          await auditLogger.log({
            user_id: userId,
            integration: tool.integration,
            tool: tool.name,
            action: "EXECUTE",
            args: auditArgs,
            success: false,
            error: errText,
            duration_ms,
          });
          const durationS = duration_ms / 1000;
          toolExecutionsTotal.inc({ integration: tool.integration, tool: tool.name, success: "false" });
          toolExecutionDuration.observe({ integration: tool.integration, tool: tool.name, success: "false" }, durationS);
          return { error: errText };
        }

        await auditLogger.log({
          user_id: userId,
          integration: tool.integration,
          tool: tool.name,
          action: "EXECUTE",
          args: auditArgs,
          success: true,
          result,
          duration_ms,
        });
        const durationS = duration_ms / 1000;
        toolExecutionsTotal.inc({ integration: tool.integration, tool: tool.name, success: "true" });
        toolExecutionDuration.observe({ integration: tool.integration, tool: tool.name, success: "true" }, durationS);
        return { result };
      } catch (e) {
        const err = scrubString(
          redactHeaderValues(app, upstreamAuthHint(app, e) ?? (e instanceof Error ? e.message : String(e))),
          scrubEntries,
          substringOk
        );
        const duration_ms = Date.now() - start;
        await auditLogger.log({
          user_id: userId,
          integration: tool.integration,
          tool: tool.name,
          action: "EXECUTE",
          args: auditArgs,
          success: false,
          error: err,
          duration_ms,
        });
        const durationS = duration_ms / 1000;
        toolExecutionsTotal.inc({ integration: tool.integration, tool: tool.name, success: "false" });
        toolExecutionDuration.observe({ integration: tool.integration, tool: tool.name, success: "false" }, durationS);
        return { error: err };
      }
    },
    { tool: tool.name, integration: tool.integration }
  );
}

// Batch execution engine, shared by the `execute_tools` meta-tool and the REST
// endpoint so both get identical semantics: bounded concurrency, index-aligned
// results, and one failing item never aborting the rest.
export async function executeMany(
  userId: string,
  executions: { tool: string; args?: Record<string, unknown>; account?: string }[]
): Promise<{ results: ExecResult[] }> {
  const results: ExecResult[] = new Array(executions.length);
  // Bounded worker pool: cap concurrency so a large batch can't open an
  // unbounded number of upstream connections at once. Results stay ordered
  // because each worker writes to its claimed index.
  const CONCURRENCY = 8;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= executions.length) return;
      const ex = executions[i];
      results[i] = await executeSingle(userId, ex.tool, ex.args ?? {}, undefined, { account: ex.account });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, executions.length) }, () => worker())
  );
  return { results };
}

// `satisfies` (not an explicit annotation) keeps each element's `name` as a
// string literal, so `metaToolSchemas` below can require exactly these keys.
// curl_session token lifetime. There is no revoke, so a leaked token is live
// until it expires — the cap bounds that window.
const CURL_TTL_MIN_SECONDS = 60;
const CURL_TTL_MAX_SECONDS = 3600;
const CURL_TTL_DEFAULT_SECONDS = 900;

// `effect` plus the MCP-style hints derived from it, appended to
// get_tool_schema output so agents can tell a read from a destructive call.
function effectFields(effect: ToolEffect) {
  return {
    effect,
    annotations: { readOnlyHint: effect === "read", destructiveHint: effect === "destructive" },
  };
}

/**
 * A user-chosen app name as it appears in agent-facing output. It is data, never
 * prose: control characters and line breaks are removed (so it cannot start a
 * new line of instructions) and the length is capped.
 */
export function agentLabel(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

const SEARCH_LIMIT_DEFAULT = 10;
const SEARCH_LIMIT_MAX = 50;
const SEARCH_DESCRIPTION =
  "Search available tools by what you want to do, e.g. \"create jira issue\" or \"send email\". Matches words in any order, tolerates typos and common synonyms, and returns the best matches first with a relevance score. Returns the top 10 by default; pass limit (max 50) for more.";

export const metaTools = [
  {
    name: "search_tools",
    description: SEARCH_DESCRIPTION,
    inputSchema: z.object({
      query: z.string(),
      // Coerced: a client that cached tools/list before `limit` existed has no
      // type for it and sends "50" as a string.
      limit: z.coerce.number().int().min(1).max(SEARCH_LIMIT_MAX).default(SEARCH_LIMIT_DEFAULT),
    }),
    handler: async (ctx: { userId: string }, args: { query: string; limit?: number }) => {
      // Built-in and custom-app tools are ranked as one corpus, so a word's
      // rarity (IDF) is measured across everything the agent can call.
      const all: Array<{ name: string; description: string; integration: string; effect?: ToolEffect }> = [
        ...registry.listTools(),
        ...(await ensureIndex(ctx.userId)),
      ];
      const ranked = rankTools(all, args.query, args.limit ?? SEARCH_LIMIT_DEFAULT);
      // A custom app is keyed `custom:<uuid>`; give the name the user chose so an
      // agent can tell the apps apart. The key stays the identifier.
      const customNames = new Map<string, string>();
      if (ranked.some(({ tool }) => tool.integration.startsWith("custom:"))) {
        for (const c of await listCustomApps(ctx.userId)) customNames.set(integrationKey(c.id), agentLabel(c.name));
      }
      // Hits carry only the number of accounts, and only past one, so a person
      // with a single account sees exactly what they always did.
      const accountCounts = new Map<string, number>();
      for (const integration of new Set(ranked.map(({ tool }) => tool.integration))) {
        if (integration.startsWith("custom:")) continue;
        const n = (await discoverableAccounts(ctx.userId, integration)).length;
        if (n >= 2) accountCounts.set(integration, n);
      }
      return {
        tools: ranked.map(({ tool, score }) => {
          const integrationName = customNames.get(tool.integration);
          const accounts = accountCounts.get(tool.integration);
          return {
            name: tool.name,
            description: tool.description,
            integration: tool.integration,
            ...(integrationName ? { integrationName } : {}),
            score,
            effect: effectOf(tool),
            ...(accounts ? { accounts } : {}),
          };
        }),
      };
    },
  },
  {
    name: "get_tool_schema",
    description: "Get input schema for a specific tool",
    inputSchema: z.object({ tool: z.string() }),
    handler: async (ctx: { userId: string }, args: { tool: string }) => {
      const t = registry.getTool(args.tool);
      if (t) {
        // Return portable JSON Schema, not raw Zod internals, so any MCP client
        // can consume it without Zod knowledge. Non-Zod schemas pass through.
        const schema =
          t.inputSchema instanceof z.ZodType
            ? zodToJsonSchema(t.inputSchema as z.ZodTypeAny)
            : t.inputSchema;
        const accounts = await discoverableAccounts(ctx.userId, t.integration);
        return {
          schema,
          ...effectFields(effectOf(t)),
          ...(accounts.length >= 2
            ? {
                accounts,
                accountHint:
                  "Several accounts are connected. Pass `account` (an alias above) as a sibling of `tool` and `args` in execute_tools. Omitted: reads use the default, writes ask you to choose.",
              }
            : {}),
        };
      }
      const ct = await getToolForUser(ctx.userId, args.tool);
      if (!ct) return { error: "Tool not found" };
      // Custom-app tools carry no workbench label, so effectOf treats them as
      // destructive; their remote annotations are not trusted for this.
      return { schema: ct.inputSchema, ...effectFields(effectOf({})) };
    },
  },
  {
    name: "execute_tools",
    description:
      "Execute one or more tools in a single call. Runs them concurrently (bounded) and returns a `results` array in the same order as `executions`. A single tool failing does not abort the others — its entry carries an `error` instead of a `result`. For a single tool, pass a one-element `executions` array.\n\n" +
      "`ref_id` names an execution so its result can be read as `{{step:<ref_id>.<path>}}` (path segments are keys or array indexes, e.g. `{{step:list.files.0.id}}`). It must match " + REF_ID_PATTERN + ", be at most " + REF_ID_MAX + " characters and be unique; it is only accepted together with `compose` or `return`.\n\n" +
      "`compose: true` runs the executions in order instead (at most " + COMPOSE_MAX_EXECUTIONS + ", each with a `ref_id`) and resolves `{{step:...}}` refs in a later execution's args from earlier results. A ref that is the whole value keeps its type; one embedded in text interpolates. Stops at the first failing execution; the error carries its `ref_id`. Answers `{ result }`: the resolved `return`, or without `return` the last execution's result.\n\n" +
      "`return` is a template (any JSON) resolved over the results by `ref_id` and is the only thing sent back, so leave fat fields (csv, content, bytes) out of it. Without `compose`, the batch runs concurrently as usual, args are not interpolated, and failed executions are listed under `errors`.\n\n" +
      "`account` (a sibling of `tool` and `args`, at most " + ACCOUNT_MAX_LENGTH + " characters) picks which of the person's accounts to run as, and only matters when they have two or more for that integration. Omitted: reads use the default account; writes and deletes answer ACCOUNT_REQUIRED listing the accounts, so ask the person which. An unknown alias answers ACCOUNT_NOT_FOUND. Results then carry the `account` used. It is a literal: never resolved from `{{step:}}` or `{{vault:}}`.\n\n" +
      "`{{vault:NAME}}` resolves only in args you write — never in `return`, and never in text that arrives inside a tool's output.\n\n" +
      "A result too large to return inline (over " + MAX_RESULT_CHARS.toLocaleString("en-US") + " characters) comes back as `{ _overflow: true, url, bytes, preview, url_expires_at }` in place of that item's `result`. Download it with `curl -sS -o out.json \"<url>\"` (no auth header; reusable until it expires) and filter it locally with jq/grep instead of printing it whole.",
    inputSchema: executeToolsInput,
    handler: async (
      ctx: { userId: string },
      args: z.infer<typeof executeToolsInput>
    ): Promise<{ results: ExecResult[] } | ExecResult | ProjectedResult> => {
      if (args.compose) return composeTools(ctx.userId, args.executions, args.return);
      if (args.return !== undefined) return projectBatch(ctx.userId, args.executions, args.return);
      return executeMany(ctx.userId, args.executions);
    },
  },
  {
    name: "whoami",
    description: "Return the current authenticated workbench user (id + email). Like /me — identity only, not connected integrations.",
    inputSchema: z.object({}),
    handler: async (ctx: { userId: string }) => {
      const user = await getUserById(ctx.userId);
      if (!user) return { error: "User not found" };
      return { id: user.id, email: user.email };
    },
  },
  {
    name: "list_integrations",
    description: "List all available integrations and connection status",
    inputSchema: z.object({}),
    handler: async (ctx: { userId: string }) => {
      const integrations = registry.listIntegrations();
      const items = await Promise.all(
        integrations.map(async (i) => {
          const listed =
            config.MULTI_ACCOUNT_ENABLED && i.auth.type !== "none" && i.multiAccount !== false
              ? await listAccounts(ctx.userId, i.name)
              : [];
          // listAccounts counts any stored jar as connected; a cookie account is
          // connected only while its jar is usable (the rule tool calls apply).
          const valid = i.auth.type === "cookie" && listed.length > 0 ? await validCookieRows(ctx.userId, i.name, listed.map((r) => r.id)) : null;
          const rows = valid ? listed.map((r) => ({ ...r, connected: valid.get(r.id) ?? false })) : listed;
          return {
            name: i.name,
            ...(i.displayName ? { displayName: agentLabel(i.displayName) } : {}),
            version: i.version,
            connected:
              i.auth.type === "none"
                ? true
                : i.auth.type === "cookie"
                  ? rows.some((r) => r.connected) || (await hasValidCookies(ctx.userId, i.name))
                  : !!(await getToken(ctx.userId, i.name)) || rows.some((r) => r.connected),
            // Only past one account: a single account looks exactly as before.
            ...(rows.length >= 2
              ? { accounts: rows.map((r) => ({ account: r.account, label: r.label, default: r.isDefault, connected: r.connected })) }
              : {}),
          };
        })
      );
      const customApps = await listCustomApps(ctx.userId);
      const customAppItems = await Promise.all(
        customApps.map(async (c) => ({
          // Same key as search_tools/execute_tools (`custom:<id>`), so agents
          // see one consistent identifier.
          name: integrationKey(c.id),
          displayName: agentLabel(c.name),
          version: "MCP",
          connected: await isCustomAppConnected(ctx.userId, c),
        }))
      );
      return { integrations: [...items, ...customAppItems] };
    },
  },
  {
    name: "connect",
    description: CONNECT_DESCRIPTION,
    inputSchema: CONNECT_INPUT,
    handler: (ctx: { userId: string }, args: z.infer<typeof CONNECT_INPUT>) =>
      startConnect(ctx.userId, args.integration, { mode: args.mode, account: args.account }),
  },
  {
    name: "wait_for_connection",
    description: "Block until a connection started by connect() completes. Returns status CONNECTED, TIMEOUT, or EXPIRED.",
    inputSchema: z.object({ connectionId: z.string(), timeoutSec: z.number().int().positive().max(900).default(300) }),
    handler: async (ctx: { userId: string }, args: { connectionId: string; timeoutSec: number }) => {
      const deadline = Date.now() + args.timeoutSec * 1000;
      for (;;) {
        const rec = await getPending(args.connectionId);
        if (!rec) return { error: "Unknown connectionId" };
        if (rec.userId !== ctx.userId) return { error: "Unknown connectionId" }; // same shape — no existence oracle
        if (rec.status === "CONNECTED") {
          return {
            status: "CONNECTED",
            ...(rec.account !== undefined ? { account: rec.account } : {}),
            ...(rec.label ? { label: rec.label } : {}),
          };
        }
        if (rec.status === "EXPIRED") return { status: "EXPIRED" };
        if (Date.now() >= deadline) { await reapOne(args.connectionId); return { status: "TIMEOUT" }; }
        await new Promise((r) => setTimeout(r, 1000));
      }
    },
  },
  {
    name: "get_auth_url",
    description: CONNECT_DESCRIPTION,
    inputSchema: CONNECT_INPUT,
    handler: (ctx: { userId: string }, args: z.infer<typeof CONNECT_INPUT>) =>
      startConnect(ctx.userId, args.integration, { mode: args.mode, account: args.account }),
  },
  {
    name: "curl_session",
    description:
      "HIGH RISK — do not call without explicit user approval. Mints a short-lived proxy token (15 min by default; set expiresInSeconds for 60s–1h, and ask for no longer than the task needs) granting ARBITRARY API calls (GET/POST/PUT/PATCH/DELETE), including destructive writes, against the listed integration(s) — the proxy injects the user's real credential transparently at /c/<integration>/<path>, so anything reachable via that credential is reachable through this token. Before invoking, tell the user exactly which integration(s) and what action you intend to perform, and wait for their explicit go-ahead; do not mint speculatively or as a default first step. Only integrations that have curl proxy enabled are accepted.",
    inputSchema: z.object({
      integrations: z.array(z.string()).min(1),
      expiresInSeconds: z
        .number()
        .int()
        .min(CURL_TTL_MIN_SECONDS)
        .max(CURL_TTL_MAX_SECONDS)
        .default(CURL_TTL_DEFAULT_SECONDS),
    }),
    handler: async (ctx: { userId: string }, args: { integrations: string[]; expiresInSeconds: number }) => {
      // Every mint is audited, refused or not: the token grants raw API access.
      // The token itself is never logged.
      const audit = (success: boolean, error?: string) =>
        auditLogger.log({
          user_id: ctx.userId,
          integration: args.integrations.length === 1 ? args.integrations[0] : undefined,
          tool: `curl_session ${args.integrations.join(",")} ttl=${args.expiresInSeconds}s`.slice(0, 500),
          action: "CURL_SESSION",
          success,
          error,
        });
      const errors: string[] = [];
      for (const name of args.integrations) {
        const integ = registry.getIntegration(name);
        if (!integ) { errors.push(`${name}: integration not found`); continue; }
        if (!integ.proxy) { errors.push(`${name}: curl proxy not enabled`); continue; }
        const isConnected =
          integ.auth.type === "none"
            ? true
            : integ.auth.type === "cookie"
              ? await hasValidCookies(ctx.userId, name)
              : !!(await getToken(ctx.userId, name)) ||
                (config.MULTI_ACCOUNT_ENABLED && (await listAccounts(ctx.userId, name)).some((r) => r.connected));
        if (!isConnected) errors.push(`${name}: not connected`);
      }
      // Pin the connection the token will use. With two or more accounts and no
      // default there is no safe answer, so ask instead of guessing.
      const conns: Record<string, number> = {};
      if (config.MULTI_ACCOUNT_ENABLED) {
        for (const name of args.integrations) {
          const integ = registry.getIntegration(name);
          if (!integ || !integ.proxy || integ.auth.type === "none" || integ.auth.type === "cookie" || integ.multiAccount === false) continue;
          const rows = await listAccounts(ctx.userId, name);
          if (rows.length === 0) continue;
          const def = rows.find((r) => r.isDefault) ?? (rows.length === 1 ? rows[0] : undefined);
          if (!def) {
            errors.push(
              `${name}: ACCOUNT_REQUIRED, ${rows.length} accounts and no default (${rows.map((r) => r.account).join(", ")}); the person must choose a default in the portal`
            );
            continue;
          }
          conns[name] = def.id;
        }
      }
      if (errors.length) {
        await audit(false, errors.join("; "));
        return { error: errors.join("; ") };
      }
      const token = Object.keys(conns).length
        ? await signCurlToken(ctx.userId, args.integrations, args.expiresInSeconds, conns)
        : await signCurlToken(ctx.userId, args.integrations, args.expiresInSeconds);
      await audit(true);
      return {
        token,
        expiresIn: args.expiresInSeconds,
        proxyBaseUrl: `${config.SERVER_PUBLIC_URL}/c`,
        usage: `Send requests to ${config.SERVER_PUBLIC_URL}/c/<integration>/<path> with Authorization: Bearer <token>`,
      };
    },
  },
] satisfies readonly MetaTool[];

// JSON Schema descriptions for the meta-tools, surfaced via MCP `tools/list`.
// Kept here so the tool definitions and their wire schemas stay co-located.
// Keyed by tool name so adding a meta-tool without a wire schema is a
// compile error rather than a silent fallback in tools/list.
export const metaToolSchemas: Record<(typeof metaTools)[number]["name"], Record<string, unknown>> = {
  search_tools: {
    type: "object",
    properties: {
      query: { type: "string", description: "What you want to do, in words (e.g. \"list github pull requests\")" },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: SEARCH_LIMIT_MAX,
        default: SEARCH_LIMIT_DEFAULT,
        description: "Maximum number of tools to return",
      },
    },
    required: ["query"],
  },
  get_tool_schema: {
    type: "object",
    properties: { tool: { type: "string", description: "Tool name" } },
    required: ["tool"],
  },
  execute_tools: {
    type: "object",
    properties: {
      executions: {
        type: "array",
        description: "Tools to run; results are returned in this same order.",
        items: {
          type: "object",
          properties: {
            ref_id: {
              type: "string",
              pattern: REF_ID_PATTERN,
              maxLength: REF_ID_MAX,
              description: "Names this execution so {{step:<ref_id>.<path>}} can read its result. Unique; required on every execution with compose: true; only accepted with compose or return",
            },
            tool: { type: "string", description: "Tool name returned by search_tools" },
            account: {
              type: "string",
              maxLength: ACCOUNT_MAX_LENGTH,
              description: "Only when the person has two or more accounts for this tool's integration: the account alias to run as (see ACCOUNT_REQUIRED errors, list_integrations, get_tool_schema). Ignored otherwise. A literal: never a {{step:}} or {{vault:}} reference. Omitted: reads use the default account, writes and deletes answer ACCOUNT_REQUIRED so you can ask which",
            },
            args: { type: "object", description: "Arguments for the tool. With compose: true, {{step:<ref_id>.<path>}} (array index allowed: {{step:list.files.0.id}}) is replaced by that earlier result", additionalProperties: true },
          },
          required: ["tool"],
        },
      },
      compose: {
        type: "boolean",
        default: false,
        description: `Run executions in order (at most ${COMPOSE_MAX_EXECUTIONS}), passing results between them via {{step:<ref_id>.<path>}}. Answers { result }: the resolved return, or the last execution's result.`,
      },
      return: {
        description: "What to send back: any JSON value whose strings may hold {{step:<ref_id>.<path>}} refs, e.g. { \"file_id\": \"{{step:upload.id}}\", \"rows\": \"{{step:export.row_count}}\" }. Works with or without compose. Never resolves {{vault:...}}. Leave fat fields out.",
      },
    },
    required: ["executions"],
  },
  whoami: { type: "object", properties: {} },
  list_integrations: { type: "object", properties: {} },
  connect: {
    type: "object",
    properties: {
      integration: { type: "string", description: "Integration name" },
      mode: {
        type: "string",
        enum: ["add", "reconnect"],
        description: "Only when the integration is already connected and multiple accounts are enabled: 'add' connects another account, 'reconnect' renews one",
      },
      account: { type: "string", description: "Alias of the account to reconnect (see the accounts listed in an ACCOUNT_REQUIRED error)" },
    },
    required: ["integration"],
  },
  wait_for_connection: {
    type: "object",
    properties: {
      connectionId: { type: "string", description: "ID returned by connect()" },
      timeoutSec: { type: "number", description: "Max seconds to wait (default 300)" },
    },
    required: ["connectionId"],
  },
  get_auth_url: {
    type: "object",
    properties: {
      integration: { type: "string", description: "Integration name" },
      mode: { type: "string", enum: ["add", "reconnect"], description: "See connect" },
      account: { type: "string", description: "See connect" },
    },
    required: ["integration"],
  },
  curl_session: {
    type: "object",
    properties: {
      integrations: {
        type: "array",
        items: { type: "string" },
        description: "Integration names to include in the session (e.g. [\"github\"])",
      },
      expiresInSeconds: {
        type: "integer",
        minimum: CURL_TTL_MIN_SECONDS,
        maximum: CURL_TTL_MAX_SECONDS,
        default: CURL_TTL_DEFAULT_SECONDS,
        description: "Token lifetime in seconds (default 900 = 15 min, max 3600 = 1 h). Ask for no longer than the task needs — the token cannot be revoked.",
      },
    },
    required: ["integrations"],
  },
};
