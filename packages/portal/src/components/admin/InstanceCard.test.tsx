import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, within } from "@testing-library/react";
import { renderWithClient } from "../../test-utils";
import InstanceCard from "./InstanceCard";

const api = vi.hoisted(() => ({ fetchAdminInstance: vi.fn() }));
vi.mock("../../api", () => api);

const info = {
  version: "0.30.0",
  db_backend: "postgres",
  cluster_enabled: false,
  audit_log_dest: "db",
  audit_stored: true,
  audit_writer: "inline",
  user_count: 3,
  admin_count: 1,
  scheduler_mode: "worker",
  scheduler_last_run_seconds: 12,
};

// Block body: an arrow that returns the mock makes vitest run it as a teardown
// hook, which calls the mock again after the test.
beforeEach(() => {
  api.fetchAdminInstance.mockReset();
});

describe("InstanceCard", () => {
  it("shows version, database, cluster, audit log and counts", async () => {
    api.fetchAdminInstance.mockResolvedValue(info);
    renderWithClient(<InstanceCard />);
    const table = await screen.findByRole("table", { name: "Instance settings" });
    const rows = within(table).getAllByRole("row").map((r) => r.textContent);
    expect(rows).toEqual(
      expect.arrayContaining(["Version0.30.0", "Databasepostgres", "ClusterOff", "Audit logdb", "Users3", "Allowlisted admins1"])
    );
  });

  it("says when the audit log is written by the Kafka consumer", async () => {
    api.fetchAdminInstance.mockResolvedValue({ ...info, audit_log_dest: "db,kafka", audit_writer: "consumer" });
    renderWithClient(<InstanceCard />);
    expect(await screen.findByText("db,kafka (written by the Kafka consumer)")).toBeInTheDocument();
  });

  it("says when audit events are not stored in the database", async () => {
    api.fetchAdminInstance.mockResolvedValue({ ...info, audit_log_dest: "stdout", audit_stored: false });
    renderWithClient(<InstanceCard />);
    expect(await screen.findByText("stdout (not in database)")).toBeInTheDocument();
  });

  it("says where the scheduler runs and flags one that stopped", async () => {
    api.fetchAdminInstance.mockResolvedValue(info);
    const first = renderWithClient(<InstanceCard />);
    expect(await screen.findByText("worker, running")).toBeInTheDocument();
    first.unmount();
    api.fetchAdminInstance.mockResolvedValue({ ...info, scheduler_last_run_seconds: 1800 });
    const second = renderWithClient(<InstanceCard />);
    expect(await screen.findByText("worker, last ran 30 min ago (stalled)")).toBeInTheDocument();
    second.unmount();
    api.fetchAdminInstance.mockResolvedValue({ ...info, scheduler_mode: "inline", scheduler_last_run_seconds: null });
    renderWithClient(<InstanceCard />);
    expect(await screen.findByText("web processes, never ran")).toBeInTheDocument();
  });

  it("shows a loading state, then an error state", async () => {
    api.fetchAdminInstance.mockRejectedValue(new Error("boom"));
    renderWithClient(<InstanceCard />);
    expect(screen.getByText("Loading instance info…")).toBeInTheDocument();
    expect(await screen.findByText("Couldn't load instance info.")).toBeInTheDocument();
    // Exactly one fetch: a rejection that resolved to undefined on a second call
    // would otherwise hide a double-fetch.
    expect(api.fetchAdminInstance).toHaveBeenCalledTimes(1);
  });
});
