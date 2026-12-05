import { useState } from "react";
import { Button } from "../components/ui/Button";
import { Badge } from "../components/ui/Badge";
import { Input, Select } from "../components/ui/Input";
import {
  SpaceApiError,
  previewSpaceAction,
  type SpaceAction,
  type SpaceActionParam,
  type SpaceActionPreview,
} from "../spaces-api";

const ROW_LIMIT = 20;

function show(v: unknown): string {
  if (v === null || v === undefined) return "";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** The typed value for one param input, or undefined when it was left empty. */
function coerce(def: SpaceActionParam, raw: string | boolean | undefined): unknown {
  if (def.type === "boolean") return raw === true;
  if (raw === undefined || raw === "") return undefined;
  if (def.type === "integer" || def.type === "number") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : raw;
  }
  return raw;
}

function ParamInput({
  action,
  name,
  def,
  value,
  onChange,
}: {
  action: string;
  name: string;
  def: SpaceActionParam;
  value: string | boolean | undefined;
  onChange: (v: string | boolean) => void;
}) {
  const label = `${name} for ${action}`;
  let control;
  if (def.type === "enum" && def.values) {
    control = (
      <Select className="ui-select" aria-label={label} value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value)}>
        <option value="">{def.optional ? "Not set" : "Choose"}</option>
        {def.values.map((v) => (
          <option key={v} value={v}>{v}</option>
        ))}
      </Select>
    );
  } else if (def.type === "boolean") {
    control = (
      <input type="checkbox" aria-label={label} checked={value === true} onChange={(e) => onChange(e.target.checked)} />
    );
  } else if (def.type === "integer" || def.type === "number") {
    control = (
      <Input
        type="number"
        aria-label={label}
        min={def.min}
        max={def.max}
        step={def.type === "integer" ? 1 : "any"}
        value={typeof value === "string" ? value : ""}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  } else {
    control = (
      <Input
        type="text"
        aria-label={label}
        maxLength={def.maxLength}
        value={typeof value === "string" ? value : ""}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  return (
    <label className="space-preview-param">
      <span className="ui-field-label">
        {name}
        {def.optional ? " (optional)" : ""}
      </span>
      {control}
    </label>
  );
}

function Rows({ rows }: { rows: unknown[] }) {
  const shown = rows.slice(0, ROW_LIMIT);
  const cols = Array.from(
    new Set(shown.flatMap((r) => (r && typeof r === "object" ? Object.keys(r as Record<string, unknown>) : [])))
  );
  if (shown.length === 0) return <p className="space-muted">No rows.</p>;
  return (
    <>
      <div className="wb-scroll space-preview-scroll" tabIndex={0} role="region" aria-label="Preview rows">
        <table className="ui-table space-preview-table">
          <thead>
            <tr>{cols.map((c) => <th key={c} scope="col">{c}</th>)}</tr>
          </thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={i}>
                {cols.map((c) => <td key={c}>{show((r as Record<string, unknown>)[c])}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > ROW_LIMIT && <p className="space-muted">Showing the first {ROW_LIMIT} of {rows.length} rows.</p>}
    </>
  );
}

function Outcome({ data }: { data: SpaceActionPreview }) {
  const o = data.outcome;
  if (!o.ok) {
    return (
      <div className="ui-form-error" role="alert">
        <span className="wb-mono space-preview-code">{o.code}</span> {o.message}
        {o.param ? ` (parameter ${o.param})` : ""}
      </div>
    );
  }
  const body = o.body as Record<string, unknown>;
  if (Array.isArray(body.rows)) return <Rows rows={body.rows} />;
  if (body.result && typeof body.result === "object") {
    return (
      <table className="ui-table space-preview-table" aria-label="Preview result">
        <tbody>
          {Object.entries(body.result as Record<string, unknown>).map(([k, v]) => (
            <tr key={k}>
              <th scope="row">{k}</th>
              <td>{show(v)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }
  return <p className="space-muted">The action ran and returned no data.</p>;
}

/** Owner: run a read action as another person and see what they would get. */
export function ActionPreview({ spaceName, action }: { spaceName: string; action: SpaceAction }) {
  const [email, setEmail] = useState("");
  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<SpaceActionPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const params = Object.entries(action.params ?? {});

  const run = async () => {
    const out: Record<string, unknown> = {};
    for (const [name, def] of params) {
      const v = coerce(def, values[name]);
      if (v !== undefined) out[name] = v;
    }
    setBusy(true);
    setError(null);
    try {
      setData(await previewSpaceAction(spaceName, { action: action.name, ...(params.length ? { params: out } : {}), as: email.trim() }));
    } catch (e) {
      setData(null);
      setError(
        e instanceof SpaceApiError
          ? e.code === "USER_NOT_FOUND"
            ? "No one with that email can open this Space."
            : `${e.code}: ${e.message}`
          : "Could not run the preview. Try again."
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-preview" role="group" aria-label={`Preview ${action.name} as a viewer`}>
      <div className="space-preview-form">
        <label className="space-preview-param">
          <span className="ui-field-label">Preview as</span>
          <Input
            type="email"
            aria-label={`Preview ${action.name} as`}
            placeholder="dev@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        {params.map(([name, def]) => (
          <ParamInput
            key={name}
            action={action.name}
            name={name}
            def={def}
            value={values[name]}
            onChange={(v) => setValues((prev) => ({ ...prev, [name]: v }))}
          />
        ))}
        <Button variant="outline" size="sm" onClick={() => void run()} disabled={busy || email.trim() === ""}>
          {busy ? "Running..." : "Run"}
        </Button>
      </div>
      {error && <div className="ui-form-error" role="alert">{error}</div>}
      {data && (
        <div className="space-preview-result" aria-live="polite">
          <dl className="space-preview-identity">
            <dt>Email</dt>
            <dd>{data.viewer.email}</dd>
            {data.viewer.groups !== undefined && (
              <>
                <dt>Groups</dt>
                <dd>
                  {data.viewer.groups.length === 0 ? (
                    <span className="space-muted">None</span>
                  ) : (
                    <span className="wb-chip-row">{data.viewer.groups.map((g) => <Badge key={g}>{g}</Badge>)}</span>
                  )}
                </dd>
              </>
            )}
            {Object.keys(data.viewer.attrs).length > 0 && (
              <>
                <dt>Attributes</dt>
                <dd>
                  <span className="wb-chip-row">
                    {Object.entries(data.viewer.attrs).map(([k, v]) => (
                      <Badge key={k}>{`${k}: ${Array.isArray(v) ? v.join(", ") : v}`}</Badge>
                    ))}
                  </span>
                </dd>
              </>
            )}
          </dl>
          {data.stats && <p className="space-muted">{data.stats.returned} of {data.stats.scanned} rows</p>}
          <Outcome data={data} />
          {data.compared && data.compared.length > 0 && (
            <table className="ui-table space-preview-table" aria-label="Compared values">
              <thead>
                <tr>
                  <th scope="col">Field</th>
                  <th scope="col">Row value</th>
                  <th scope="col">Viewer value</th>
                  <th scope="col"><span className="ui-sr-only">Match</span></th>
                </tr>
              </thead>
              <tbody>
                {data.compared.map((c) => (
                  <tr key={c.field}>
                    <td>{c.field}</td>
                    <td className="wb-mono">{show(c.row_value)}</td>
                    <td className="wb-mono">{show(c.viewer_value)}</td>
                    <td>{c.matches === false ? <Badge variant="orange">Differs</Badge> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}
