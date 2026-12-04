import { z } from "zod";
import {
  diffTemplates,
  groupSummary,
  keysMatching,
  restrictTemplate,
  selectParameters,
  versionInfo,
  type RcTemplate,
} from "./rc-core";

// Every tool calls Google as the connected user (ctx.http), so what it can read
// is bounded by that person's own Firebase/IAM roles; the plugin only ever
// sends GET. Every URL is built from these two fixed hosts: ctx.http() applies
// no host guard to oauth2 integrations, so no tool may take a URL from its input.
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

/** An error message an agent can act on, from a Google API error response. */
export function firebaseApiError(status: number, body: any, text: string): string {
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
  } else if (status === 403) {
    hint =
      " Your Google account has no permission for this: reading Remote Config needs a role such as Firebase Remote Config Viewer on the project (ask a project owner).";
  } else if (status === 404) {
    hint = " Check the project ID, and any version number with google_firebase_rc_list_versions.";
  }
  return `Firebase API error ${status}${e?.status ? ` ${e.status}` : ""}: ${message}.${hint}`;
}

/** A GET with the connected user's own grant. */
async function fbGet(ctx: any, url: string): Promise<any> {
  const res: Response = await ctx.http(url);
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: keep the text for the error message.
  }
  if (!res.ok) throw new Error(firebaseApiError(res.status, body, text));
  return body ?? {};
}

function query(params: Record<string, string | number | boolean | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

async function getTemplate(ctx: any, id: string, version?: number | string): Promise<RcTemplate> {
  return fbGet(ctx, `${RC}/${projectPath(id)}/remoteConfig${query({ versionNumber: version })}`);
}

// Every tool is `delegable: false`: a Space never runs them with its owner's access,
// only with each viewer's own. Each person, viewer or agent reads Remote Config
// with the Google access their own roles give them; an owner never lends theirs.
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
    versionNumber: versionNumber.optional().describe("A past version (see google_firebase_rc_list_versions). Default: the live template."),
    ...paramFilter,
    namesOnly: z.boolean().optional().describe("Return keys with group and valueType only, no values. Default false."),
  }),
  handler: async (ctx: any, args: any) => {
    const t = await getTemplate(ctx, args.projectId, args.versionNumber);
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
    pageSize: z.number().int().min(1).max(300).optional().describe("Default 20."),
    pageToken: z.string().optional(),
    endVersionNumber: versionNumber.optional().describe("Newest version to include."),
    startTime: z.string().optional().describe("RFC 3339 timestamp: only versions published at or after it."),
    endTime: z.string().optional().describe("RFC 3339 timestamp: only versions published before it."),
  }),
  handler: async (ctx: any, args: any) => {
    const data = await fbGet(
      ctx,
      `${RC}/${projectPath(args.projectId)}/remoteConfig:listVersions${query({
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
    "Compare two Remote Config versions of a Firebase project. Returns { from, to, summary, added, removed, changed, conditions }: parameters added or removed, parameters whose default value, conditional values, type, description or group changed (with both sides), and conditions added, removed, changed or reordered. toVersion defaults to the live template. Narrow it with keys, prefix or group. Read-only.",
  integration: "google-firebase-remote-config",
  effect: "read",
  delegable: false,
  inputSchema: z.object({
    projectId,
    fromVersion: versionNumber.describe("The older version."),
    toVersion: versionNumber.optional().describe("The newer version. Default: the live template."),
    ...paramFilter,
  }),
  handler: async (ctx: any, args: any) => {
    const [a, b] = await Promise.all([
      getTemplate(ctx, args.projectId, args.fromVersion),
      getTemplate(ctx, args.projectId, args.toVersion),
    ]);
    const filtered = args.keys?.length || args.prefix || args.group !== undefined;
    const keys = filtered ? keysMatching({ keys: args.keys, prefix: args.prefix, group: args.group }, a, b) : null;
    const diff = keys ? diffTemplates(restrictTemplate(a, keys), restrictTemplate(b, keys)) : diffTemplates(a, b);
    return { projectId: args.projectId, from: versionInfo(a), to: versionInfo(b), ...diff };
  },
};
