import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  listAccounts,
  setDefaultAccount,
  renameAccount,
  deleteAccount,
  type AccountInfo,
  type IntegrationDetail,
  type IntegrationSummary,
  type ReconnectStatus,
} from "../api";
import { Box } from "./ui/Box";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { Input } from "./ui/Input";
import { Modal } from "./ui/Modal";
import { ListRow } from "./ui/ListRow";
import { RowAction, RowActions } from "./ui/RowActions";
import { ConfirmDialog } from "./dialogs/ConfirmDialog";
import { useToast } from "./ui/Toast";
import { ListSkeleton } from "./ui/ListSkeleton";
import { AutoReconnectPanel, reconnectSummary } from "./AutoReconnectPanel";

const LABEL_MAX = 60;

/** What the person sees an account called: the name they gave it, else what the provider reported. */
export function accountTitle(a: Pick<AccountInfo, "label" | "account">): string {
  return a.label?.trim() || a.account;
}

interface Flow {
  connect: (integ: IntegrationSummary, intent?: `reconnect:${number}` | "add") => Promise<boolean>;
}

/** The legacy one-account row is stored as "default": not a name worth showing. */
function rowTitle(a: AccountInfo, appLabel: string): string {
  if (a.label?.trim()) return a.label.trim();
  if (a.account !== "default") return a.account;
  return a.remoteId || a.instanceHost || appLabel;
}

/**
 * The app's accounts, first on the app page. Every connected app with an
 * account shows its rows here: the host each account is for (cookie apps with
 * an instance) and its auto-reconnect state (apps with a reconnect recipe).
 *
 * `manage` is on when the server allows several accounts per app. From two
 * accounts the rows then carry Set default, Edit label, Reconnect and
 * Disconnect (the page header drops its own, which would be ambiguous), and
 * this component also owns the decision dialog after adding an account and
 * the toast when "add" met an account that was already connected.
 */
