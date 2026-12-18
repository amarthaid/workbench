import { z } from "zod";
import {
  applyOperations,
  diffTemplates,
  groupSummary,
  isEmptyDiff,
  keysMatching,
  protectedViolations,
  publishBody,
  restrictTemplate,
  selectParameters,
  TAG_COLORS,
  validateTemplate,
  VALUE_TYPES,
  versionInfo,
  type RcOperation,
  type RcTemplate,
} from "./rc-core";

// Every tool calls Google as the connected user (ctx.http), so what it can read
// or change is bounded by that person's own Firebase/IAM roles: publishing needs
// Firebase Remote Config Admin, and a Viewer is refused by Google. Every URL is
// built from these two fixed hosts: ctx.http() applies no host guard to oauth2
// integrations, so no tool may take a URL from its input.
const MGMT = "https://firebase.googleapis.com/v1beta1";
const RC = "https://firebaseremoteconfig.googleapis.com/v1";

// Project IDs are lowercase letters, digits and hyphens; a few old ones are
// domain-scoped ("example.com:my-project"). A project number also works.
const projectId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9.:-]{0,99}$/, "a Firebase project ID such as my-app-prod, or its project number")
  .describe("Firebase project ID (or project number). List them with google_firebase_rc_list_projects.");

// The API types version numbers as strings ("7"), and that is what
// google_firebase_rc_list_versions returns, so accept either form.
const versionNumber = z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/, "a version number")]);

const paramFilter = {
  keys: z.array(z.string()).optional().describe("Only these parameter keys."),
  prefix: z.string().optional().describe("Only keys starting with this prefix."),
  group: z
    .string()
    .optional()
    .describe('Only parameters in this parameter group. "" selects parameters outside any group.'),
};

const projectPath = (id: string) => `projects/${encodeURIComponent(id)}`;

// The client template (apps) or the server template (server-side SDKs). Every
// template URL comes from here, so a path correction is one line.
// Not verified live: the server-template path. firebase-admin-node reads the
// server template from `namespaces/firebase-server/serverRemoteConfig`.
type TemplateKind = "client" | "server";
const templateKind = z
  .enum(["client", "server"])
  .optional()
  .describe('"client" (default): the template apps fetch. "server": the server-side template (namespace firebase-server).');
function rcUrl(id: string, kind: TemplateKind = "client"): string {
  return kind === "server"
    ? `${RC}/${projectPath(id)}/namespaces/firebase-server/remoteConfig`
    : `${RC}/${projectPath(id)}/remoteConfig`;
}
// Experiments and rollouts live only in the client namespace: Google answers
// "Invalid namespace: firebase-server. Expected namespace: firebase." for the
// server one. They also need the project number: rollouts refuse a project ID
// ("Expected format: projects/{project_number}/..."), experiments take either.
// Checked live 2026-12-11.
async function projectNumber(ctx: any, id: string): Promise<string> {
  if (/^\d+$/.test(id)) return id;
  const p = await fbGet(ctx, `${MGMT}/${projectPath(id)}`);
  const n = String(p?.projectNumber ?? "");
  if (!/^\d+$/.test(n)) throw new Error(`Could not find the project number of Firebase project ${id}.`);
  return n;
}
async function nsUrl(ctx: any, id: string, collection: "experiments" | "rollouts"): Promise<string> {
  return `${RC}/projects/${await projectNumber(ctx, id)}/namespaces/firebase/${collection}`;
}

// The query parameter that makes a publish a dry run. Google's REST reference
// names it validateOnly; its publishing guide and firebase-admin-node (the
// client Firebase itself ships) send validate_only, so this uses that spelling.
// Google answers a successful dry run with an ETag ending in "-0"; validateRemote
// treats any other ETag as a possible real publish and stops loudly.
const VALIDATE_ONLY = "validate_only";

// A version number a write is based on. "0" is a project that has never
// published Remote Config.
const baseVersionNumber = z.union([z.number().int().nonnegative(), z.string().regex(/^(0|[1-9]\d*)$/, "a version number")]);

const STALE =
  " Remote Config changed since you read it: run google_firebase_rc_preview_update again (or read the template again) and retry with the new baseVersion.";

