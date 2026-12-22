import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

export const metricsRegistry = new Registry();

collectDefaultMetrics({ register: metricsRegistry });

export const httpRequestsTotal = new Counter({
  name: "workbench_http_requests_total",
  help: "Total HTTP requests handled",
  labelNames: ["method", "route", "status", "integration"] as const,
  registers: [metricsRegistry],
});

export const httpRequestDuration = new Histogram({
  name: "workbench_http_request_duration_seconds",
  help: "HTTP request duration in seconds",
  labelNames: ["method", "route", "status", "integration"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metricsRegistry],
});

export const toolExecutionsTotal = new Counter({
  name: "workbench_tool_executions_total",
  help: "Total tool executions via execute_tool / execute_tools",
  labelNames: ["integration", "tool", "success"] as const,
  registers: [metricsRegistry],
});

export const toolExecutionDuration = new Histogram({
  name: "workbench_tool_execution_duration_seconds",
  help: "Tool execution duration in seconds",
  labelNames: ["integration", "tool", "success"] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [metricsRegistry],
});

// The audit log through Kafka (src/audit/kafka.ts, src/audit/consumer.ts).
// Zero unless AUDIT_LOG_DEST lists kafka.
export const auditKafkaSent = new Counter({
  name: "workbench_audit_kafka_sent_total",
  help: "Audit events acknowledged by Kafka",
  registers: [metricsRegistry],
});

export const auditKafkaErrors = new Counter({
  name: "workbench_audit_kafka_send_errors_total",
  help: "Audit events Kafka did not acknowledge in time (each is written to the database directly)",
  registers: [metricsRegistry],
});

export const auditKafkaFallback = new Counter({
  name: "workbench_audit_kafka_fallback_total",
  help: "Audit events written without Kafka: to the database (db), or to stdout when that failed too",
  labelNames: ["to"] as const,
  registers: [metricsRegistry],
});

export const auditConsumerEvents = new Counter({
  name: "workbench_audit_consumer_events_total",
  help: "Messages the audit consumer handled: inserted, duplicate, skipped (not marked for storing), invalid",
  labelNames: ["result"] as const,
  registers: [metricsRegistry],
});

export const auditConsumerLag = new Gauge({
  name: "workbench_audit_consumer_lag",
  help: "Messages behind the end of the partition after the consumer's last stored batch",
  labelNames: ["partition"] as const,
  registers: [metricsRegistry],
});

export const schedulerJobRuns = new Counter({
  name: "workbench_scheduler_job_runs_total",
  help: "Scheduler jobs this process claimed and ran, by job and result",
  labelNames: ["job", "result"] as const,
  registers: [metricsRegistry],
});

export const notificationsTotal = new Counter({
  name: "workbench_notifications_total",
  help: "Notification deliveries by channel, event and result (sent, skipped, failed, dropped)",
  labelNames: ["channel", "event", "result"] as const,
  registers: [metricsRegistry],
});

export const notificationsQueueDepth = new Gauge({
  name: "workbench_notifications_queue_depth",
  help: "Notifications waiting to be sent",
  registers: [metricsRegistry],
});

// Host lease on the shared browser profiles volume (src/auth/profile-lease.ts).
export const browserHostLeaseFailures = new Gauge({
  name: "workbench_browser_host_lease_refresh_failures",
  help: "Consecutive failed refreshes of this process's host lease (0 when the last one succeeded); at 3 or more other servers may soon treat its browser locks as stale",
  registers: [metricsRegistry],
});

// Space rooms (src/spaces/rooms): the only thing rooms count. No audit rows.
export const roomJoinsTotal = new Counter({
  name: "workbench_space_room_joins_total",
  help: "Joins of a Space room by a tab (a rejoin of a room it is already in is not counted)",
  registers: [metricsRegistry],
});