export function AppAccounts({
  integration,
  flow,
  manage,
  expected,
  fallbackStatus,
}: {
  integration: IntegrationDetail;
  flow: Flow;
  manage: boolean;
  /** How many accounts GET /api/connections counted. The skeleton shows only from two, where the box is sure to stay. */
  expected?: number;
  /** The default account's auto-reconnect state from GET /api/connections, for a server that does not send it per row. */
  fallbackStatus?: ReconnectStatus;
}) {
  const name = integration.name;
  const appLabel = integration.displayName || integration.name;
  const credentials = integration.autoReconnect?.credentials;
  const qc = useQueryClient();
  const toast = useToast();
  const [search, setSearch] = useSearchParams();
  const added = search.get("added");
  const refreshed = search.get("refreshed");

  const { data, isLoading } = useQuery({ queryKey: ["accounts", name], queryFn: () => listAccounts(name) });
  const accounts = data?.accounts ?? [];

  const [editing, setEditing] = useState<AccountInfo | null>(null);
  const [removing, setRemoving] = useState<AccountInfo | null>(null);
  const [settingsFor, setSettingsFor] = useState<AccountInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  // "Add account" met an account that was already connected: nothing new to name.
  useEffect(() => {
    if (refreshed !== "1") return;
    toast.show({ message: "That account is already connected, credentials refreshed", durationMs: 6000 });
    const next = new URLSearchParams(search);
    next.delete("refreshed");
    setSearch(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshed]);

  function refresh() {
    void qc.invalidateQueries({ queryKey: ["accounts", name] });
    void qc.invalidateQueries({ queryKey: ["connections"] });
  }

  function clearAdded() {
    const next = new URLSearchParams(search);
    next.delete("added");
    setSearch(next, { replace: true });
  }

  // Two or more rows: which one agents use when they do not say is worth a
  // chip even with management off (the flag turned off after a second add).
  const several = accounts.length >= 2;
  const many = manage && several;
  const justAdded = added ? accounts.find((a) => a.account === added) : undefined;
  const currentDefault = accounts.find((a) => a.isDefault);
  const decide = many && justAdded && !justAdded.isDefault && !justAdded.labelCustom ? justAdded : undefined;
  const unnamed = many && accounts.some((a) => !a.labelCustom);
  const statusOf = (a: AccountInfo): ReconnectStatus | undefined =>
    a.autoReconnect ?? (a.isDefault || accounts.length === 1 ? fallbackStatus : undefined);

  async function makeDefault(a: AccountInfo) {
    setError(null);
    try {
      await setDefaultAccount(name, a.id);
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not change the default");
    }
  }

  if (isLoading) {
    // One account may turn out to have nothing to show (see below), so a
    // skeleton there could vanish again: only hold the space from two.
    if ((expected ?? 0) < 2) return null;
    return (
      <Box title="Accounts">
        <ListSkeleton rows={Math.min(expected ?? 2, 3)} />
      </Box>
    );
  }
  if (accounts.length === 0) return null;

  const rows = accounts.map((a) => {
    const title = many ? accountTitle(a) : rowTitle(a, appLabel);
    const status = statusOf(a);
    const summary = status ? reconnectSummary(status) : undefined;
    const facts = [
      a.instanceHost ? <span key="host">{a.instanceHost}</span> : null,
      summary ? (
        <span key="reconnect" className={`wb-account-reconnect is-${summary.tone}`} title={summary.title}>
          <span className="wb-account-dot" aria-hidden="true" />
          <span className="wb-account-reconnect-text">{summary.text}</span>
        </span>
      ) : null,
      a.remoteId && a.remoteId !== a.label && a.remoteId !== title ? (
        <span key="remote">Signed in as {a.remoteId}</span>
      ) : null,
      !a.connected ? <span key="off">Not connected</span> : null,
    ].filter(Boolean);
    // Every recipe gets the action: one with credentials to bind, and an
    // SSO one (nothing to bind) whose dialog still says how it signs in
    // again and why the last attempt failed.
    const canConfigure = credentials !== undefined && status !== undefined;
    return { a, title, facts, canConfigure };
  });

  // A lone row with nothing to say (no host, no state, no signed-in-as) and
  // nothing to do reads as an empty "Accounts (1)": the header's Connected
  // badge already says all there is.
  const lone = rows.length === 1 ? rows[0] : undefined;
  // Who it is signed in as counts even when it is the row's own title.
  if (lone && lone.facts.length === 0 && !lone.a.remoteId && !lone.canConfigure && !many) return null;

  return (
    <>
      <Box title={`Accounts (${accounts.length})`} className="wb-accounts-box">
        {unnamed && (
          <p className="wb-accounts-note space-muted">
            Name your accounts so you and your agents can tell them apart. Edit label on each row.
          </p>
        )}
        {error && <div className="ui-form-error wb-accounts-error">{error}</div>}
        {rows.map(({ a, title, facts, canConfigure }) => {
          return (
            <ListRow
              key={a.id}
              icon={<span className="ui-list-row-initial">{title.charAt(0).toUpperCase()}</span>}
              title={title}
              chips={several && a.isDefault ? <Badge variant="green">Default</Badge> : undefined}
              subtitle={facts.length > 0 ? <span className="wb-account-facts">{facts}</span> : undefined}
              actions={
                many || canConfigure ? (
                  <RowActions>
                    {many && !a.isDefault && <RowAction onClick={() => void makeDefault(a)}>Set default</RowAction>}
                    {many && <RowAction onClick={() => setEditing(a)}>Edit label</RowAction>}
                    {canConfigure && (
                      <RowAction aria-label={`Auto-reconnect settings for ${title}`} onClick={() => setSettingsFor(a)}>
                        Auto-reconnect
                      </RowAction>
                    )}
                    {many && (
                      <RowAction onClick={() => void flow.connect(integration, `reconnect:${a.id}`)}>Reconnect</RowAction>
                    )}
                    {many && (
                      <RowAction danger onClick={() => setRemoving(a)}>
                        Disconnect
                      </RowAction>
                    )}
                  </RowActions>
                ) : undefined
              }
            />
          );
        })}
      </Box>

      {settingsFor && credentials && (
        <Modal open size="md" onClose={() => setSettingsFor(null)} title={`Auto-reconnect: ${rowTitle(settingsFor, appLabel)}`}>
          <AutoReconnectPanel
            integration={name}
            credentials={credentials}
            status={statusOf(accounts.find((x) => x.id === settingsFor.id) ?? settingsFor)}
            connectionId={settingsFor.id}
          />
        </Modal>
      )}

      {editing && (
        <EditLabelDialog
          account={editing}
          onClose={() => setEditing(null)}
          onSave={async (label) => {
            await renameAccount(name, editing.id, label);
            setEditing(null);
            refresh();
          }}
        />
      )}

      {removing && (
        <DisconnectDialog
          account={removing}
          others={accounts.filter((a) => a.id !== removing.id)}
          onClose={() => setRemoving(null)}
          onConfirm={async (newDefaultId) => {
            if (newDefaultId !== undefined) await setDefaultAccount(name, newDefaultId);
            await deleteAccount(name, removing.id);
            setRemoving(null);
            refresh();
          }}
        />
      )}

      {decide && (
        <NameAccountDialog
          account={decide}
          currentDefault={currentDefault}
          onDismiss={clearAdded}
          onSave={async (label, makeThisDefault) => {
            await renameAccount(name, decide.id, label);
            if (makeThisDefault) await setDefaultAccount(name, decide.id);
            clearAdded();
            refresh();
          }}
        />
      )}
    </>
  );
}

function EditLabelDialog({
  account,
  onClose,
  onSave,
}: {
  account: AccountInfo;
  onClose: () => void;
  onSave: (label: string) => Promise<void>;
}) {
  const [label, setLabel] = useState(accountTitle(account));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = label.trim();
  return (
    <Modal
      open
      size="sm"
      onClose={busy ? () => undefined : onClose}
      title="Edit label"
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button
            disabled={busy || trimmed === "" || trimmed.length > LABEL_MAX}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await onSave(trimmed);
              } catch (e) {
                setError(e instanceof Error ? e.message : "Could not save the label");
                setBusy(false);
              }
            }}
          >
            {busy ? "Saving..." : "Save"}
          </Button>
        </>
      }
    >
      <label className="ui-field-label" htmlFor="account-label">Label</label>
      <Input id="account-label" value={label} maxLength={LABEL_MAX} onChange={(e) => setLabel(e.target.value)} autoFocus />
      <p className="space-muted">Shown here and to your agents. Up to {LABEL_MAX} characters.</p>
      {error && <div className="ui-form-error">{error}</div>}
    </Modal>
  );
}