/** How a call is described in its error hints: `write` changes Remote Config
 * (its 403 and conflict hints differ); `experiments` reads or deletes A/B Testing
 * experiments, which Remote Config roles do not cover. */
type CallMode = "read" | "write" | "experiments";

/** An error message an agent can act on, from a Google API error response. */
export function firebaseApiError(status: number, body: any, text: string, mode: CallMode = "read"): string {
  const e = body?.error;
  const message = (typeof e?.message === "string" ? e.message : text.slice(0, 300) || "(empty response)").replace(/\.+\s*$/, "");
  const raw = body ? JSON.stringify(body) : text;
  let hint = "";
  if (status === 403 && /SERVICE_DISABLED|has not been used in project|API .{0,80} is disabled/i.test(raw)) {
    // With user credentials Google charges quota to the project that owns the
    // OAuth client, so the API must be enabled there, not only in the Firebase
    // project being read.
    hint =
      " The API must be enabled in the Google Cloud project that owns this server's google-firebase-remote-config OAuth client (ask the workbench operator).";
  } else if (status === 403 && /insufficient authentication scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(raw)) {
    hint = " The Firebase connection was granted without the scope this call needs (it may predate a scope change): reconnect Firebase.";
  } else if (status === 403 && mode === "experiments") {
    // Live: a Remote-Config-Viewer-only account got this 403 listing experiments
    // while every Remote Config read worked.
    hint =
      " Experiments belong to Firebase A/B Testing, which Remote Config roles do not cover: this needs an A/B Testing role on the project, such as Firebase A/B Testing Viewer to list or Firebase A/B Testing Admin to delete (ask a project owner).";
  } else if (status === 403 && mode === "write") {
    hint =
      " Your Google account may not change Remote Config here: publishing, rolling back and deleting need the Firebase Remote Config Admin role on the project (ask a project owner).";
  } else if (status === 403) {
    hint =
      " Your Google account has no permission for this: reading Remote Config needs a role such as Firebase Remote Config Viewer on the project (ask a project owner).";
  } else if (
    mode === "write" &&
    (status === 409 ||
      status === 412 ||
      (status === 400 &&
        (e?.status === "FAILED_PRECONDITION" ||
          e?.status === "ABORTED" ||
          /\betag\b|if-match|version mismatch|mismatch.{0,40}version|version.{0,40}(stale|outdated|conflict)/i.test(message))))
  ) {
    // Google's docs give both a 409 and a 400 "version mismatch" for a stale
    // ETag; Google maps FAILED_PRECONDITION to 400 and ABORTED to 409.
    hint = STALE;
  } else if (status === 404) {
    hint = " Check the project ID, and any version number with google_firebase_rc_list_versions.";
  }
  return `Firebase API error ${status}${e?.status ? ` ${e.status}` : ""}: ${message}.${hint}`;
}

function parse(text: string): any {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null; // Not JSON: the caller keeps the text for the error message.
  }
}

/** A request with the connected user's own grant; throws an actionable error on a non-2xx. */
async function fbSend(
  ctx: any,
  url: string,
  init: RequestInit | undefined,
  mode: CallMode,
): Promise<{ body: any; text: string; headers: Headers }> {
  const res: Response = await ctx.http(url, init);
  const text = await res.text();
  const body = parse(text);
  if (!res.ok) throw new Error(firebaseApiError(res.status, body, text, mode));
  return { body: body ?? {}, text, headers: res.headers };
}

/** A GET with the connected user's own grant. */
async function fbGet(ctx: any, url: string): Promise<any> {
  return (await fbSend(ctx, url, undefined, "read")).body;
}

