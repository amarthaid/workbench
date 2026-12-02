import { z } from "zod";

const BASE = "https://api.atlassian.com/ex/jira/cloud-id/rest/api/3";
const AGILE_BASE = "https://api.atlassian.com/ex/jira/cloud-id/rest/agile/1.0";

/** Wrap plain text in a minimal Atlassian Document Format doc (one paragraph). */
function textToAdf(text: string) {
  return {
    type: "doc",
    version: 1,
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text }],
      },
    ],
  };
}

/**
 * Extract plain text from an Atlassian Document Format node. Simple recursive
 * walk: text nodes contribute their text, hardBreaks become newlines, and
 * block containers (doc, lists, blockquote) join children with newlines.
 */
function adfToText(node: any): string {
  if (node == null || typeof node !== "object") return "";
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  const children = Array.isArray(node.content) ? node.content.map(adfToText) : [];
  const joinWithNewline = new Set(["doc", "bulletList", "orderedList", "blockquote", "listItem"]);
  return children.join(joinWithNewline.has(node.type) ? "\n" : "");
}

const SEARCH_DEFAULT_FIELDS = ["summary", "status", "assignee", "priority", "updated"];

/** Map one raw issue (with .fields) to a slim row for the requested field list. */
function shapeIssueRow(issue: any, requestedFields: string[]) {
  const f = issue.fields ?? {};
  const row: any = { key: issue.key, id: issue.id };
  const extras: Record<string, unknown> = {};
  for (const field of requestedFields) {
    switch (field) {
      case "summary":
        row.summary = f.summary;
        break;
      case "status":
        row.status = f.status?.name;
        break;
      case "assignee":
        row.assignee = f.assignee?.displayName;
        break;
      case "priority":
        row.priority = f.priority?.name;
        break;
      case "updated":
        row.updated = f.updated;
        break;
      default:
        extras[field] = f[field];
    }
  }
  if (Object.keys(extras).length) row.fields = extras;
  return row;
}

