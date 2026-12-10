// The one place an audit event becomes rows. Used by the inline destination,
// by the Kafka publisher's fallback and by the consumer, so all three write
// the same thing and de-duplicate the same way.
import type { AuditEvent } from "@a-workbench/shared";
import type { DbExecutor } from "../db-adapter";

/**
 * Insert `event` into `audit_log` (and `audit_payload` when it carries
 * captured arguments or a result). An event that is already stored, by its
 * `event_id`, is left alone: delivery from Kafka is at-least-once, and a
 * publish that timed out may have been written both by the fallback and by the
 * consumer.
 */
export async function insertAuditEvent(
  x: DbExecutor,
  event: AuditEvent,
  opts: { payloadBestEffort?: boolean } = {}
): Promise<"inserted" | "duplicate"> {
  const params = [
    event.event_id ?? null,
    event.user_id,
    event.user_email ?? null,
    event.source_ip ?? null,
    event.user_agent ?? null,
    event.auth_method ?? null,
    event.client_id ?? null,
    event.client_name ?? null,
    event.actor_user_id ?? null,
    event.actor_email ?? null,
    event.integration ?? null,
    event.tool ?? null,
    event.action,
    // A real boolean, not 1/0: `success` is BOOLEAN and PostgreSQL rejects
    // an integer for it.
    event.success,
    event.error ?? null,
    event.duration_ms ?? null,
    Math.floor(new Date(event.timestamp).getTime() / 1000),
    event.account ?? null,
    event.space_action ?? null,
  ];
  // A NULL event_id never conflicts (rows written before the column existed).
  const row = await x.get<{ id: number | string }>(
    `INSERT INTO audit_log (event_id, user_id, user_email, source_ip, user_agent, auth_method, client_id, client_name,
         actor_user_id, actor_email, integration, tool, action, success, error, duration_ms, created_at, account, space_action)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING id`,
    params
  );
  if (!row) return "duplicate";
  if (event.args === undefined && event.result === undefined) return "inserted";
  try {
    await insertPayload(x, Number(row.id), event);
  } catch (e) {
    // Outside a transaction the audit row is already written, and losing its
    // payload must not fail the tool call. Inside one, the caller decides.
    if (!opts.payloadBestEffort) throw e;
    console.error("[audit] payload write failed:", e instanceof Error ? e.message : e);
  }
  return "inserted";
}

async function insertPayload(x: DbExecutor, auditId: number, event: AuditEvent): Promise<void> {
  await x.run(
    `INSERT INTO audit_payload (audit_id, args, args_truncated, args_bytes, result, result_truncated, result_bytes)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      auditId,
      event.args ?? null,
      !!event.args_truncated,
      event.args_bytes ?? null,
      event.result ?? null,
      !!event.result_truncated,
      event.result_bytes ?? null,
    ]
  );
}