function query(params: Record<string, string | number | boolean | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

async function getTemplate(ctx: any, id: string, version?: number | string, kind?: TemplateKind): Promise<RcTemplate> {
  return fbGet(ctx, `${rcUrl(id, kind)}${query({ versionNumber: version })}`);
}

/** The live template and its ETag, the one a publish must send back in If-Match.
 * Fails closed without an ETag: a publish never goes out without If-Match, and
 * never with `*`. firebase-admin-node notes Google may omit the ETag unless the
 * request accepts a compressed response, so this asks for gzip. */
async function readLive(ctx: any, id: string, kind?: TemplateKind): Promise<{ template: RcTemplate; etag: string; version: string }> {
  const { body, headers } = await fbSend(ctx, rcUrl(id, kind), { headers: { "Accept-Encoding": "gzip" } }, "read");
  const etag = headers.get("etag");
  if (!etag || etag === "*") {
    throw new Error("Firebase returned no ETag for the live Remote Config template, so it cannot be published safely. Nothing was changed.");
  }
  return { template: body as RcTemplate, etag, version: liveVersion(body) };
}

/** The live version number as a string; "0" for a project that never published. */
const liveVersion = (t: RcTemplate) => String(t?.version?.versionNumber ?? "0");

function requireVersion(live: string, expected: number | string, what: string) {
  if (live !== String(expected)) {
    throw new Error(
      `The live Remote Config template is version ${live}, not ${expected} (${what}). Someone published since: run google_firebase_rc_preview_update again (or read the template again) and retry. Nothing was changed.`,
    );
  }
}

const jsonHeaders = (etag: string) => ({ "Content-Type": "application/json; UTF-8", "If-Match": etag });

/** A dry run whose reply does not look like one: Google may have published. Never softened into a validation result. */
export class DryRunNotConfirmedError extends Error {}

/**
 * Google's dry run of a publish: the only PUT a read tool sends. A successful
 * dry run answers with an ETag ending in "-0" (Google's publishing guide;
 * firebase-admin-node relies on the same reply). Anything else could mean the
 * request was taken as a real publish, so it stops loudly rather than report
 * "valid" and carry on.
 */
async function validateRemote(ctx: any, id: string, kind: TemplateKind | undefined, etag: string, body: unknown): Promise<void> {
  const { headers } = await fbSend(
    ctx,
    `${rcUrl(id, kind)}?${VALIDATE_ONLY}=true`,
    { method: "PUT", headers: jsonHeaders(etag), body: JSON.stringify(body) },
    "write",
  );
  const replyEtag = headers.get("etag") ?? "";
  if (!replyEtag.endsWith("-0")) {
    throw new DryRunNotConfirmedError(
      `Google's reply to the dry run did not confirm a dry run (ETag "${replyEtag || "none"}", expected one ending in "-0"), so it may have published. Check google_firebase_rc_list_versions; if a new version appeared, roll it back with google_firebase_rc_rollback. Nothing further was sent.`,
    );
  }
}

/** The real publish, with the ETag of the read the change was computed from. */
async function publishRemote(ctx: any, id: string, kind: TemplateKind | undefined, etag: string, body: unknown): Promise<RcTemplate> {
  const { body: published } = await fbSend(
    ctx,
    rcUrl(id, kind),
    { method: "PUT", headers: jsonHeaders(etag), body: JSON.stringify(body) },
    "write",
  );
  return published as RcTemplate;
}

/**
 * Dry run, then publish, with the ETag of `live`. A stale ETag is not always
 * answered with a 412: when someone published in between and our change
 * collides with theirs, Google reports the collision instead (live, two updates
 * adding the same key: the loser's publish got "400 DUPLICATE_KEY"; two updates
 * adding different keys: the loser got "412 [VERSION_MISMATCH]"). So on any
 * failure we re-read the version and, if it moved, say that instead.
 */
async function validateAndPublish(ctx: any, id: string, kind: TemplateKind | undefined, live: { etag: string; version: string }, body: unknown): Promise<RcTemplate> {
  try {
    await validateRemote(ctx, id, kind, live.etag, body);
    return await publishRemote(ctx, id, kind, live.etag, body);
  } catch (e) {
    if (e instanceof DryRunNotConfirmedError) throw e;
    const now = await readLive(ctx, id, kind).catch(() => null);
    if (now && now.version !== live.version) {
      throw new Error(`Nothing was published: the live template moved from version ${live.version} to ${now.version} during this call.${STALE}`);
    }
    throw e;
  }
}

function refuse(problems: string[], what = "Nothing was published"): never {
  throw new Error(`${what}. Fix these first:\n- ${problems.join("\n- ")}`);
}

// Every tool is `delegable: false`: a Space never runs them with its owner's access,
// only with each viewer's own. Each person, viewer or agent reads or changes
// Remote Config with the Google access their own roles give them; an owner never
// lends theirs.
export const listProjects = {
  name: "google_firebase_rc_list_projects",
  description:
    "List the Firebase projects the connected Google account can see, to find a project ID for the Remote Config tools. Returns { projects: [{ projectId, displayName, projectNumber, state }], nextPageToken }. Pass nextPageToken back as pageToken for the next page.",
  integration: "google-firebase-remote-config",
  effect: "read",
  delegable: false,
  inputSchema: z.object({
    pageSize: z.number().int().min(1).max(100).optional().describe("Default 100."),
    pageToken: z.string().optional(),
  }),
  handler: async (ctx: any, args: any) => {
    const data = await fbGet(ctx, `${MGMT}/projects${query({ pageSize: args.pageSize ?? 100, pageToken: args.pageToken })}`);
    return {
      projects: (data.results ?? []).map((p: any) => ({
        projectId: p.projectId,
        displayName: p.displayName,
        projectNumber: p.projectNumber,
        state: p.state,
      })),
      nextPageToken: data.nextPageToken ?? null,
    };
  },
};

export const getRemoteConfig = {
  name: "google_firebase_rc_get",
  description:
    "Read a Firebase Remote Config template: the live one, or an older version with versionNumber. Returns { version, parameterCount, groups, conditions, matched, parameters }. Templates are often large, so start with namesOnly: true to list keys (with group and valueType), then fetch the values you need with keys, prefix or group. Each parameter carries defaultValue, conditionalValues (keyed by condition name), valueType and description. Read-only.",
  integration: "google-firebase-remote-config",
  effect: "read",
  delegable: false,
  inputSchema: z.object({
    projectId,
    template: templateKind,
    versionNumber: versionNumber.optional().describe("A past version (see google_firebase_rc_list_versions). Default: the live template."),
    ...paramFilter,
    namesOnly: z.boolean().optional().describe("Return keys with group and valueType only, no values. Default false."),
  }),
  handler: async (ctx: any, args: any) => {
    const t = await getTemplate(ctx, args.projectId, args.versionNumber, args.template);
    const all = selectParameters(t, {});
    const picked = selectParameters(t, { keys: args.keys, prefix: args.prefix, group: args.group });
    return {
      projectId: args.projectId,
      version: versionInfo(t),
      parameterCount: all.length,
      groups: groupSummary(t),
      conditions: (t.conditions ?? []).map((c) => ({ name: c.name, expression: c.expression })),
      matched: picked.length,
      parameters: picked.map((p) =>
        args.namesOnly
          ? { key: p.key, group: p.group, valueType: p.param.valueType ?? null }
          : { key: p.key, group: p.group, ...p.param },
      ),
    };
  },
};

export const listRemoteConfigVersions = {
  name: "google_firebase_rc_list_versions",
  description:
    "List published Remote Config versions of a Firebase project, newest first: who published each (updateUser), when, how (updateOrigin: console, REST API, Admin SDK) and whether it was a rollback. Returns { versions, nextPageToken }. Read-only.",
  integration: "google-firebase-remote-config",
  effect: "read",
  delegable: false,
  inputSchema: z.object({
    projectId,
    template: templateKind,
    pageSize: z.number().int().min(1).max(300).optional().describe("Default 20."),
    pageToken: z.string().optional(),
    endVersionNumber: versionNumber.optional().describe("Newest version to include."),
    startTime: z.string().optional().describe("RFC 3339 timestamp: only versions published at or after it."),
    endTime: z.string().optional().describe("RFC 3339 timestamp: only versions published before it."),
  }),
  handler: async (ctx: any, args: any) => {
    const data = await fbGet(
      ctx,
      `${rcUrl(args.projectId, args.template)}:listVersions${query({
        pageSize: args.pageSize ?? 20,
        pageToken: args.pageToken,
        endVersionNumber: args.endVersionNumber,
        startTime: args.startTime,
        endTime: args.endTime,
      })}`,
    );
    return { versions: data.versions ?? [], nextPageToken: data.nextPageToken ?? null };
  },
};

export const diffRemoteConfig = {
  name: "google_firebase_rc_diff",
  description:
    "Compare two Remote Config versions of a Firebase project. Returns { from, to, summary, added, removed, changed, conditions, groups }: parameters added or removed, parameters whose default value, conditional values, type, description or group changed (with both sides), conditions added, removed, changed or reordered, and parameter groups added, removed or with a changed description. toVersion defaults to the live template. Narrow it with keys, prefix or group. Read-only.",
  integration: "google-firebase-remote-config",
  effect: "read",
  delegable: false,
  inputSchema: z.object({
    projectId,
    template: templateKind,
    fromVersion: versionNumber.describe("The older version."),
    toVersion: versionNumber.optional().describe("The newer version. Default: the live template."),
    ...paramFilter,
  }),
  handler: async (ctx: any, args: any) => {
    const [a, b] = await Promise.all([
      getTemplate(ctx, args.projectId, args.fromVersion, args.template),
      getTemplate(ctx, args.projectId, args.toVersion, args.template),
    ]);
    const filtered = args.keys?.length || args.prefix || args.group !== undefined;
    const keys = filtered ? keysMatching({ keys: args.keys, prefix: args.prefix, group: args.group }, a, b) : null;
    const diff = keys ? diffTemplates(restrictTemplate(a, keys), restrictTemplate(b, keys)) : diffTemplates(a, b);
    return { projectId: args.projectId, from: versionInfo(a), to: versionInfo(b), ...diff };
  },
};

// ---------------------------------------------------------------------------
// Writes. IAM is the gate: publishing needs Firebase Remote Config Admin, and
// Google refuses a Viewer. The plugin adds its own guards on top:
// - preview (read) and update (destructive) are separate tools, because a tool
//   has one effect: an agent or a Space can be given preview alone;
// - every publish is based on a version the caller saw (baseVersion), is
//   checked against a fresh read, and is sent with that read's ETag in
//   If-Match, so a change made in between fails instead of being overwritten;
// - experiment, rollout and personalization values are never changed or
//   dropped here (protectedViolations);
// - local validation, then Google's dry run, then the publish.
// ---------------------------------------------------------------------------

// A value an operation writes: a string, { value }, or { useInAppDefault: true }.
const writableValue = z.union([
  z.string(),
  z.object({ value: z.string() }).strict(),
  z.object({ useInAppDefault: z.literal(true) }).strict(),
]);
const groupName = z.string().min(1).max(256);

export const operationSchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("set_parameter"),
      key: z.string().min(1).max(256),
      defaultValue: writableValue
        .optional()
        .describe('A string, { value }, or { useInAppDefault: true }. Required for a new parameter.'),
      conditionalValues: z
        .record(z.string(), writableValue)
        .optional()
        .describe("The whole map of condition name to value; replaces the current one ({} removes them all). Omit to keep it."),
      valueType: z.enum(VALUE_TYPES).optional().describe("Default for a new parameter: STRING."),
      description: z.string().max(256).optional().describe('"" removes it.'),
      group: groupName.nullable().optional().describe("Move it into this group (created if missing), or null for top level. Omit to keep it where it is."),
    })
    .strict(),
  z.object({ op: z.literal("delete_parameter"), key: z.string().min(1) }).strict(),
  z.object({ op: z.literal("move_parameter"), key: z.string().min(1), group: groupName.nullable() }).strict(),
  z.object({ op: z.literal("set_group"), name: groupName, description: z.string().max(256) }).strict(),
  z
    .object({
      op: z.literal("set_condition"),
      name: z.string().min(1).max(256),
      expression: z.string().min(1).optional().describe("Required for a new condition."),
      tagColor: z.enum(TAG_COLORS).optional(),
      position: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("0-based place in the list. Conditions are evaluated in order and the first match wins. Default: keep its place, or last for a new one."),
    })
    .strict(),
  z.object({ op: z.literal("delete_condition"), name: z.string().min(1) }).strict(),
]);