export const createIssue = {
  name: "jira_create_issue",
  description:
    "Create a Jira issue and return its { id, key, self }. description is plain text (wrapped in ADF automatically); issueType defaults to \"Task\". Find a valid projectKey with jira_list_projects first. Pass fields to include additional or required custom fields (e.g. { \"customfield_10016\": { \"id\": \"123\" } }) — keys in fields are merged in, with named args taking precedence on conflict.",
  integration: "atlassian-jira",
  effect: "write",
  inputSchema: z.object({
    projectKey: z.string(),
    summary: z.string(),
    description: z.string().optional(),
    issueType: z.string().default("Task"),
    fields: z.record(z.string(), z.unknown()).optional(),
  }),
  handler: async (ctx: any, args: any) => {
    const fields: Record<string, unknown> = {
      ...(args.fields ?? {}),
      project: { key: args.projectKey },
      summary: args.summary,
      issuetype: { name: args.issueType },
    };
    if (args.description !== undefined) fields.description = textToAdf(args.description);
    const res = await ctx.http(`${BASE}/issue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields }),
    });
    return res.json();
  },
};

export const searchIssues = {
  name: "jira_search_issues",
  description:
    "Search Jira issues with a JQL query; returns slim rows { key, id, summary, status, assignee, priority, updated } plus nextPageToken for paging (maxResults defaults to 10). Pass fields to request other fields (returned raw under each row's fields). Use jira_get_issue for one issue's full detail including description.",
  integration: "atlassian-jira",
  effect: "read",
  inputSchema: z.object({
    jql: z.string(),
    maxResults: z.number().default(10),
    nextPageToken: z.string().optional(),
    fields: z.array(z.string()).optional(),
  }),
  handler: async (ctx: any, args: any) => {
    // CHANGE-2046: legacy /rest/api/3/search was removed; use /search/jql.
    // /search/jql returns bare IDs unless fields are requested, so always
    // send a fields param (defaulting to a useful slim set).
    const requestedFields: string[] = args.fields?.length ? args.fields : SEARCH_DEFAULT_FIELDS;
    const params = new URLSearchParams();
    params.set("jql", args.jql);
    params.set("maxResults", String(args.maxResults));
    if (args.nextPageToken) params.set("nextPageToken", args.nextPageToken);
    params.set("fields", requestedFields.join(","));
    const res = await ctx.http(`${BASE}/search/jql?${params}`);
    const data = await res.json();
    return {
      issues: (data.issues ?? []).map((issue: any) => shapeIssueRow(issue, requestedFields)),
      nextPageToken: data.nextPageToken,
    };
  },
};

export const getIssue = {
  name: "jira_get_issue",
  description:
    "Get one Jira issue by key as { key, id, summary, status, assignee, reporter, priority, issueType, created, updated, description (plain text extracted from ADF), labels, parent, url }. Pass fields to additionally get specific raw fields (e.g. customfield_*) under fields. Use jira_search_issues to find issues by JQL first.",
  integration: "atlassian-jira",
  effect: "read",
  inputSchema: z.object({
    issueKey: z.string(),
    fields: z.array(z.string()).optional(),
  }),
  handler: async (ctx: any, args: any) => {
    const res = await ctx.http(`${BASE}/issue/${args.issueKey}`);
    const data = await res.json();
    const f = data.fields ?? {};
    const out: any = {
      key: data.key,
      id: data.id,
      summary: f.summary,
      status: f.status?.name,
      assignee: f.assignee?.displayName,
      reporter: f.reporter?.displayName,
      priority: f.priority?.name,
      issueType: f.issuetype?.name,
      created: f.created,
      updated: f.updated,
      description: f.description ? adfToText(f.description) : undefined,
      labels: f.labels,
      parent: f.parent?.key,
      url: data.self,
    };
    if (args.fields?.length) {
      out.fields = Object.fromEntries(args.fields.map((name: string) => [name, f[name]]));
    }
    return out;
  },
};

export const searchUsers = {
  name: "jira_search_users",
  description:
    "Search Jira users by name or email; returns slim rows { accountId, displayName, emailAddress, active } (maxResults defaults to 10). Use the accountId with jira_update_issue's assigneeAccountId to assign issues.",
  integration: "atlassian-jira",
  effect: "read",
  inputSchema: z.object({
    query: z.string(),
    maxResults: z.number().default(10),
  }),
  handler: async (ctx: any, args: any) => {
    const params = new URLSearchParams();
    params.set("query", args.query);
    params.set("maxResults", String(args.maxResults));
    const res = await ctx.http(`${BASE}/user/search?${params}`);
    const data = await res.json();
    return (Array.isArray(data) ? data : []).map((u: any) => ({
      accountId: u.accountId,
      displayName: u.displayName,
      emailAddress: u.emailAddress,
      active: u.active,
    }));
  },
};

export const getBoards = {
  name: "jira_get_boards",
  description:
    "List Jira agile boards as { boards: [{ id, name, type, projectKey }], total, isLast }; optionally filter by projectKey (maxResults defaults to 50). Requires the read:board-scope:jira-software scope — reconnect Jira if this returns 401.",
  integration: "atlassian-jira",
  effect: "read",
  inputSchema: z.object({
    projectKey: z.string().optional(),
    maxResults: z.number().default(50),
    startAt: z.number().default(0),
  }),
  handler: async (ctx: any, args: any) => {
    const params = new URLSearchParams();
    if (args.projectKey) params.set("projectKeyOrId", args.projectKey);
    params.set("maxResults", String(args.maxResults));
    params.set("startAt", String(args.startAt));
    const res = await ctx.http(`${AGILE_BASE}/board?${params}`);
    const data = await res.json();
    return {
      boards: (data.values ?? []).map((b: any) => ({
        id: b.id,
        name: b.name,
        type: b.type,
        projectKey: b.location?.projectKey,
      })),
      total: data.total,
      isLast: data.isLast,
    };
  },
};

export const getProjectTypes = {
  name: "jira_project_types",
  description:
    "List the Jira project types available on this site as slim rows { key, formattedKey, type } (icons stripped). Rarely needed — use jira_list_projects to discover actual projects and their keys.",
  integration: "atlassian-jira",
  effect: "read",
  inputSchema: z.object({}),
  handler: async (ctx: any, _args: any) => {
    const res = await ctx.http(`${BASE}/project/type`);
    const data = await res.json();
    return (Array.isArray(data) ? data : []).map((t: any) => ({
      key: t.key,
      formattedKey: t.formattedKey,
      type: t.type,
    }));
  },
};

export const updateIssue = {
  name: "jira_update_issue",
  description:
    "Update a Jira issue's summary, description (plain text, wrapped in ADF), assignee (assigneeAccountId from jira_search_users), and/or labels — only the args you pass are changed; returns { success: true }. To change status use jira_transition_issue instead (status is not a field). Pass fields to set additional custom fields (e.g. { \"customfield_10016\": { \"id\": \"123\" } }) — named args take precedence on conflict.",
  integration: "atlassian-jira",
  effect: "write",
  inputSchema: z.object({
    issueKey: z.string(),
    summary: z.string().optional(),
    description: z.string().optional(),
    assigneeAccountId: z.string().optional(),
    labels: z.array(z.string()).optional(),
    fields: z.record(z.string(), z.unknown()).optional(),
  }),
  handler: async (ctx: any, args: any) => {
    const fields: Record<string, unknown> = { ...(args.fields ?? {}) };
    if (args.summary !== undefined) fields.summary = args.summary;
    if (args.description !== undefined) fields.description = textToAdf(args.description);
    if (args.assigneeAccountId !== undefined) fields.assignee = { accountId: args.assigneeAccountId };
    if (args.labels !== undefined) fields.labels = args.labels;
    const res = await ctx.http(`${BASE}/issue/${args.issueKey}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields }),
    });
    if (res.status === 204) return { success: true };
    return res.json();
  },
};

