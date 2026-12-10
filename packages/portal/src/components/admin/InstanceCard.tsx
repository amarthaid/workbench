import { useQuery } from "@tanstack/react-query";
import { fetchAdminInstance } from "../../api";
import { Box } from "../ui/Box";
import { DataTable } from "../ui/DataTable";
import { ADMIN_STALE_MS, CardBody } from "./CardBody";

// Expiry sweeps run in the worker by default. Ten minutes without one means
// nobody is running them.
function schedulerLabel(mode: "worker" | "inline", age: number | null): string {
  const where = mode === "worker" ? "worker" : "web processes";
  if (age === null) return `${where}, never ran`;
  if (age > 600) return `${where}, last ran ${Math.round(age / 60)} min ago (stalled)`;
  return `${where}, running`;
}

function auditLabel(d: { audit_stored: boolean; audit_log_dest: string; audit_writer: "inline" | "consumer" }): string {
  if (!d.audit_stored) return `${d.audit_log_dest} (not in database)`;
  // Through Kafka, rows appear once the consumer has stored them.
  return d.audit_writer === "consumer" ? `${d.audit_log_dest} (written by the Kafka consumer)` : d.audit_log_dest;
}

export default function InstanceCard() {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["admin", "instance"],
    queryFn: fetchAdminInstance,
    staleTime: ADMIN_STALE_MS,
  });
  const rows: [string, string | number][] = data
    ? [
        ["Version", data.version],
        ["Database", data.db_backend],
        ["Cluster", data.cluster_enabled ? "On" : "Off"],
        ["Scheduler", schedulerLabel(data.scheduler_mode, data.scheduler_last_run_seconds)],
        ["Audit log", auditLabel(data)],
        ["Users", data.user_count],
        // The allowlist's length, not a count of users who have admin sessions.
        ["Allowlisted admins", data.admin_count],
      ]
    : [];
  return (
    <Box title="Instance">
      <CardBody isLoading={isLoading} isError={isError} label="instance info">
        <DataTable
          caption="Instance settings"
          head={
            <tr>
              <th scope="col">Setting</th>
              <th scope="col">Value</th>
            </tr>
          }
        >
          {rows.map(([k, v]) => (
            <tr key={k}>
              <th scope="row">{k}</th>
              <td>{v}</td>
            </tr>
          ))}
        </DataTable>
      </CardBody>
    </Box>
  );
}