const operations = z
  .array(operationSchema)
  .min(1)
  .max(500)
  .describe(
    "Edits, applied in order, all published together as one version: set_parameter, delete_parameter, move_parameter, set_group, set_condition, delete_condition.",
  );

const description = z
  .string()
  .max(1000)
  .optional()
  .describe('What this change is for. Stored as the version description, prefixed "workbench: ".');

/** The live template with the operations applied, and everything known to be wrong with it. */
function planEdit(live: RcTemplate, ops: RcOperation[], kind?: TemplateKind) {
  const { template, errors } = applyOperations(live, ops, { structuredConditions: kind === "server" });
  const problems = [...errors, ...protectedViolations(live, template), ...validateTemplate(template, live)];
  return { template, problems, diff: diffTemplates(live, template) };
}

/** A diff summary small enough to return after a publish. */
const diffKeys = (d: ReturnType<typeof diffTemplates>) => ({
  summary: d.summary,
  added: d.added.map((p) => p.key),
  removed: d.removed.map((p) => p.key),
  changed: d.changed.map((c) => ({ key: c.key, fields: c.fields })),
  conditions: {
    added: d.conditions.added.map((c) => c.name),
    removed: d.conditions.removed.map((c) => c.name),
    changed: d.conditions.changed.map((c) => c.name),
    reordered: d.conditions.reordered,
  },
  groups: d.groups,
});

