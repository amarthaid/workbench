import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { db } from "../db";
import { activeProfiles, profileDirName, profilesBaseDir } from "../auth/profile-chromium";
import { adminScope, adminActor } from "./admin-scope";
import { registerAdminApprovalRoutes } from "../approvals/routes";
import { listUsers, getUserDetail, userExists, disableUser, enableUser, revokeUserKey } from "../admin/users";
import { searchAdminSpaces, listAdminSpaces, listUserSpaces } from "../admin/spaces";
import { getUserPermissions, grantPermission, resetPermission } from "../admin/permissions";
import {
  getUserIdentity,
  listAttributes,
  putAttribute,
  putUserIdentity,
  removeAttribute,
} from "../admin/identity";
import {
  getConfigView,
  setIntegrationEnabled,
  setBrowserBlockedDomains,
  setSessionTransferEnabled,
  setSpaceOrigins,
} from "../admin/config";
import { getInstanceInfo } from "../admin/instance";
import { adminActivity, adminActivityPayload } from "../admin/activity";
import { getConnectionStats, getUserConnections } from "../admin/connections";
import { listAllCustomApps } from "../admin/custom-apps";
import { listBrowserProfiles } from "../admin/profiles";
import { getUsageStats, getTopTools } from "../admin/stats";
import { getVaultStats } from "../admin/vault";
import { getFilesStats } from "../admin/files";
import { workspaceRoot } from "../workspace/dir";
import { userKey } from "../workspace/paths";

