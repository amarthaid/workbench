import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AdminIdentityError,
  getUserIdentity,
  putUserIdentity,
  type AdminUser,
  type IdentityAttributeDef,
  type UserIdentity,
} from "../../api";
import { relativeTime } from "../../format";
import { Badge } from "../ui/Badge";
import { Box, BoxRow } from "../ui/Box";
import { Button } from "../ui/Button";
import { Input, Select } from "../ui/Input";
import { TagInput } from "../ui/TagInput";
import { CardBody } from "./CardBody";

type Value = string | string[];
interface Draft {
  groups: string[];
  attrs: Record<string, Value>;
}

/** The server stores epoch milliseconds; a value that small is seconds. */
function syncedLabel(at: number | null): string {
  if (at === null) return "Never synced";
  return `Last synced ${relativeTime(at > 1e11 ? Math.floor(at / 1000) : at)}`;
}

function fromServer(data: UserIdentity): Draft {
  const attrs: Record<string, Value> = {};
  for (const a of data.attributes) if (a.source === "admin") attrs[a.key] = a.value;
  return { groups: data.groups.filter((g) => g.source === "admin").map((g) => g.name), attrs };
}

const show = (v: Value) => (Array.isArray(v) ? v.join(", ") : v);

function AttributeEditor({
  def,
  value,
  label,
  error,
  onChange,
}: {
  def: IdentityAttributeDef;
  value: Value | undefined;
  label: string;
  error?: string;
  onChange: (v: Value) => void;
}) {
  const allowed = def.allowed_values;
  let control;
  if (def.type === "string[]") {
    const list = Array.isArray(value) ? value : [];
    control = allowed ? (
      <fieldset className="wb-chip-row" aria-label={label}>
        {allowed.map((a) => (
          <label key={a} className="ui-tag">
            <input
              type="checkbox"
              checked={list.includes(a)}
              onChange={(e) => onChange(e.target.checked ? [...list, a] : list.filter((x) => x !== a))}
            />
            {a}
          </label>
        ))}
      </fieldset>
    ) : (
      <TagInput label={label} value={list} onChange={onChange} placeholder="Type a value, press Enter" />
    );
  } else {
    const text = typeof value === "string" ? value : "";
    control = allowed ? (
      <Select className="ui-select" aria-label={label} value={text} state={error ? "error" : "default"} onChange={(e) => onChange(e.target.value)}>
        <option value="">Not set</option>
        {allowed.map((a) => (
          <option key={a} value={a}>{a}</option>
        ))}
      </Select>
    ) : (
      <Input aria-label={label} value={text} state={error ? "error" : "default"} onChange={(e) => onChange(e.target.value)} />
    );
  }
  return (
    <div className="wb-identity-cell">
      {control}
      {error && <div className="ui-form-error" role="alert">{error}</div>}
    </div>
  );
}

/**
 * One user's identity as the Space actions see it: what the identity provider
 * sent at sign-in (read-only) and what an admin set (editable, replaces the
 * admin rows on Save).
 */
export function IdentityPanel({ user, label }: { user: AdminUser; label: string }) {
  const qc = useQueryClient();
  const queryKey = ["admin", "users", user.id, "identity"];
  const { data, isLoading, isError, refetch } = useQuery({ queryKey, queryFn: () => getUserIdentity(user.id) });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (data) setDraft(fromServer(data));
  }, [data]);

  const save = useMutation({
    mutationFn: (d: Draft) => {
      const attributes: Record<string, Value> = {};
      for (const [k, v] of Object.entries(d.attrs)) {
        if (Array.isArray(v) ? v.length > 0 : v !== "") attributes[k] = v;
      }
      return putUserIdentity(user.id, { groups: d.groups, attributes });
    },
    onSuccess: () => {
      setError(null);
      setFieldErrors({});
      setSaved(true);
      void qc.invalidateQueries({ queryKey });
    },
    onError: (e) => {
      setSaved(false);
      if (e instanceof AdminIdentityError && e.key) setFieldErrors({ [e.key]: e.message });
      else setFieldErrors({});
      setError(e instanceof AdminIdentityError && e.key ? null : e instanceof Error ? e.message : "Action failed");
    },
  });

  const providerGroups = data?.groups.filter((g) => g.source === "idp") ?? [];
  const providerAttrs = data?.attributes.filter((a) => a.source === "idp") ?? [];
  const providerByKey = new Map(providerAttrs.map((a) => [a.key, a.value]));
  const defs = data?.definitions ?? [];

  const edit = (patch: Partial<Draft>) => {
    setSaved(false);
    setDraft((d) => (d ? { ...d, ...patch } : d));
  };

  return (
    <div className="wb-identity-panel" id={`identity-${user.id}`}>
      <Box title="From sign-in" action={data ? syncedLabel(data.synced_at) : undefined}>
        <CardBody isLoading={isLoading} isError={isError} label="identity" skeleton onRetry={() => void refetch()}>
          <div className="wb-identity-block">
            <span className="wb-identity-sub">Groups</span>
            {providerGroups.length === 0 ? (
              <span className="space-muted">None</span>
            ) : (
              <span className="wb-chip-row">
                {providerGroups.map((g) => <Badge key={g.name}>{`idp:${g.name}`}</Badge>)}
              </span>
            )}
            <span className="wb-identity-sub">Attributes</span>
            {providerAttrs.length === 0 ? (
              <span className="space-muted">None</span>
            ) : (
              <span className="wb-chip-row">
                {providerAttrs.map((a) => <Badge key={a.key}>{`${a.key}: ${show(a.value)}`}</Badge>)}
              </span>
            )}
          </div>
        </CardBody>
      </Box>

      {draft && (
        <Box title="Set by an admin" action="Replaces what an admin set before">
          {error && <div className="ui-form-error" role="alert">{error}</div>}
          <BoxRow className="wb-identity-row">
            <span className="ui-field-label">Groups</span>
            <TagInput
              label={`Groups for ${label}`}
              prefix="wb:"
              value={draft.groups}
              onChange={(groups) => edit({ groups })}
              placeholder="Type a group name, press Enter"
            />
          </BoxRow>
          {defs.length === 0 ? (
            <BoxRow>
              <span className="space-muted">No attributes are declared yet. Declare them on the Identity tab.</span>
            </BoxRow>
          ) : (
            defs.map((def) => {
              const mine = draft.attrs[def.key];
              const has = Array.isArray(mine) ? mine.length > 0 : !!mine;
              const theirs = providerByKey.get(def.key);
              return (
                <BoxRow key={def.key} className="wb-identity-row">
                  <span className="ui-field-label">
                    {def.label} <span className="wb-mono">{def.key}</span>
                  </span>
                  <div className="wb-identity-cell">
                    <AttributeEditor
                      def={def}
                      value={mine}
                      label={`${def.label} for ${label}`}
                      error={fieldErrors[def.key]}
                      onChange={(v) => {
                        setFieldErrors((prev) => {
                          const { [def.key]: _drop, ...rest } = prev;
                          return rest;
                        });
                        edit({ attrs: { ...draft.attrs, [def.key]: v } });
                      }}
                    />
                    {has && theirs !== undefined && (
                      <span className="wb-identity-sub">Overrides the sign-in value ({show(theirs)})</span>
                    )}
                  </div>
                </BoxRow>
              );
            })
          )}
          <div className="wb-identity-foot">
            {saved && <span className="space-muted" role="status">Saved</span>}
            <Button disabled={save.isPending} onClick={() => save.mutate(draft)}>
              {save.isPending ? "Saving..." : "Save identity"}
            </Button>
          </div>
        </Box>
      )}
    </div>
  );
}