export const previewUpdate = {
  name: "google_firebase_rc_preview_update",
  description:
    "Dry run of a Remote Config change: applies edit operations to the live template in memory and returns { baseVersion, valid, diff, errors, googleValidation }. Publishes nothing (Google's own check runs as validate-only). Review the diff, then call google_firebase_rc_update with the same operations and this baseVersion. Operations: set_parameter (key, defaultValue, conditionalValues, valueType, description, group), delete_parameter, move_parameter, set_group, set_condition (name, expression, tagColor, position), delete_condition. Values held by a running experiment, rollout or personalization cannot be changed here.",
  integration: "google-firebase-remote-config",
  effect: "read",
  delegable: false,
  inputSchema: z.object({ projectId, template: templateKind, operations }),
  handler: async (ctx: any, args: any) => {
    const live = await readLive(ctx, args.projectId, args.template);
    const { template, problems, diff } = planEdit(live.template, args.operations, args.template);
    const empty = isEmptyDiff(diff);
    let googleValidation: Record<string, unknown>;
    if (problems.length) googleValidation = { ok: null, skipped: "fix the errors first" };
    else if (empty) googleValidation = { ok: null, skipped: "nothing would change" };
    else {
      try {
        await validateRemote(ctx, args.projectId, args.template, live.etag, publishBody(template));
        googleValidation = { ok: true };
      } catch (e) {
        // A reply that may have been a real publish is never reported as a validation result.
        if (e instanceof DryRunNotConfirmedError) throw e;
        // A Viewer is likely refused here: the diff and local checks still stand.
        googleValidation = { ok: false, error: (e as Error).message };
      }
    }
    return {
      projectId: args.projectId,
      template: args.template ?? "client",
      baseVersion: live.version,
      valid: problems.length === 0 && !empty && googleValidation.ok === true,
      nothingToChange: empty,
      errors: problems,
      googleValidation,
      diff,
    };
  },
};

