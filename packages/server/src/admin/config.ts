import { auditLogger } from "../audit/logger";
import { registry } from "../plugins/registry";
import {
  getSettings,
  isIntegrationDisabled,
  loadSettings,
  saveSetting,
} from "../settings/instance-settings";
import { MAX_BLOCKED_DOMAINS, normaliseBlockedDomain } from "../settings/browser-blocklist";
import {
  normaliseSpaceOriginsInput,
  type SpaceOrigin,
  type SpaceOriginUse,
} from "../settings/space-origins";
import type { AdminActor } from "../api/admin-scope";

export interface ConfigView {
  integrations: { name: string; display_name: string; enabled: boolean }[];
  browser_blocked_domains: string[];
  browser_allowed_domains: string[];
  space_origins: SpaceOrigin[];
  session_transfer_enabled: boolean;
}

export type ConfigResult =
  | { ok: true }
  | {
      ok: false;
      status: 400 | 404;
      error: "unknown_integration" | "invalid_body" | "invalid_domains";
      invalid?: string[];
    };

export function getConfigView(): ConfigView {
  return {
    integrations: registry
      .listAllIntegrations()
      .map((i) => ({ name: i.name, display_name: i.displayName || i.name, enabled: !isIntegrationDisabled(i.name) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    browser_blocked_domains: getSettings().browser_blocked_domains,
    browser_allowed_domains: getSettings().browser_allowed_domains,
    space_origins: getSettings().space_origins,
    session_transfer_enabled: getSettings().session_transfer_enabled,
  };
}

export async function setIntegrationEnabled(
  actor: AdminActor,
  name: string,
  body: unknown
): Promise<ConfigResult> {
  const enabled = (body as { enabled?: unknown } | null | undefined)?.enabled;
  if (typeof enabled !== "boolean") return { ok: false, status: 400, error: "invalid_body" };
  if (!registry.listAllIntegrations().some((i) => i.name === name)) {
    return { ok: false, status: 404, error: "unknown_integration" };
  }

  // This is a read-modify-write of one JSON list, and this process's snapshot can
  // be up to a poll interval stale. Re-read first, so a change another worker just
  // made is built on rather than overwritten. It narrows the race to milliseconds;
  // it does not remove it.
  await loadSettings();
  const disabled = new Set(getSettings().disabled_integrations);
  if (enabled) disabled.delete(name);
  else disabled.add(name);
  await saveSetting("disabled_integrations", [...disabled].sort(), actor.userId);

  await auditLogger.log({
    user_id: actor.userId,
    action: "ADMIN_INTEGRATION_SET",
    tool: `admin.config.integration ${name}=${enabled ? "enabled" : "disabled"}`,
    success: true,
  });
  return { ok: true };
}

/**
 * Show or hide the cookie session export/import section on app pages for
 * everyone. Only the portal's section follows it: the export and import HTTP
 * routes stay as they are, so a script that uses them keeps working.
 */
export async function setSessionTransferEnabled(actor: AdminActor, body: unknown): Promise<ConfigResult> {
  const enabled = (body as { enabled?: unknown } | null | undefined)?.enabled;
  if (typeof enabled !== "boolean") return { ok: false, status: 400, error: "invalid_body" };
  await saveSetting("session_transfer_enabled", enabled, actor.userId);
  await auditLogger.log({
    user_id: actor.userId,
    action: "ADMIN_SESSION_TRANSFER_SET",
    tool: `admin.config.session-transfer ${enabled ? "enabled" : "disabled"}`,
    success: true,
  });
  return { ok: true };
}

function normaliseList(v: unknown): { list: string[]; invalid: string[] } | null {
  if (!Array.isArray(v) || v.length > MAX_BLOCKED_DOMAINS || !v.every((d) => typeof d === "string")) return null;
  const out = new Set<string>();
  const invalid: string[] = [];
  for (const raw of v as string[]) {
    if (!raw.trim()) continue;
    const n = normaliseBlockedDomain(raw);
    if (n) out.add(n);
    else invalid.push(raw.slice(0, 100));
  }
  return { list: [...out].sort(), invalid };
}

/**
 * Replace the agent browser's domain blocklist (`domains`) and, when sent, its
 * allow exceptions (`allowed`; omitted = left as stored). Each list is sent
 * whole, so there is no read-modify-write to race. Entries are normalised
 * (lowercase, punycode, trailing dot dropped, a pasted URL reduced to its host;
 * a leading `*.` is kept); any entry that is not a hostname or IP rejects the
 * whole request and is named back, so a typo is never silently dropped.
 */
export async function setBrowserBlockedDomains(actor: AdminActor, body: unknown): Promise<ConfigResult> {
  const b = body as { domains?: unknown; allowed?: unknown } | null | undefined;
  const blocked = normaliseList(b?.domains);
  const allowed = b?.allowed === undefined ? undefined : normaliseList(b.allowed);
  if (!blocked || allowed === null) return { ok: false, status: 400, error: "invalid_body" };
  const invalid = [...blocked.invalid, ...(allowed?.invalid ?? [])];
  if (invalid.length) return { ok: false, status: 400, error: "invalid_domains", invalid: invalid.slice(0, 20) };

  await saveSetting("browser_blocked_domains", blocked.list, actor.userId);
  if (allowed) await saveSetting("browser_allowed_domains", allowed.list, actor.userId);
  const allowCount = allowed ? allowed.list.length : getSettings().browser_allowed_domains.length;
  await auditLogger.log({
    user_id: actor.userId,
    action: "ADMIN_BROWSER_BLOCKLIST",
    tool: `admin.config.browser-blocklist count=${blocked.list.length} allowed=${allowCount}`,
    success: true,
  });
  return { ok: true };
}

export type SpaceOriginsResult =
  | { ok: true; space_origins: SpaceOrigin[] }
  | { ok: false; status: 400; error: "invalid_body" | "invalid_origins"; message: string };

const usesText = (uses: readonly SpaceOriginUse[]) => uses.join(",");

/**
 * Replace the whole list of Space trusted origins. Origins already stored keep
 * their added_by and added_at (also when only their uses change); new ones are
 * stamped with this admin and the time. One audit row per add, removal and
 * change of uses. The whole list is sent, so this is not a read-modify-write of
 * a shared value, but the stored list is re-read first so the stamps come from
 * what is really stored, not from a snapshot up to a poll interval stale.
 */
export async function setSpaceOrigins(actor: AdminActor, body: unknown): Promise<SpaceOriginsResult> {
  const input = (body as { origins?: unknown } | null | undefined)?.origins;
  const parsed = normaliseSpaceOriginsInput(input);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error, message: parsed.message };

  await loadSettings();
  const current = new Map(getSettings().space_origins.map((e) => [e.origin, e]));
  const now = Math.floor(Date.now() / 1000);
  const next: SpaceOrigin[] = parsed.entries.map((e) => {
    const prev = current.get(e.origin);
    return prev
      ? { origin: e.origin, uses: e.uses, added_by: prev.added_by, added_at: prev.added_at }
      : { origin: e.origin, uses: e.uses, added_by: actor.email, added_at: now };
  });

  await saveSetting("space_origins", next, actor.userId);

  const audit = (action: "SPACE_ORIGIN_ADD" | "SPACE_ORIGIN_REMOVE" | "SPACE_ORIGIN_UPDATE", tool: string, args: object) =>
    auditLogger.log({ user_id: actor.userId, action, tool, args, success: true });
  const kept = new Set(next.map((e) => e.origin));
  for (const e of next) {
    const prev = current.get(e.origin);
    if (!prev) {
      await audit("SPACE_ORIGIN_ADD", `admin.space-origins.add ${e.origin} uses=${usesText(e.uses)}`, {
        origin: e.origin,
        uses: e.uses,
      });
    } else if (usesText(prev.uses) !== usesText(e.uses)) {
      await audit(
        "SPACE_ORIGIN_UPDATE",
        `admin.space-origins.update ${e.origin} uses=${usesText(e.uses)} was=${usesText(prev.uses)}`,
        { origin: e.origin, uses: e.uses, previous_uses: prev.uses }
      );
    }
  }
  for (const [origin, prev] of current) {
    if (kept.has(origin)) continue;
    await audit("SPACE_ORIGIN_REMOVE", `admin.space-origins.remove ${origin} uses=${usesText(prev.uses)}`, {
      origin,
      uses: prev.uses,
    });
  }
  return { ok: true, space_origins: getSettings().space_origins };
}
