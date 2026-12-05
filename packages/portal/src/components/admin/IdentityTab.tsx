import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AdminIdentityError,
  deleteIdentityAttribute,
  listIdentityAttributes,
  putIdentityAttribute,
  type IdentityAttributeDef,
} from "../../api";
import { Badge } from "../ui/Badge";
import { Box } from "../ui/Box";
import { Button } from "../ui/Button";
import { DataTable } from "../ui/DataTable";
import { EmptyState } from "../ui/EmptyState";
import { Input } from "../ui/Input";
import { Modal } from "../ui/Modal";
import { RowAction } from "../ui/RowActions";
import { Segmented } from "../ui/Segmented";
import { TagInput } from "../ui/TagInput";
import { ADMIN_STALE_MS, CardBody } from "./CardBody";

type AttrType = IdentityAttributeDef["type"];

interface Form {
  /** The key being edited, or null when adding. */
  editing: string | null;
  key: string;
  label: string;
  type: AttrType;
  allowed: string[];
  claim: string;
}

const BLANK: Form = { editing: null, key: "", label: "", type: "string", allowed: [], claim: "" };

// Which field a refused save belongs under.
const FIELD_OF: Record<string, keyof Pick<Form, "key" | "label" | "type" | "allowed" | "claim">> = {
  invalid_key: "key",
  invalid_label: "label",
  invalid_type: "type",
  ATTRIBUTE_TYPE_LOCKED: "type",
  invalid_allowed_values: "allowed",
  invalid_idp_claim: "claim",
};

/**
 * Admin > Identity: the attributes a Space action may read from a viewer
 * (department, region, an id in another system). An attribute must be
 * declared here before an admin can set it or an action can reference it.
 */