export const updateRemoteConfig = {
  name: "google_firebase_rc_update",
  description:
    "Publish a Remote Config change made of edit operations (the same ones as google_firebase_rc_preview_update, which you should run first). Requires baseVersion, the live version the preview started from: if anyone published since, nothing is published and you are asked to preview again. Validates locally and with Google, then publishes once as a new version. Returns { published, version, previousVersion, diff summary }. Needs the Firebase Remote Config Admin role.",
  integration: "google-firebase-remote-config",
  effect: "destructive",
  delegable: false,
  inputSchema: z.object({
    projectId,
    template: templateKind,
    operations,
    baseVersion: baseVersionNumber.describe("The baseVersion google_firebase_rc_preview_update returned."),
    description,
  }),
  handler: async (ctx: any, args: any) => {
    const live = await readLive(ctx, args.projectId, args.template);
    requireVersion(live.version, args.baseVersion, "your baseVersion");
    const { template, problems, diff } = planEdit(live.template, args.operations, args.template);
    if (problems.length) refuse(problems);
    if (isEmptyDiff(diff)) {
      return { projectId: args.projectId, published: false, reason: "These operations change nothing.", version: live.version };
    }
    const body = publishBody(template, args.description);
    const published = await validateAndPublish(ctx, args.projectId, args.template, live, body);
    return {
      projectId: args.projectId,
      template: args.template ?? "client",
      published: true,
      previousVersion: live.version,
      version: versionInfo(published),
      ...diffKeys(diff),
    };
  },
};

