import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { disableAdminUser, enableAdminUser, revokeAdminUserKey, userStatus, type AdminUserDetail } from "../../../api";
import { APPROVALS_KEY } from "../ApprovalsTab";
import { Button } from "../../ui/Button";
import { Modal } from "../../ui/Modal";

type Kind = "disable" | "enable" | "revoke";

/**
 * The header actions for one account: Approve or Enable, Revoke API key and
 * Disable (each with a confirm where it is hard to undo). A change refreshes
 * the user, the list and the approvals queue (an approval closes the request).
 */
export function AccountActions({ user, label, self }: { user: AdminUserDetail; label: string; self: boolean }) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState<"disable" | "revoke" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const status = userStatus(user);

  const act = useMutation({
    mutationFn: (kind: Kind) =>
      kind === "disable" ? disableAdminUser(user.id) : kind === "enable" ? enableAdminUser(user.id) : revokeAdminUserKey(user.id),
    onSuccess: () => {
      setConfirm(null);
      setError(null);
      void qc.invalidateQueries({ queryKey: ["admin", "users"] });
      void qc.invalidateQueries({ queryKey: APPROVALS_KEY });
    },
    onError: (e) => {
      setConfirm(null);
      setError(e instanceof Error ? e.message : "Action failed");
    },
  });

  return (
    <div className="wb-user-head-side">
      <div className="wb-user-head-actions">
        {(status === "pending" || status === "disabled") && (
          <Button
            variant={status === "pending" ? "primary" : "outline"}
            size="sm"
            aria-label={`${status === "pending" ? "Approve" : "Enable"} ${label}`}
            disabled={act.isPending}
            onClick={() => act.mutate("enable")}
          >
            {status === "pending" ? "Approve" : "Enable"}
          </Button>
        )}
        {user.has_api_key && (
          <Button
            variant="outline"
            size="sm"
            className="wb-btn-danger-text"
            aria-label={`Revoke API key for ${label}`}
            onClick={() => setConfirm("revoke")}
          >
            Revoke API key
          </Button>
        )}
        {status !== "disabled" && !self && (
          <Button
            variant="outline"
            size="sm"
            className="wb-btn-danger-text"
            aria-label={`Disable ${label}`}
            onClick={() => setConfirm("disable")}
          >
            Disable
          </Button>
        )}
      </div>
      {error && <div className="ui-form-error" role="alert">{error}</div>}
      <Modal
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title={confirm === "disable" ? "Disable user" : "Revoke API key"}
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirm(null)}>Cancel</Button>
            <Button variant="danger" disabled={act.isPending} onClick={() => confirm && act.mutate(confirm)}>
              {confirm === "disable" ? "Disable" : "Revoke key"}
            </Button>
          </>
        }
      >
        {confirm === "disable" ? (
          <p>
            Disable {label}? They are signed out of the portal, and agents using their API key or OAuth login stop
            working. Their connections and files are kept, and you can enable them again.
          </p>
        ) : (
          <p>Revoke the API key for {label}? Agents using it stop working until they create a new one.</p>
        )}
      </Modal>
    </div>
  );
}
