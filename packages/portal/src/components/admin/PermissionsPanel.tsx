import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  clearUserPermission,
  getUserPermissions,
  setUserPermission,
  type AdminPermission,
  type AdminUser,
} from "../../api";
import { shortDate } from "../../format";
import { Box, BoxRow } from "../ui/Box";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import { Segmented } from "../ui/Segmented";
import { CardBody } from "./CardBody";

// The capability whose reset strands Spaces that use it. Resetting it while
// the user has delegated Spaces asks first.
const DELEGATE_CAPABILITY = "spaces.delegate_access";

function opposite(p: AdminPermission) {
  return p.default === "deny" ? "allow" : "deny";
}

/**
 * One user's per-capability permissions: Allow (or Deny, for a default-allow
 * capability) or Default. Only the opposite of the default can be set; Default
 * removes the rule.
 */
export function PermissionsPanel({ user, label }: { user: AdminUser; label: string }) {
  const qc = useQueryClient();
  const queryKey = ["admin", "users", user.id, "permissions"];
  const { data, isLoading, isError, refetch } = useQuery({ queryKey, queryFn: () => getUserPermissions(user.id) });
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState<AdminPermission | null>(null);

  const change = useMutation({
    mutationFn: ({ p, to }: { p: AdminPermission; to: "rule" | "default" }) =>
      to === "rule" ? setUserPermission(user.id, p.capability, opposite(p)) : clearUserPermission(user.id, p.capability),
    onSuccess: () => {
      setError(null);
      setConfirmReset(null);
      void qc.invalidateQueries({ queryKey });
    },
    onError: (e) => {
      setConfirmReset(null);
      setError(e instanceof Error ? e.message : "Action failed");
    },
  });

  const choose = (p: AdminPermission, to: "rule" | "default") => {
    if (to === "default" && p.capability === DELEGATE_CAPABILITY && (data?.delegatedSpaces ?? 0) > 0) {
      setConfirmReset(p);
      return;
    }
    change.mutate({ p, to });
  };

  const n = data?.delegatedSpaces ?? 0;
  return (
    <div className="wb-perm-panel">
      <Box title="Permissions" action="Default follows the instance setting">
        <CardBody isLoading={isLoading} isError={isError} label="permissions" skeleton onRetry={() => void refetch()}>
          {error && <div className="ui-form-error" role="alert">{error}</div>}
          {data?.permissions.map((p) => {
            const rule = opposite(p);
            return (
              <BoxRow key={p.capability} className="wb-perm-row">
                <div className="wb-perm-text">
                  <span className="wb-perm-label">{p.label}</span>
                  <span className="wb-perm-desc">{p.description}</span>
                  <span className="wb-perm-desc">
                    {p.source === "rule"
                      ? `${rule === "allow" ? "Granted" : "Denied"} by ${p.grantedByEmail ?? p.grantedBy ?? "an admin"}${
                          p.grantedAt ? `, ${shortDate(p.grantedAt)}` : ""
                        }`
                      : `Default: ${p.default === "allow" ? "on" : "off"}`}
                  </span>
                </div>
                <Segmented
                  label={`${p.label} for ${label}`}
                  value={p.source === "rule" ? "rule" : "default"}
                  disabled={change.isPending}
                  options={[
                    { value: "rule", label: rule === "allow" ? "Allow" : "Deny" },
                    { value: "default", label: "Default" },
                  ]}
                  onChange={(to) => choose(p, to)}
                />
              </BoxRow>
            );
          })}
        </CardBody>
      </Box>
      <Modal
        open={confirmReset !== null}
        onClose={() => setConfirmReset(null)}
        title="Remove permission"
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirmReset(null)}>Cancel</Button>
            <Button
              variant="danger"
              disabled={change.isPending}
              onClick={() => confirmReset && change.mutate({ p: confirmReset, to: "default" })}
            >
              Set to Default
            </Button>
          </>
        }
      >
        <p>
          {label} has {n} {n === 1 ? "Space" : "Spaces"} using delegated access. They will stop working for viewers
          until it is allowed again.
        </p>
      </Modal>
    </div>
  );
}