const templateInput = z
  .object({
    conditions: z.array(z.record(z.string(), z.any())).optional(),
    parameters: z.record(z.string(), z.any()).optional(),
    parameterGroups: z.record(z.string(), z.any()).optional(),
  })
  .passthrough()
  .describe("The whole template: conditions, parameters, parameterGroups. Its version block is ignored. What it leaves out is deleted.");

export const publishTemplate = {
  name: "google_firebase_rc_publish_template",
  description:
    "Publish a whole Remote Config template (for imports and bulk changes; prefer google_firebase_rc_update for edits). Requires baseVersion, the live version you based it on: if anyone published since, nothing is published. Anything the template leaves out is deleted. Values held by a running experiment, rollout or personalization must be carried over unchanged. Validates locally and with Google, then publishes. Returns { published, version, previousVersion, diff summary }. Needs the Firebase Remote Config Admin role.",
  integration: "google-firebase-remote-config",
  effect: "destructive",
  delegable: false,
  inputSchema: z.object({
    projectId,
    template: templateKind,
    remoteConfig: templateInput,
    baseVersion: baseVersionNumber.describe("The live version this template was based on (google_firebase_rc_get returns it)."),
    description,
  }),
  handler: async (ctx: any, args: any) => {
    const live = await readLive(ctx, args.projectId, args.template);
    requireVersion(live.version, args.baseVersion, "your baseVersion");
    const rc = args.remoteConfig as RcTemplate;
    const next: RcTemplate = {
      conditions: rc.conditions ?? [],
      parameters: rc.parameters ?? {},
      parameterGroups: rc.parameterGroups ?? {},
    };
    const problems = [...protectedViolations(live.template, next), ...validateTemplate(next, live.template)];
    if (problems.length) refuse(problems);
    const diff = diffTemplates(live.template, next);
    if (isEmptyDiff(diff)) {
      return { projectId: args.projectId, published: false, reason: "The template equals the live one.", version: live.version };
    }
    const body = publishBody(next, args.description);
    const published = await validateAndPublish(ctx, args.projectId, args.template, live, body);
    return {
      projectId: args.projectId,
      template: args.template ?? "client",
      published: true,
      previousVersion: live.version,
      version: versionInfo(published),
      ...diffKeys(diff),
    };
  },
};

export const rollbackRemoteConfig = {
  name: "google_firebase_rc_rollback",
  description:
    "Roll Remote Config back to an earlier version (published as a new version that copies it). Requires expectedCurrentVersion, the live version you expect to replace: Google's rollback is a forced update, so this check is the only guard against undoing someone's newer publish. Refused if the rollback would change a value held by a running experiment, rollout or personalization. Returns { version, previousVersion, diff summary }. Needs the Firebase Remote Config Admin role.",
  integration: "google-firebase-remote-config",
  effect: "destructive",
  delegable: false,
  inputSchema: z.object({
    projectId,
    template: templateKind,
    versionNumber: versionNumber.describe("The version to restore (see google_firebase_rc_list_versions)."),
    expectedCurrentVersion: versionNumber.describe("The live version you expect to replace."),
  }),
  handler: async (ctx: any, args: any) => {
    const live = await getTemplate(ctx, args.projectId, undefined, args.template);
    const current = liveVersion(live);
    requireVersion(current, args.expectedCurrentVersion, "your expectedCurrentVersion");
    if (String(args.versionNumber) === current) throw new Error(`Version ${current} is already live. Nothing was changed.`);
    const target = await getTemplate(ctx, args.projectId, args.versionNumber, args.template);
    const problems = protectedViolations(live, target);
    if (problems.length) refuse(problems, "Not rolled back");
    const { body } = await fbSend(
      ctx,
      `${rcUrl(args.projectId, args.template)}:rollback`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json; UTF-8" },
        body: JSON.stringify({ versionNumber: String(args.versionNumber) }),
      },
      "write",
    );
    return {
      projectId: args.projectId,
      template: args.template ?? "client",
      rolledBack: true,
      previousVersion: current,
      version: versionInfo(body),
      ...diffKeys(diffTemplates(live, target)),
    };
  },
};