export const getTransitions = {
  name: "jira_get_transitions",
  description:
    "List the status transitions currently available for an issue as [{ id, name, toStatus }] — transitions depend on the issue's current status and workflow. Call this first to get the id required by jira_transition_issue.",
  integration: "atlassian-jira",
  effect: "read",
  inputSchema: z.object({
    issueKey: z.string(),
  }),
  handler: async (ctx: any, args: any) => {
    const res = await ctx.http(`${BASE}/issue/${args.issueKey}/transitions`);
    const data = await res.json();
    return (data.transitions ?? []).map((t: any) => ({
      id: t.id,
      name: t.name,
      toStatus: t.to?.name,
    }));
  },
};

export const transitionIssue = {
  name: "jira_transition_issue",
  description:
    "Move a Jira issue to another status by applying a workflow transition; returns { success: true }. transitionId must come from jira_get_transitions for the same issue (ids vary per workflow and current status).",
  integration: "atlassian-jira",
  effect: "destructive",
  inputSchema: z.object({
    issueKey: z.string(),
    transitionId: z.string(),
  }),
  handler: async (ctx: any, args: any) => {
    const res = await ctx.http(`${BASE}/issue/${args.issueKey}/transitions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transition: { id: args.transitionId } }),
    });
    if (res.status === 204) return { success: true };
    return res.json();
  },
};

export const addComment = {
  name: "jira_add_comment",
  description:
    "Add a comment to a Jira issue; body is plain text (wrapped in ADF automatically). Returns { id, created } of the new comment — use jira_get_comments to read the thread.",
  integration: "atlassian-jira",
  effect: "write",
  inputSchema: z.object({
    issueKey: z.string(),
    body: z.string(),
  }),
  handler: async (ctx: any, args: any) => {
    const res = await ctx.http(`${BASE}/issue/${args.issueKey}/comment`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: textToAdf(args.body) }),
    });
    const data = await res.json();
    return { id: data.id, created: data.created };
  },
};

export const getComments = {
  name: "jira_get_comments",
  description:
    "Read the comments on a Jira issue as slim rows { id, author, body (plain text extracted from ADF), created }, oldest first (maxResults defaults to 10). Use jira_add_comment to reply.",
  integration: "atlassian-jira",
  effect: "read",
  inputSchema: z.object({
    issueKey: z.string(),
    maxResults: z.number().default(10),
  }),
  handler: async (ctx: any, args: any) => {
    const params = new URLSearchParams();
    params.set("maxResults", String(args.maxResults));
    const res = await ctx.http(`${BASE}/issue/${args.issueKey}/comment?${params}`);
    const data = await res.json();
    return (data.comments ?? []).map((c: any) => ({
      id: c.id,
      author: c.author?.displayName,
      body: c.body ? adfToText(c.body) : undefined,
      created: c.created,
    }));
  },
};

export const listProjects = {
  name: "jira_list_projects",
  description:
    "List the Jira projects you can see as slim rows { key, id, name, projectTypeKey } (maxResults defaults to 25); pass query to filter by name/key. The standard way to discover a projectKey for jira_create_issue or JQL.",
  integration: "atlassian-jira",
  effect: "read",
  inputSchema: z.object({
    query: z.string().optional(),
    maxResults: z.number().default(25),
  }),
  handler: async (ctx: any, args: any) => {
    const params = new URLSearchParams();
    params.set("maxResults", String(args.maxResults));
    if (args.query) params.set("query", args.query);
    const res = await ctx.http(`${BASE}/project/search?${params}`);
    const data = await res.json();
    return {
      projects: (data.values ?? []).map((p: any) => ({
        key: p.key,
        id: p.id,
        name: p.name,
        projectTypeKey: p.projectTypeKey,
      })),
      total: data.total,
      isLast: data.isLast,
    };
  },
};

export const getCreateMeta = {
  name: "jira_get_create_meta",
  description:
    "Return the fields required (and allowed) when creating a Jira issue. Pass projectKey and optionally issueType to scope the result. Each field entry includes { fieldId, name, required, schema, allowedValues } — use the fieldId as the key and an allowedValues entry's id/value as the value in jira_create_issue's fields arg.",
  integration: "atlassian-jira",
  effect: "read",
  inputSchema: z.object({
    projectKey: z.string(),
    issueType: z.string().optional(),
  }),
  handler: async (ctx: any, args: any) => {
    // Fetch issue types for the project (returns their field schemas inline).
    const res = await ctx.http(`${BASE}/issue/createmeta/${args.projectKey}/issuetypes`);
    const data = await res.json();
    const issueTypes: any[] = data.issueTypes ?? data.values ?? [];

    const target = args.issueType
      ? issueTypes.filter((t: any) => t.name.toLowerCase() === args.issueType!.toLowerCase())
      : issueTypes;

    // For each matching issue type, fetch its field schema.
    const results = await Promise.all(
      target.map(async (issueType: any) => {
        const fr = await ctx.http(
          `${BASE}/issue/createmeta/${args.projectKey}/issuetypes/${issueType.id}`
        );
        const fd = await fr.json();
        const fields = (fd.fields ?? fd.values ?? []).map((f: any) => ({
          fieldId: f.fieldId,
          name: f.name,
          required: f.required,
          schema: f.schema,
          allowedValues: f.allowedValues?.map((v: any) => ({
            id: v.id,
            value: v.value ?? v.name,
          })),
        }));
        return { issueType: issueType.name, issueTypeId: issueType.id, fields };
      })
    );

    return results;
  },
};

const SITE = "https://api.atlassian.com/ex/jira/cloud-id";
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

/** Throw a readable error for a failed Jira response (non-2xx). */
async function jiraFail(res: any, label: string): Promise<never> {
  let detail = "";
  try {
    const body = await res.json();
    detail = body?.errorMessages?.[0] ?? Object.values(body?.errors ?? {})[0] ?? "";
  } catch {
    // empty or non-JSON body
  }
  throw new Error(`${label}: ${res.status}${detail ? ` ${detail}` : ""}`);
}

export const getChangelog = {
  name: "jira_get_changelog",
  description:
    "Read the change history of a Jira issue as { entries: [{ author, created, items: [{ field, from, to }] }], startAt, total, isLast }, oldest first. from and to are readable strings (for example status names), null when empty. Page with startAt (maxResults defaults to 25). Use it to answer who changed a field and when; use jira_get_comments for the discussion.",
  integration: "atlassian-jira",
  effect: "read",
  inputSchema: z.object({
    issueKey: z.string(),
    maxResults: z.number().default(25),
    startAt: z.number().default(0),
  }),
  handler: async (ctx: any, args: any) => {
    const params = new URLSearchParams();
    params.set("maxResults", String(args.maxResults));
    params.set("startAt", String(args.startAt));
    const res = await ctx.http(`${BASE}/issue/${encodeURIComponent(args.issueKey)}/changelog?${params}`);
    if (res.status >= 400) await jiraFail(res, "jira_get_changelog");
    const data = await res.json();
    return {
      entries: (data.values ?? []).map((h: any) => ({
        author: h.author?.displayName,
        created: h.created,
        items: (h.items ?? []).map((i: any) => ({
          field: i.field,
          from: i.fromString ?? null,
          to: i.toString ?? null,
        })),
      })),
      startAt: data.startAt,
      total: data.total,
      isLast: data.isLast,
    };
  },
};

export const listLinkTypes = {
  name: "jira_list_link_types",
  description:
    "List the issue link types this Jira site allows as [{ name, inward, outward }], for example { name: \"Blocks\", inward: \"is blocked by\", outward: \"blocks\" }. Call this first to get a valid linkType name for jira_link_issues.",
  integration: "atlassian-jira",
  effect: "read",
  inputSchema: z.object({}),
  handler: async (ctx: any, _args: any) => {
    const res = await ctx.http(`${BASE}/issueLinkType`);
    if (res.status >= 400) await jiraFail(res, "jira_list_link_types");
    const data = await res.json();
    return (data.issueLinkTypes ?? []).map((t: any) => ({
      name: t.name,
      inward: t.inward,
      outward: t.outward,
    }));
  },
};

export const linkIssues = {
  name: "jira_link_issues",
  description:
    "Link two Jira issues; returns { success: true }. linkType is a link type name from jira_list_link_types (for example \"Blocks\"). Direction: outwardIssue is the one that reads the type's outward text, so with Blocks, outwardIssue blocks inwardIssue. Optional comment (plain text) is added to the link. Both issues are given by key (for example PROJ-1).",
  integration: "atlassian-jira",
  effect: "write",
  inputSchema: z.object({
    linkType: z.string(),
    inwardIssue: z.string(),
    outwardIssue: z.string(),
    comment: z.string().optional(),
  }),
  handler: async (ctx: any, args: any) => {
    const body: any = {
      type: { name: args.linkType },
      inwardIssue: { key: args.inwardIssue },
      outwardIssue: { key: args.outwardIssue },
    };
    if (args.comment) body.comment = { body: textToAdf(args.comment) };
    const res = await ctx.http(`${BASE}/issueLink`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status >= 400) await jiraFail(res, "jira_link_issues");
    return { success: true };
  },
};

export const getAttachmentContent = {
  name: "jira_get_attachment_content",
  description:
    "Download a Jira attachment by its id and return { id, mimetype, size, base64 } with the raw bytes base64-encoded. Files over 5 MB are refused with an error. Get attachment ids by calling jira_get_issue with fields [\"attachment\"] (each entry has an id). Use it for small files such as screenshots, logs and documents.",
  integration: "atlassian-jira",
  effect: "read",
  inputSchema: z.object({
    attachmentId: z.string(),
  }),
  handler: async (ctx: any, args: any) => {
    const res = await ctx.http(`${BASE}/attachment/content/${encodeURIComponent(args.attachmentId)}`);
    if (!res.ok) throw new Error(`jira_get_attachment_content: download failed with ${res.status}`);
    const tooBig = (n: number) =>
      new Error(
        `jira_get_attachment_content: attachment is ${n} bytes, over the 5 MB limit. Open it in Jira instead.`
      );
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES) throw tooBig(declared);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > MAX_ATTACHMENT_BYTES) throw tooBig(buf.byteLength);
    return {
      id: args.attachmentId,
      mimetype: res.headers.get("content-type") || undefined,
      size: buf.byteLength,
      base64: buf.toString("base64"),
    };
  },
};

export const getDevStatus = {
  name: "jira_get_dev_status",
  description:
    "Get the pull requests, branches or commits linked to a Jira issue by its development tool. issueKey is the usual key (resolved to the numeric id for you). applicationType is the connected tool: bitbucket, github or stash (Bitbucket Server). dataType picks the result: pullrequest returns { pullRequests: [{ id, title, status, url, author, sourceBranch, destinationBranch, lastUpdate }] }, branch returns { branches: [{ name, url, repository }] }, repository returns { repositories: [{ name, url, commits: [{ id, message, author, timestamp, url }] }] }. Uses Jira's dev-status endpoint, which is not part of the documented REST API, so it can return errors or empty results if the dev tool is not linked to the site.",
  integration: "atlassian-jira",
  effect: "read",
  inputSchema: z.object({
    issueKey: z.string(),
    applicationType: z.enum(["bitbucket", "github", "stash"]),
    dataType: z.enum(["pullrequest", "branch", "repository"]).default("pullrequest"),
  }),
  handler: async (ctx: any, args: any) => {
    const issueRes = await ctx.http(`${BASE}/issue/${encodeURIComponent(args.issueKey)}?fields=summary`);
    const issue: any = issueRes.status >= 400 ? {} : await issueRes.json();
    if (!issue.id) throw new Error(`jira_get_dev_status: could not resolve issue ${args.issueKey}`);
    const params = new URLSearchParams();
    params.set("issueId", String(issue.id));
    params.set("applicationType", args.applicationType);
    params.set("dataType", args.dataType);
    const res = await ctx.http(`${SITE}/rest/dev-status/latest/issue/detail?${params}`);
    if (res.status >= 400) await jiraFail(res, "jira_get_dev_status");
    const data = await res.json();
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      throw new Error(`jira_get_dev_status: ${data.errors[0]}`);
    }
    const detail: any[] = data.detail ?? [];
    const out: any = { issueKey: args.issueKey, issueId: String(issue.id) };
    if (args.dataType === "pullrequest") {
      out.pullRequests = detail
        .flatMap((d) => d.pullRequests ?? [])
        .map((p: any) => ({
          id: p.id,
          title: p.name,
          status: p.status,
          url: p.url,
          author: p.author?.name,
          sourceBranch: p.source?.branch,
          destinationBranch: p.destination?.branch,
          lastUpdate: p.lastUpdate,
        }));
    } else if (args.dataType === "branch") {
      out.branches = detail
        .flatMap((d) => d.branches ?? [])
        .map((b: any) => ({ name: b.name, url: b.url, repository: b.repository?.name }));
    } else {
      out.repositories = detail
        .flatMap((d) => d.repositories ?? [])
        .map((r: any) => ({
          name: r.name,
          url: r.url,
          commits: (r.commits ?? []).map((c: any) => ({
            id: c.displayId ?? c.id,
            message: c.message,
            author: c.author?.name,
            timestamp: c.authorTimestamp,
            url: c.url,
          })),
        }));
    }
    return out;
  },
};
