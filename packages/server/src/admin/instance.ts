import { config } from "../config";
import { db } from "../db";
import { auditStored } from "../audit/query";
import { auditThroughKafka, parseAuditDest } from "../audit/destinations";
import { readVersion } from "../version";
import { secondsSinceLastRun } from "../scheduler/runner";

export interface InstanceInfo {
  version: string;
  db_backend: "postgres";
  cluster_enabled: boolean;
  /** Normalised AUDIT_LOG_DEST, e.g. "db" or "db,kafka". */
  audit_log_dest: string;
  audit_stored: boolean;
  /** Who writes audit_log: this server as part of the call, or the Kafka consumer. */
  audit_writer: "inline" | "consumer";
  user_count: number;
  admin_count: number;
  /** Where expiry sweeps run, and how long ago any job last started (null: never). */
  scheduler_mode: "worker" | "inline";
  scheduler_last_run_seconds: number | null;
}

const VERSION = readVersion();

export async function getInstanceInfo(): Promise<InstanceInfo> {
  const row = await db.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM users");
  return {
    version: VERSION,
    db_backend: db.dialect,
    cluster_enabled: !!config.CLUSTER_ENABLED,
    audit_log_dest: parseAuditDest(config.AUDIT_LOG_DEST).join(","),
    audit_stored: auditStored(),
    audit_writer: auditThroughKafka() ? "consumer" : "inline",
    user_count: Number(row?.n ?? 0),
    // A count, not the list: the allowlist is not for display.
    admin_count: (config.ADMIN_EMAILS ?? []).length,
    scheduler_mode: config.SCHEDULER_MODE,
    scheduler_last_run_seconds: await secondsSinceLastRun(db).catch(() => null),
  };
}