export const downloadDefaults = {
  name: "google_firebase_rc_download_defaults",
  description:
    "Download the live Remote Config template's default values as an in-app defaults file: XML for Android, PLIST for iOS, JSON for Web. Returns { format, content } with the file's text. Read-only.",
  integration: "google-firebase-remote-config",
  effect: "read",
  delegable: false,
  inputSchema: z.object({
    projectId,
    template: templateKind,
    format: z.enum(["XML", "PLIST", "JSON"]).describe("XML (Android), PLIST (iOS) or JSON (Web)."),
  }),
  handler: async (ctx: any, args: any) => {
    const { text } = await fbSend(ctx, `${rcUrl(args.projectId, args.template)}:downloadDefaults${query({ format: args.format })}`, undefined, "read");
    return { projectId: args.projectId, format: args.format, content: text };
  },
};

// Experiment and rollout IDs are short identifiers; anything else never reaches a URL.
const resourceId = (what: string) =>
  z
    .union([z.number().int().nonnegative(), z.string().regex(/^[A-Za-z0-9_-]{1,100}$/, `a ${what} ID`)])
    .describe(`The ${what} ID, as the list tool returns it.`);

const pageArgs = {
  pageSize: z.number().int().min(1).max(100).optional().describe("Default 50."),
  pageToken: z.string().optional(),
};

function lister(collection: "experiments" | "rollouts", name: string, what: string) {
  return {
    name,
    description: `List the Firebase ${what} that use Remote Config in a project (running or not). Returns { ${collection}, nextPageToken }. They can be created and changed only in the Firebase console. Read-only.`,
    integration: "google-firebase-remote-config",
    effect: "read" as const,
    delegable: false,
    inputSchema: z.object({ projectId, ...pageArgs }),
    handler: async (ctx: any, args: any) => {
      const url = `${await nsUrl(ctx, args.projectId, collection)}${query({ pageSize: args.pageSize ?? 50, pageToken: args.pageToken })}`;
      const { body: data } = await fbSend(ctx, url, undefined, collection === "experiments" ? "experiments" : "read");
      return { projectId: args.projectId, [collection]: data[collection] ?? [], nextPageToken: data.nextPageToken ?? null };
    },
  };
}

function deleter(collection: "experiments" | "rollouts", name: string, what: string, idField: string) {
  return {
    name,
    description: `Delete a Firebase ${what} (the only change Google's API allows; create and edit it in the Firebase console). Needs the Firebase Remote Config Admin role.`,
    integration: "google-firebase-remote-config",
    effect: "destructive" as const,
    delegable: false,
    inputSchema: z.object({ projectId, [idField]: resourceId(what) }),
    handler: async (ctx: any, args: any) => {
      const id = String(args[idField]);
      await fbSend(ctx, `${await nsUrl(ctx, args.projectId, collection)}/${encodeURIComponent(id)}`, { method: "DELETE" }, collection === "experiments" ? "experiments" : "write");
      return { projectId: args.projectId, deleted: true, [idField]: id };
    },
  };
}

export const listExperiments = lister("experiments", "google_firebase_rc_list_experiments", "A/B testing experiments");
export const listRollouts = lister("rollouts", "google_firebase_rc_list_rollouts", "Remote Config rollouts");
export const deleteExperiment = deleter("experiments", "google_firebase_rc_delete_experiment", "experiment", "experimentId");
export const deleteRollout = deleter("rollouts", "google_firebase_rc_delete_rollout", "rollout", "rolloutId");