export default function IdentityTab() {
  const qc = useQueryClient();
  const { data, isLoading, isError } = useQuery({
    queryKey: ["admin", "identity", "attributes"],
    queryFn: listIdentityAttributes,
    staleTime: ADMIN_STALE_MS,
  });
  const [form, setForm] = useState<Form | null>(null);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [confirm, setConfirm] = useState<IdentityAttributeDef | null>(null);
  const [blocked, setBlocked] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = () => qc.invalidateQueries({ queryKey: ["admin", "identity", "attributes"] });

  const save = useMutation({
    mutationFn: (f: Form) =>
      putIdentityAttribute(f.key.trim(), {
        label: f.label.trim(),
        type: f.type,
        allowed_values: f.allowed.length > 0 ? f.allowed : null,
        idp_claim: f.claim.trim() === "" ? null : f.claim.trim(),
      }),
    onSuccess: () => {
      setForm(null);
      setErrors({});
      void refresh();
    },
    onError: (e) => {
      const field = e instanceof AdminIdentityError ? FIELD_OF[e.code] : undefined;
      if (field && e instanceof Error) setErrors({ [field]: e.message });
      else setErrors({ form: e instanceof Error ? e.message : "Action failed" });
    },
  });

  const remove = useMutation({
    mutationFn: (key: string) => deleteIdentityAttribute(key),
    onSuccess: () => {
      setConfirm(null);
      setBlocked(null);
      setError(null);
      void refresh();
    },
    onError: (e) => {
      if (e instanceof AdminIdentityError && e.code === "ATTRIBUTE_IN_USE") {
        setBlocked(e.spaces ?? []);
      } else {
        setConfirm(null);
        setError(e instanceof Error ? e.message : "Action failed");
      }
    },
  });

  const attrs = data?.attributes ?? [];
  const patch = (p: Partial<Form>) => setForm((f) => (f ? { ...f, ...p } : f));
  const closeForm = () => {
    setForm(null);
    setErrors({});
  };
  const closeConfirm = () => {
    setConfirm(null);
    setBlocked(null);
  };

  return (
    <>
      {error && <div className="ui-form-error" role="alert">{error}</div>}
      <Box
        title="Identity attributes"
        action={<Button size="sm" onClick={() => setForm({ ...BLANK })}>Add attribute</Button>}
      >
        <CardBody isLoading={isLoading} isError={isError} label="identity attributes">
          {attrs.length === 0 ? (
            <EmptyState message="No attributes are declared yet." />
          ) : (
            <DataTable
              caption="Declared identity attributes"
              head={
                <tr>
                  <th scope="col">Key</th>
                  <th scope="col">Label</th>
                  <th scope="col">Type</th>
                  <th scope="col">Allowed values</th>
                  <th scope="col">Provider claim</th>
                  <th scope="col"><span className="ui-sr-only">Actions</span></th>
                </tr>
              }
            >
              {attrs.map((a) => (
                <tr key={a.key}>
                  <td><span className="wb-mono">{a.key}</span></td>
                  <td>{a.label}</td>
                  <td>{a.type === "string" ? "Text" : "List"}</td>
                  <td>
                    {a.allowed_values ? (
                      <span className="wb-chip-row">{a.allowed_values.map((v) => <Badge key={v}>{v}</Badge>)}</span>
                    ) : (
                      <span className="space-muted">Any</span>
                    )}
                  </td>
                  <td>{a.idp_claim ? <span className="wb-mono">{a.idp_claim}</span> : <span className="space-muted">Admin only</span>}</td>
                  <td>
                    <div className="wb-user-actions">
                      <RowAction
                        aria-label={`Edit ${a.key}`}
                        onClick={() =>
                          setForm({
                            editing: a.key,
                            key: a.key,
                            label: a.label,
                            type: a.type,
                            allowed: a.allowed_values ?? [],
                            claim: a.idp_claim ?? "",
                          })
                        }
                      >
                        Edit
                      </RowAction>
                      <RowAction danger aria-label={`Delete ${a.key}`} onClick={() => setConfirm(a)}>
                        Delete
                      </RowAction>
                    </div>
                  </td>
                </tr>
              ))}
            </DataTable>
          )}
        </CardBody>
      </Box>

      <Modal
        open={form !== null}
        onClose={closeForm}
        title={form?.editing ? `Edit ${form.editing}` : "Add attribute"}
        footer={
          <>
            <Button variant="outline" onClick={closeForm}>Cancel</Button>
            <Button disabled={save.isPending || !form || !form.key.trim() || !form.label.trim()} onClick={() => form && save.mutate(form)}>
              {save.isPending ? "Saving..." : "Save"}
            </Button>
          </>
        }
      >
        {form && (
          <div className="wb-attr-form">
            {errors.form && <div className="ui-form-error" role="alert">{errors.form}</div>}
            <label className="ui-field">
              <span className="ui-field-label">Key</span>
              <Input
                aria-label="Key"
                value={form.key}
                disabled={form.editing !== null}
                placeholder="department"
                state={errors.key ? "error" : "default"}
                onChange={(e) => patch({ key: e.target.value })}
              />
              {errors.key && <div className="ui-form-error" role="alert">{errors.key}</div>}
            </label>
            <label className="ui-field">
              <span className="ui-field-label">Label</span>
              <Input
                aria-label="Label"
                value={form.label}
                placeholder="Department"
                state={errors.label ? "error" : "default"}
                onChange={(e) => patch({ label: e.target.value })}
              />
              {errors.label && <div className="ui-form-error" role="alert">{errors.label}</div>}
            </label>
            <div className="ui-field">
              <span className="ui-field-label">Type</span>
              <Segmented<AttrType>
                label="Type"
                value={form.type}
                options={[
                  { value: "string", label: "Text" },
                  { value: "string[]", label: "List" },
                ]}
                onChange={(type) => patch({ type })}
              />
              {errors.type && <div className="ui-form-error" role="alert">{errors.type}</div>}
            </div>
            <div className="ui-field">
              <span className="ui-field-label">Allowed values (optional)</span>
              <TagInput
                label="Allowed values"
                value={form.allowed}
                onChange={(allowed) => patch({ allowed })}
                placeholder="Leave empty to allow any value"
              />
              {errors.allowed && <div className="ui-form-error" role="alert">{errors.allowed}</div>}
            </div>
            <label className="ui-field">
              <span className="ui-field-label">Provider claim (optional)</span>
              <Input
                aria-label="Provider claim"
                value={form.claim}
                placeholder="department"
                state={errors.claim ? "error" : "default"}
                onChange={(e) => patch({ claim: e.target.value })}
              />
              {errors.claim && <div className="ui-form-error" role="alert">{errors.claim}</div>}
            </label>
          </div>
        )}
      </Modal>

      <Modal
        open={confirm !== null}
        onClose={closeConfirm}
        title="Delete attribute"
        footer={
          <>
            <Button variant="outline" onClick={closeConfirm}>Cancel</Button>
            <Button
              variant="danger"
              disabled={remove.isPending || blocked !== null}
              onClick={() => confirm && remove.mutate(confirm.key)}
            >
              Delete
            </Button>
          </>
        }
      >
        <p>
          Delete <span className="wb-mono">{confirm?.key}</span>? Values admins set for it are removed too.
        </p>
        {blocked && (
          <div className="ui-form-error" role="alert">
            Spaces still use this attribute. Change them first.
            <ul className="wb-attr-spaces" aria-label="Spaces using this attribute">
              {blocked.map((s) => <li key={s}><Badge variant="red">{s}</Badge></li>)}
            </ul>
          </div>
        )}
      </Modal>
    </>
  );
}
