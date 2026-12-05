import { useEffect, useRef, useState, type ReactNode } from "react";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import type { SpaceAction } from "../spaces-api";
import { effectLabel } from "./ToolList";
import { ActionPreview } from "./ActionPreview";
import {
  FLAG_NOTES,
  asDef,
  describeUnchecked,
  describeParams,
  describeReturns,
  describeScope,
  describeWhen,
  splitTemplate,
  toolOf,
} from "./action-words";

export const ACTIONS_NEEDED = "Delegated access needs actions. Ask your agent to redeploy this Space with actions.";
export const ORG_DATA_NOTE = "People who can edit the underlying data can change which rows belong to whom.";

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-review-line">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Template({ text }: { text: string }) {
  return (
    <code className="space-review-template">
      {splitTemplate(text).map((part, i) =>
        part.marker ? (
          <mark key={i} className="space-slot">{part.text}</mark>
        ) : (
          <span key={i}>{part.text}</span>
        )
      )}
    </code>
  );
}

function ActionCard({
  spaceName,
  action,
  failedRows,
  uncheckedReason,
}: {
  spaceName: string;
  action: SpaceAction;
  /** CANARY_FAILED: rows this action returned for a viewer who does not exist. */
  failedRows?: number;
  /** CANARY_UNCHECKED: why the canary could not check this action. */
  uncheckedReason?: string;
}) {
  const [open, setOpen] = useState(false);
  const def = asDef(action.definition);
  const effect = effectLabel(action);
  const scope = def ? describeScope(def) : null;
  const params = describeParams(def?.params ?? action.params);
  const returns = describeReturns(def?.result);
  const noWhen = action.flags.includes("no_when") || !def?.when;
  const notes = action.flags.filter((f) => FLAG_NOTES[f]);
  const json = def ? JSON.stringify(def, null, 2) : null;
  const panelId = `space-review-def-${action.name}`;

  return (
    <article className="space-review-card" aria-label={`Action ${action.name}`}>
      <header className="space-review-head">
        <span className="space-tool-text">
          <span className="wb-mono">{action.name}</span>
          {action.description && <span className="space-tool-desc">{action.description}</span>}
        </span>
        <Badge variant={effect.variant}>{effect.label}</Badge>
      </header>
      <p className="space-review-runs">
        Runs <span className="wb-mono">{toolOf(def, action.tool)}</span> on {action.integrationName || action.integration}
      </p>
      <dl className="space-review-lines">
        <Line label="Who can call it">{noWhen ? "Any viewer" : describeWhen(def?.when)}</Line>
        {scope && (
          <Line label="Scope">
            {scope.kind === "all_viewers" ? (
              <strong className="space-review-strong">{scope.line}</strong>
            ) : (
              <span>{scope.line}</span>
            )}
            {scope.kind === "query" &&
              scope.templates.map((t) => (
                <span key={t.path} className="space-review-tpl">
                  <span className="space-muted">{t.path}</span>
                  <Template text={t.text} />
                </span>
              ))}
          </Line>
        )}
        <Line label="What the page controls">
          {params.length === 0 ? (
            "Nothing"
          ) : (
            <ul className="space-review-params">
              {params.map((p) => (
                <li key={p.name}>
                  <span className="wb-mono">{p.name}</span> {p.type}
                  {p.optional ? ", optional" : ""}
                  {p.bounds ? `, ${p.bounds}` : ""}
                </li>
              ))}
            </ul>
          )}
        </Line>
        <Line label="What comes back">
          {returns.length === 0 ? (
            "Nothing"
          ) : (
            <span className="wb-chip-row">{returns.map((c) => <Badge key={c}>{c}</Badge>)}</span>
          )}
        </Line>
      </dl>
      {notes.length > 0 && (
        <ul className="space-review-flags">
          {notes.map((f) => (
            <li key={f}>{FLAG_NOTES[f]}</li>
          ))}
        </ul>
      )}
      {uncheckedReason !== undefined && (
        <ul className="space-review-flags" aria-label={`Not checked: ${action.name}`}>
          <li>Could not be checked ({describeUnchecked(uncheckedReason)})</li>
        </ul>
      )}
      {failedRows !== undefined && (
        <div className="ui-form-error" role="alert">
          Returned {failedRows} {failedRows === 1 ? "row" : "rows"} for a viewer who does not exist. Its query does not
          restrict rows to the viewer.
        </div>
      )}
      {json && (
        <>
          <Button
            variant="ghost"
            size="xs"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? "Hide full definition" : "Show full definition"}
          </Button>
          {open && (
            <pre id={panelId} className="wb-scroll space-review-json" tabIndex={0} aria-label={`Definition of ${action.name}`}>
              {json}
            </pre>
          )}
        </>
      )}
      {action.effect === "read" && <ActionPreview spaceName={spaceName} action={action} />}
    </article>
  );
}

/** The owner's review of every action a Space declares, before delegation is turned on. */
export function ActionReview({
  spaceName,
  actions,
  failures,
  unchecked,
}: {
  spaceName: string;
  actions: SpaceAction[];
  failures?: Array<{ action: string; rows?: number }>;
  unchecked?: Array<{ action: string; reason?: string }>;
}) {
  const failed = new Map((failures ?? []).map((f) => [f.action, f.rows ?? 0]));
  const notChecked = new Map((unchecked ?? []).map((u) => [u.action, u.reason ?? ""]));
  const rootRef = useRef<HTMLDivElement>(null);
  const firstAffected = actions.find((a) => failed.has(a.name) || notChecked.has(a.name))?.name;
  useEffect(() => {
    if (!firstAffected) return;
    const card = Array.from(rootRef.current?.querySelectorAll<HTMLElement>("article") ?? []).find(
      (el) => el.getAttribute("aria-label") === `Action ${firstAffected}`
    );
    if (card && typeof card.scrollIntoView === "function") card.scrollIntoView({ block: "nearest" });
  }, [firstAffected, failures, unchecked]);
  return (
    <div className="space-review" ref={rootRef}>
      {actions.map((a) => (
        <ActionCard key={a.name} spaceName={spaceName} action={a} failedRows={failed.get(a.name)} uncheckedReason={notChecked.get(a.name)} />
      ))}
      <p className="space-muted space-review-note">{ORG_DATA_NOTE}</p>
    </div>
  );
}
