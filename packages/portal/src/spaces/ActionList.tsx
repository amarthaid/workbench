import { Fragment } from "react";
import { Box, BoxRow } from "../components/ui/Box";
import { Badge } from "../components/ui/Badge";
import { Segmented } from "../components/ui/Segmented";
import type { ApprovalMode, SpaceAction, SpaceTool } from "../spaces-api";
import { SpaceToolList, defaultApproval, effectLabel, isEditable } from "./ToolList";

type Mode = ApprovalMode;

interface ToolGroup {
  tool: string;
  /** The registry entry, when the detail lists it. */
  entry?: SpaceTool;
  actions: SpaceAction[];
}

interface IntegrationGroup {
  integration: string;
  integrationName: string;
  connected: boolean;
  tools: ToolGroup[];
}

function group(actions: SpaceAction[], tools: SpaceTool[]): IntegrationGroup[] {
  const byIntegration = new Map<string, IntegrationGroup>();
  for (const action of actions) {
    let g = byIntegration.get(action.integration);
    if (!g) {
      g = { integration: action.integration, integrationName: action.integrationName || action.integration, connected: true, tools: [] };
      byIntegration.set(action.integration, g);
    }
    let t = g.tools.find((x) => x.tool === action.tool);
    if (!t) {
      const entry = tools.find((x) => x.name === action.tool);
      t = { tool: action.tool, ...(entry ? { entry } : {}), actions: [] };
      g.tools.push(t);
      if (entry && !entry.missing && entry.connected === false) g.connected = false;
    }
    t.actions.push(action);
  }
  return [...byIntegration.values()];
}

// The actions a Space declares, grouped by integration and then by the tool
// they run. Approval modes are per tool, so the control sits on the tool line
// and is shown once, however many actions share that tool.
export function ActionList({
  actions,
  tools,
  connectHref,
  hideConnection = false,
  approvals,
  onApprovalChange,
}: {
  actions: SpaceAction[];
  tools: SpaceTool[];
  connectHref?: (integration: string) => string;
  hideConnection?: boolean;
  approvals?: Record<string, Mode>;
  onApprovalChange?: (change: Record<string, Mode>) => void;
}) {
  const groups = group(actions, tools);
  const editing = !!onApprovalChange;
  return (
    <div className="space-tool-groups">
      <h2 className="space-actions-heading">This Space can do the following</h2>
      {groups.map((g) => (
        <Box
          key={g.integration}
          title={g.integrationName}
          titleAside={
            hideConnection ? null : g.connected ? (
              connectHref ? <Badge variant="green">Connected</Badge> : null
            ) : (
              <span className="space-tool-connect">
                <Badge variant="orange">Not connected</Badge>
                {connectHref && (
                  <a
                    className="ui-button ui-button-outline ui-button-sm"
                    href={connectHref(g.integration)}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Connect
                  </a>
                )}
              </span>
            )
          }
        >
          {g.tools.map((t) => {
            const entry = t.entry;
            const mode: Mode | undefined = entry
              ? (approvals?.[entry.name] ?? entry.approval ?? (entry.effect === "read" ? undefined : defaultApproval(entry)))
              : undefined;
            const editable = editing && !!entry && isEditable(entry);
            const shown = entry?.approval ?? t.actions[0]?.approval ?? undefined;
            const readOnly = t.actions.every((a) => a.effect === "read");
            return (
              <Fragment key={t.tool}>
                {t.actions.map((a) => {
                  const effect = effectLabel(a);
                  return (
                    <BoxRow key={a.name} className="space-tool-row">
                      <span className="space-tool-text">
                        <span className="wb-mono">{a.name}</span>
                        {a.description && <span className="space-tool-desc">{a.description}</span>}
                      </span>
                      <span className="space-tool-tags">
                        <Badge variant={effect.variant}>{effect.label}</Badge>
                      </span>
                    </BoxRow>
                  );
                })}
                <BoxRow className={editable ? "space-tool-row space-tool-row-control space-action-tool-row" : "space-tool-row space-action-tool-row"}>
                  <span className="space-tool-text">
                    <span className="space-tool-desc">
                      Runs <span className="wb-mono">{t.tool}</span>
                      {t.actions.length > 1 ? `, shared by ${t.actions.length} actions` : ""}
                    </span>
                  </span>
                  <span className="space-tool-tags">
                    {entry?.missing && <Badge variant="neutral">Missing</Badge>}
                    {editable && mode ? (
                      <Segmented<Mode>
                        label={`Approval for ${t.tool}`}
                        value={mode}
                        options={[
                          { value: "auto", label: "Always allow" },
                          { value: "ask", label: "Ask first" },
                        ]}
                        onChange={(next) => onApprovalChange?.({ [t.tool]: next })}
                      />
                    ) : (
                      !readOnly &&
                      shown && (
                        <Badge variant={shown === "auto" ? "neutral" : "red"}>
                          {shown === "auto" ? "Runs without asking" : "Asks first"}
                        </Badge>
                      )
                    )}
                  </span>
                </BoxRow>
              </Fragment>
            );
          })}
        </Box>
      ))}
    </div>
  );
}

/**
 * What the consent screen and View tools show: the actions when the Space
 * declares them, then any tool no action uses. Without actions, the plain tool list.
 */
export function SpaceCapabilities({
  tools,
  actions,
  hasActions,
  isStatic,
  ...rest
}: {
  tools: SpaceTool[];
  actions?: SpaceAction[];
  hasActions?: boolean;
  /** A static Space (no tools, no actions): there is nothing to list. */
  isStatic?: boolean;
  connectHref?: (integration: string) => string;
  hideConnection?: boolean;
  approvals?: Record<string, Mode>;
  onApprovalChange?: (change: Record<string, Mode>) => void;
}) {
  if (isStatic) {
    return <p className="space-muted">This Space uses no tools. It cannot read or change anything in your apps.</p>;
  }
  if (!hasActions) return <SpaceToolList tools={tools} {...rest} />;
  const used = new Set((actions ?? []).map((a) => a.tool));
  const others = tools.filter((t) => !used.has(t.name));
  return (
    <>
      {(actions?.length ?? 0) > 0 ? (
        <ActionList actions={actions ?? []} tools={tools} {...rest} />
      ) : (
        <p className="space-muted">This Space declares no actions.</p>
      )}
      {others.length > 0 && <SpaceToolList tools={others} {...rest} />}
    </>
  );
}