export async function registerAdminRoutes(app: FastifyInstance): Promise<void> {
  await adminScope(app, (scope) => {
    scope.get("/overview/instance", async () => getInstanceInfo());
    scope.get("/overview/activity", async (request, reply) => {
      const result = await adminActivity(request.query as Record<string, string | string[] | undefined>);
      if (!result.ok) return reply.status(400).send({ error: result.error });
      return result.page;
    });
    scope.get<{ Params: { id: string } }>("/overview/activity/:id/payload", async (request, reply) => {
      const result = await adminActivityPayload(adminActor(request), request.params.id);
      if (!result.ok) return reply.status(result.status).send({ error: result.error });
      return result.payload;
    });
    scope.get("/spaces", async (request, reply) => {
      const result = await listAdminSpaces(request.query as Record<string, string | string[] | undefined>);
      if (!result.ok) return reply.status(result.status).send({ error: result.error });
      return { spaces: result.spaces, has_more: result.has_more, next_cursor: result.next_cursor };
    });
    // The picker's search, by name prefix or title substring.
    scope.get("/spaces/search", async (request, reply) => {
      const result = await searchAdminSpaces(request.query as Record<string, string | string[] | undefined>);
      if (!result.ok) return reply.status(result.status).send({ error: result.error });
      return { spaces: result.spaces, has_more: result.has_more };
    });
    // Approvals for account.activate live here, behind the admin gate.
    registerAdminApprovalRoutes(scope);
    scope.get("/users", async (request) => {
      const { status } = request.query as { status?: string };
      return listUsers(500, status === "pending" || status === "active" || status === "disabled" ? status : undefined);
    });
    scope.get<{ Params: { id: string } }>("/users/:id", async (request, reply) => {
      const user = await getUserDetail(request.params.id);
      if (!user) return reply.status(404).send({ error: "user_not_found" });
      return user;
    });
    scope.get<{ Params: { id: string } }>("/users/:id/connections", async (request, reply) => {
      if (!(await userExists(request.params.id))) return reply.status(404).send({ error: "user_not_found" });
      return { connections: await getUserConnections(request.params.id) };
    });
    scope.get<{ Params: { id: string } }>("/users/:id/spaces", async (request, reply) => {
      if (!(await userExists(request.params.id))) return reply.status(404).send({ error: "user_not_found" });
      return listUserSpaces(request.params.id);
    });
    for (const [path, act] of [
      ["disable", disableUser],
      ["enable", enableUser],
      ["revoke-key", revokeUserKey],
    ] as const) {
      scope.post<{ Params: { id: string } }>(`/users/:id/${path}`, async (request, reply) => {
        const result = await act(adminActor(request), request.params.id);
        if (!result.ok) return reply.status(result.status).send({ error: result.error });
        return { ok: true };
      });
    }
    scope.get<{ Params: { id: string } }>("/users/:id/permissions", async (request, reply) => {
      const result = await getUserPermissions(request.params.id);
      if (!result.ok) return reply.status(result.status).send({ error: result.error });
      return result.view;
    });
    scope.put<{ Params: { id: string; capability: string }; Body: unknown }>(
      "/users/:id/permissions/:capability",
      async (request, reply) => {
        const { id, capability } = request.params;
        const result = await grantPermission(adminActor(request), id, capability, request.body);
        if (!result.ok) return reply.status(result.status).send({ error: result.error });
        return { ok: true };
      }
    );
    scope.delete<{ Params: { id: string; capability: string } }>(
      "/users/:id/permissions/:capability",
      async (request, reply) => {
        const { id, capability } = request.params;
        const result = await resetPermission(adminActor(request), id, capability);
        if (!result.ok) return reply.status(result.status).send({ error: result.error });
        return { ok: true };
      }
    );
    // Viewer identity: declared attributes, and per-user groups and values.
    scope.get("/identity/attributes", async () => {
      const result = await listAttributes();
      return { attributes: result.attributes };
    });
    scope.put<{ Params: { key: string }; Body: unknown }>("/identity/attributes/:key", async (request, reply) => {
      const result = await putAttribute(adminActor(request), request.params.key, request.body);
      if (!result.ok) return reply.status(result.status).send({ error: result.error });
      return { attribute: result.attribute };
    });
    scope.delete<{ Params: { key: string } }>("/identity/attributes/:key", async (request, reply) => {
      const result = await removeAttribute(adminActor(request), request.params.key);
      if (!result.ok) {
        return reply.status(result.status).send({ error: result.error, ...(result.spaces ? { spaces: result.spaces } : {}) });
      }
      return { ok: true };
    });
    scope.get<{ Params: { id: string } }>("/users/:id/identity", async (request, reply) => {
      const result = await getUserIdentity(request.params.id);
      if (!result.ok) return reply.status(result.status).send({ error: result.error });
      return result.view;
    });
    scope.put<{ Params: { id: string }; Body: unknown }>("/users/:id/identity", async (request, reply) => {
      const result = await putUserIdentity(adminActor(request), request.params.id, request.body);
      if (!result.ok) {
        return reply.status(result.status).send({ error: result.error, ...(result.key ? { key: result.key } : {}) });
      }
      return { ok: true };
    });
    scope.get("/config", async () => getConfigView());
    scope.put<{ Params: { name: string }; Body: unknown }>("/config/integrations/:name", async (request, reply) => {
      const result = await setIntegrationEnabled(adminActor(request), request.params.name, request.body);
      if (!result.ok) return reply.status(result.status).send({ error: result.error });
      return { ok: true };
    });
    scope.put<{ Body: unknown }>("/config/browser-blocked-domains", async (request, reply) => {
      const result = await setBrowserBlockedDomains(adminActor(request), request.body);
      if (!result.ok) return reply.status(result.status).send({ error: result.error, invalid: result.invalid });
      return { ok: true };
    });
    scope.put<{ Body: unknown }>("/config/session-transfer", async (request, reply) => {
      const result = await setSessionTransferEnabled(adminActor(request), request.body);
      if (!result.ok) return reply.status(result.status).send({ error: result.error });
      return { ok: true };
    });
    scope.put<{ Body: unknown }>("/space-origins", async (request, reply) => {
      const result = await setSpaceOrigins(adminActor(request), request.body);
      if (!result.ok) return reply.status(result.status).send({ error: result.error, message: result.message });
      return { space_origins: result.space_origins };
    });
    scope.get("/overview/stats", async () => getUsageStats());
    scope.get("/overview/top-tools", async () => getTopTools());
    scope.get("/vault", async () => getVaultStats());
    scope.get("/files", async () => {
      const users = await db.all<{ id: string; email: string | null }>("SELECT id, email FROM users");
      return getFilesStats({
        root: workspaceRoot(),
        emailByKey: new Map(users.map((u) => [userKey(u.id), u.email ?? null])),
      });
    });
    scope.get("/overview/connections", async () => getConnectionStats());
    scope.get("/overview/custom-apps", async () => listAllCustomApps());
    scope.get("/overview/browser-profiles", async () => {
      const base = profilesBaseDir();
      const users = await db.all<{ id: string; email: string | null }>("SELECT id, email FROM users");
      const emailByDirName = new Map(users.map((u) => [profileDirName(u.id), u.email ?? null]));
      const profiles = await listBrowserProfiles({
        baseDir: base,
        activeDirs: [...activeProfiles].map((userId) => join(base, profileDirName(userId))),
        emailByDirName,
      });
      // Cluster workers share one profiles volume, so this is the whole list.
      // Which profiles are live comes from the use-marker window, not from
      // this process's own handles.
      return { profiles };
    });
  });
}
