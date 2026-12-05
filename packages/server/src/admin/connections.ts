import { db } from "../db";
import { registry } from "../plugins/registry";

/**
 * The one rule for "needs reconnect": the access token has expired and there is
 * no refresh token to renew it. A cookie or API-key connection has a null
 * expires_at and never matches. The overview counts and the per-user page both
 * use this, so they agree. Takes one bound parameter: now, in unix seconds.
 */
export const NEEDS_RECONNECT_SQL = "(expires_at IS NOT NULL AND expires_at < ? AND refresh_token IS NULL)";

export interface ConnectionRow {
  integration: string;
  connected: number;
  needs_reconnect: number;
}

/**
 * Connected-user counts per integration. `connections` records no refresh
 * failure, so "needs reconnect" means the access token has expired and there is
 * no refresh token to renew it. A cookie or API-key connection has a null
 * expires_at and never counts. Custom-app connections (`custom:<id>`) are
 * listed on their own card, so they are left out here.
 */
export async function getConnectionStats(
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<{ integrations: ConnectionRow[] }> {
  const rows = await db.all<{
    integration: string;
    connected: number | string;
    needs_reconnect: number | string | null;
  }>(
    `SELECT integration,
            COUNT(DISTINCT user_id) AS connected,
            COUNT(DISTINCT CASE WHEN ${NEEDS_RECONNECT_SQL} THEN user_id END) AS needs_reconnect
       FROM connections
      WHERE integration NOT LIKE ?
      GROUP BY integration
      ORDER BY integration`,
    [nowSeconds, "custom:%"]
  );
  return {
    integrations: rows.map((r) => ({
      integration: r.integration,
      connected: Number(r.connected),
      needs_reconnect: Number(r.needs_reconnect ?? 0),
    })),
  };
}

export interface UserConnection {
  integration: string;
  integration_name: string;
  status: "connected" | "needs_reconnect";
  /** Unix seconds. */
  connected_at: number;
}

/**
 * One user's connections, one row per stored connection (several for one
 * integration with MULTI_ACCOUNT_ENABLED). Deliberately thin: no label, remote
 * id, scope, expiry or any token or cookie field, so nothing identifies the
 * remote account. Custom-app connections (`custom:<id>`) are left out: they
 * have their own count (custom_app_count) and card. Sorted by display name.
 */
export async function getUserConnections(
  userId: string,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<UserConnection[]> {
  const rows = await db.all<{
    integration: string;
    needs_reconnect: number | boolean | string;
    connected_at: number | string | null;
  }>(
    `SELECT integration,
            CASE WHEN ${NEEDS_RECONNECT_SQL} THEN 1 ELSE 0 END AS needs_reconnect,
            created_at AS connected_at
       FROM connections
      WHERE user_id = ? AND integration NOT LIKE ?
      ORDER BY integration, id`,
    [nowSeconds, userId, "custom:%"]
  );
  const nameOf = (id: string) => registry.listAllIntegrations().find((i) => i.name === id)?.displayName || id;
  return rows
    .map((r) => ({
      integration: r.integration,
      integration_name: nameOf(r.integration),
      status: Number(r.needs_reconnect) === 1 ? ("needs_reconnect" as const) : ("connected" as const),
      connected_at: Number(r.connected_at ?? 0),
    }))
    .sort(
      (a, b) =>
        a.integration_name.localeCompare(b.integration_name) || a.integration.localeCompare(b.integration)
    );
}