/**
 * Disconnect one account. Removing the default while two or more others remain
 * leaves the app with no default (the server never picks one), so that case
 * first asks which account takes over.
 */
function DisconnectDialog({
  account,
  others,
  onClose,
  onConfirm,
}: {
  account: AccountInfo;
  others: AccountInfo[];
  onClose: () => void;
  onConfirm: (newDefaultId?: number) => Promise<void>;
}) {
  const needsChoice = account.isDefault && others.length >= 2;
  const [choice, setChoice] = useState<number>(others[0]?.id ?? 0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const title = accountTitle(account);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm(needsChoice ? choice : undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not disconnect");
      setBusy(false);
    }
  };

  if (!needsChoice) {
    return (
      <>
        <ConfirmDialog
          open
          title={`Disconnect ${title}?`}
          body="Stored credentials for this account will be removed. Agents lose access to it until you connect it again."
          confirmLabel="Disconnect"
          destructive
          onCancel={onClose}
          onConfirm={() => void run()}
        />
        {error && <div className="ui-form-error">{error}</div>}
      </>
    );
  }

  return (
    <Modal
      open
      size="sm"
      onClose={busy ? () => undefined : onClose}
      title={`Disconnect ${title}?`}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="danger" disabled={busy} onClick={() => void run()}>
            {busy ? "Disconnecting..." : "Disconnect"}
          </Button>
        </>
      }
    >
      <p>{title} is the default account. Choose which account becomes the default.</p>
      <fieldset className="wb-account-choices">
        <legend className="ui-sr-only">New default account</legend>
        {others.map((o) => (
          <label key={o.id} className="wb-account-choice">
            <input type="radio" name="new-default" checked={choice === o.id} onChange={() => setChoice(o.id)} />
            <span>{accountTitle(o)}</span>
          </label>
        ))}
      </fieldset>
      {error && <div className="ui-form-error">{error}</div>}
    </Modal>
  );
}

/**
 * The explicit decision after a second account is added: what to call it, and
 * whether it becomes the default. Dismissing keeps the provider's label and
 * the existing default; the Accounts box keeps a notice until it is named.
 */
function NameAccountDialog({
  account,
  currentDefault,
  onDismiss,
  onSave,
}: {
  account: AccountInfo;
  currentDefault?: AccountInfo;
  onDismiss: () => void;
  onSave: (label: string, makeDefault: boolean) => Promise<void>;
}) {
  const [label, setLabel] = useState(accountTitle(account));
  const [makeDefault, setMakeDefault] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = label.trim();
  const keepName = currentDefault ? accountTitle(currentDefault) : "the current default";
  return (
    <Modal
      open
      size="sm"
      onClose={busy ? () => undefined : onDismiss}
      title="Name this account"
      footer={
        <>
          <Button variant="outline" onClick={onDismiss} disabled={busy}>Not now</Button>
          <Button
            disabled={busy || trimmed === "" || trimmed.length > LABEL_MAX}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await onSave(trimmed, makeDefault);
              } catch (e) {
                setError(e instanceof Error ? e.message : "Could not save");
                setBusy(false);
              }
            }}
          >
            {busy ? "Saving..." : "Save"}
          </Button>
        </>
      }
    >
      <p>You now have two accounts connected. Name this one so you and your agents can tell them apart.</p>
      <label className="ui-field-label" htmlFor="new-account-name">Name</label>
      <Input
        id="new-account-name"
        value={label}
        maxLength={LABEL_MAX}
        required
        onChange={(e) => setLabel(e.target.value)}
        autoFocus
      />
      <fieldset className="wb-account-choices">
        <legend className="ui-field-label">Which account do agents use when they do not say?</legend>
        <label className="wb-account-choice">
          <input type="radio" name="default-choice" checked={!makeDefault} onChange={() => setMakeDefault(false)} />
          <span>Keep {keepName} as the default</span>
        </label>
        <label className="wb-account-choice">
          <input type="radio" name="default-choice" checked={makeDefault} onChange={() => setMakeDefault(true)} />
          <span>Make this one the default</span>
        </label>
      </fieldset>
      {error && <div className="ui-form-error">{error}</div>}
    </Modal>
  );
}
