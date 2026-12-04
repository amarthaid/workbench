import { useMemo, useState } from "react";
import { Link, useParams, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  fetchIntegration,
  fetchConnections,
  exportSession,
  importSession,
  openBrowserLiveUrl,
  resetBrowserSession,
  removeCustomApp,
  updateCustomAppHeaders,
  type HeaderRow,
  type ReconnectStatus,
} from "../api";
import { PageHeader } from "../components/ui/PageHeader";
import { Box, BoxRow } from "../components/ui/Box";
import { EmptyState } from "../components/ui/EmptyState";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { Input } from "../components/ui/Input";
import { ConfirmDialog } from "../components/dialogs/ConfirmDialog";
import { TypedNameConfirm } from "../components/dialogs/TypedNameConfirm";
import { RowAction, RowActions } from "../components/ui/RowActions";
import { ToolsAccordion } from "../components/ToolsAccordion";
import { integrationTools } from "../components/integration-tools";
import { CustomAppHeadersEditor } from "../components/CustomAppHeadersEditor";
import IntegrationLogo from "../components/IntegrationLogo";
import { useConnectFlow } from "../hooks/useConnectFlow";
import { useAuth } from "../context/AuthContext";
import { AppAccounts } from "../components/AppAccounts";

export default function AppDetail() {
  const { name = "" } = useParams();
  const { data, isLoading, error } = useQuery({
    queryKey: ["integration", name],
    queryFn: () => fetchIntegration(name),
    retry: false,
  });
  const { data: connectionsData } = useQuery({ queryKey: ["connections"], queryFn: fetchConnections });
  const flow = useConnectFlow();
  const navigate = useNavigate();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function onDeleteApp() {
    if (!data) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await removeCustomApp(data.name.replace(/^custom:/, ""));
      navigate("/apps");
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : "Delete failed");
      setDeleteBusy(false);
    }
  }

  const { user } = useAuth();
  const multiAccount = user?.multiAccountEnabled === true;

  const connectionRow = useMemo(() => {
    const rows: { name: string; connected: boolean; autoReconnect?: ReconnectStatus; accounts?: number }[] = connectionsData?.connections ?? [];
    return rows.find((c) => c.name === name);
  }, [connectionsData, name]);
  const connected = connectionRow?.connected === true;
  // An older server sends no count: a connected app, or one with reconnect
  // state (which lives on a connection row, expired or not), has one.
  const accountCount = connectionRow?.accounts ?? (connected || connectionRow?.autoReconnect ? 1 : 0);

  if (isLoading) {
    return (
      <>
        <PageHeader title="App" />
        <div className="ui-loading">Loading app…</div>
      </>
    );
  }

  if (error || !data) {
    return (
      <>
        <Link className="wb-page-back" to="/apps">← Apps</Link>
        <PageHeader title="Not found" />
        <Box>
          <EmptyState
            message="That app isn't in this registry."
            action={<Link to="/apps">Back to apps</Link>}
          />
        </Box>
      </>
    );
  }

  const label = data.displayName || data.name;
  const alwaysOn = data.authType === "none";
  // A headers app is connected by its stored headers: no OAuth to start or drop.
  const headersApp = data.custom === true && data.authType === "apikey";
  // More than one account per app: OAuth and cookie apps, only when the server has it on.
  const accountsOn =
    multiAccount && (data.authType === "oauth2" || data.authType === "cookie") && !data.custom && !headersApp;
  // Past one account the Accounts box carries Reconnect and Disconnect per account,
  // so the page-level ones would be ambiguous and are not shown.
  const manyAccounts = accountsOn && accountCount >= 2;
  // Which apps list their accounts: every registry app a person signs in to.
  const listsAccounts = !data.custom && (data.authType === "oauth2" || data.authType === "cookie" || data.authType === "apikey");
  const showSessionTransfer = data.authType === "cookie" && user?.sessionTransferEnabled === true;
  const toolCount = data.tools.length;

  return (
    <>
      <Link className="wb-page-back" to="/apps">← Apps</Link>

      <header className="wb-page-head app-detail-head">
        <IntegrationLogo name={data.name} displayName={data.displayName} logo={data.logo} size={40} />
        <div className="app-detail-head-main">
          <div className="app-detail-title-line">
            <h1 className="wb-page-title">{label}</h1>
            {alwaysOn ? (
              <Badge variant="neutral">Built-in</Badge>
            ) : connected ? (
              <Badge variant="green">Connected</Badge>
            ) : (
              <Badge variant="neutral">Not connected</Badge>
            )}
          </div>
          <div className="app-detail-meta">
            <span className="app-detail-meta-item">{alwaysOn ? "always on" : data.authType}</span>
            {!data.custom && <span className="app-detail-meta-item">v{data.version}</span>}
            {data.categories && data.categories.length > 0 && (
              <span className="app-detail-meta-item wb-chip-row">
                {data.categories.map((c) => <Badge key={c} variant="neutral">{c}</Badge>)}
              </span>
            )}
            <span className="app-detail-meta-item">
              {toolCount} {toolCount === 1 ? "tool" : "tools"}
            </span>
            {data.autoReconnect && <span className="app-detail-meta-item">supports auto-reconnect</span>}
            {data.instance && !connected && (
              <span className="app-detail-meta-item">
                {data.instance.label}: {data.instance.default}
              </span>
            )}
          </div>
          <p className="app-detail-desc">{data.description ?? "No description provided."}</p>
        </div>
        {!alwaysOn && (
          <div className="wb-page-actions">
            {!headersApp && !manyAccounts && (
              <Button variant="outline" onClick={() => flow.connect(data)}>
                {connected ? "Reconnect" : "Connect"}
              </Button>
            )}
            {accountsOn && connected && (
              <Button variant="ghost" onClick={() => void flow.connect(data, "add")}>
                Add account
              </Button>
            )}
            <RowActions>
              {connected && !headersApp && !manyAccounts && (
                <RowAction danger onClick={() => flow.disconnect(data.name)}>
                  Disconnect
                </RowAction>
              )}
              {data.custom && (
                <RowAction danger disabled={deleteBusy} onClick={() => setConfirmDelete(true)}>
                  Remove app
                </RowAction>
              )}
            </RowActions>
          </div>
        )}
      </header>

      {flow.error && <div className="ui-form-error">{flow.error}</div>}

      <div className="wb-section-gap">
        {/* No account row yet (or the connections list still loading): nothing to
            fetch and no skeleton, so the page does not shift for an app never connected. */}
        {listsAccounts && accountCount > 0 && (
          <AppAccounts
            key={data.name}
            integration={data}
            flow={flow}
            manage={accountsOn}
            expected={accountCount}
            fallbackStatus={connectionRow?.autoReconnect}
          />
        )}

        {headersApp && (
          <CustomAppHeaders id={data.name.replace(/^custom:/, "")} names={data.headerNames ?? []} />
        )}
        {data.name === "browser" && <BrowserControls />}

        <Box title={`Tools (${toolCount})`}>
          {toolCount === 0 ? (
            <EmptyState message="This app exposes no tools." />
          ) : (
            <ToolsAccordion tools={integrationTools(data)} defaultOpen="all" singleApp />
          )}
        </Box>

        {showSessionTransfer && (
          <details className="app-detail-advanced">
            <summary>Advanced</summary>
            <SessionTransfer name={data.name} />
          </details>
        )}
      </div>

      {flow.dialogs}

      {confirmDelete && (
        <TypedNameConfirm
          title={`Remove ${label}?`}
          name={label}
          nameLabel="app name"
          confirmLabel="Remove app"
          busyLabel="Removing…"
          busy={deleteBusy}
          error={deleteError}
          impact={
            <ul className="space-delete-impact">
              <li>Its stored credentials are deleted.</li>
              <li>Agents lose its tools.</li>
              <li>This cannot be undone.</li>
            </ul>
          }
          onConfirm={() => void onDeleteApp()}
          onCancel={() => {
            setConfirmDelete(false);
            setDeleteError(null);
          }}
        />
      )}
    </>
  );
}

// Edit a headers app's header names and values. Stored values are never sent
// to the browser, so a blank value field keeps the stored one.
function CustomAppHeaders({ id, names }: { id: string; names: string[] }) {
  const [rows, setRows] = useState<HeaderRow[]>(() =>
    (names.length ? names : [""]).map((name) => ({ name, value: "" }))
  );
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const qc = useQueryClient();

  // A value with no name would be silently dropped on save.
  const orphanValue = rows.some((h) => h.value !== "" && !h.name.trim());

  async function onSave() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await updateCustomAppHeaders(id, rows.filter((h) => h.name.trim()).map((h) => ({ name: h.name.trim(), value: h.value })));
      setRows((r.app.headerNames.length ? r.app.headerNames : [""]).map((name) => ({ name, value: "" })));
      setMsg({ ok: true, text: "Headers saved." });
      qc.invalidateQueries({ queryKey: ["integrations"] });
      qc.invalidateQueries({ queryKey: ["integration"] });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Box title="Headers">
      <BoxRow className="wb-row-stack">
        <p className="wb-detail-desc">
          Sent with every request to this server. Leave a value blank to keep the stored one; removing a row deletes the header.
        </p>
        <CustomAppHeadersEditor rows={rows} onChange={setRows} disabled={busy} valueOptional />
        <Button onClick={onSave} disabled={busy || orphanValue || !rows.some((h) => h.name.trim())}>Save headers</Button>
        {orphanValue && <div className="ui-form-error">Every header needs a name</div>}
        {msg && <div className={msg.ok ? "wb-ok" : "ui-form-error"}>{msg.text}</div>}
      </BoxRow>
    </Box>
  );
}

// Move a captured cookie session between workbenches. Capture on a machine the
// login provider trusts (e.g. a residential IP), export, then import into a
// headless/in-cluster workbench the provider would otherwise block.
function SessionTransfer({ name }: { name: string }) {
  const [paste, setPaste] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();

  async function onExport() {
    setMsg(null);
    setBusy(true);
    try {
      const { session } = await exportSession(name);
      const blob = new Blob([JSON.stringify(session, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${name}-session.json`;
      a.click();
      URL.revokeObjectURL(url);
      setMsg({ ok: true, text: "Exported — bundle downloaded. Keep it secret; it's a live session." });
    } catch (e) {
      setMsg({ ok: false, text: `Export failed: ${(e as Error).message}` });
    } finally {
      setBusy(false);
    }
  }

  async function onImport() {
    setMsg(null);
    setBusy(true);
    try {
      const session = JSON.parse(paste);
      const r = await importSession(name, session);
      setMsg({ ok: true, text: `Imported ${r.cookieCount} cookies — integration connected.` });
      setPaste("");
      qc.invalidateQueries({ queryKey: ["connections"] });
      qc.invalidateQueries({ queryKey: ["integrations"] });
    } catch (e) {
      const m = e instanceof SyntaxError ? "not valid JSON" : (e as Error).message;
      setMsg({ ok: false, text: `Import failed: ${m}` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Box title="Session transfer">
      <BoxRow className="wb-row-stack">
        <p className="wb-detail-desc">
          Capture on a machine the login provider accepts, <b>Export</b> the session, then <b>Import</b> it into a
          workbench whose IP the provider blocks (for example a headless or in-cluster instance).
        </p>
        <Button variant="outline" onClick={onExport} disabled={busy}>Export session</Button>
        <textarea
          className="ui-input"
          aria-label="Exported session bundle"
          placeholder="Paste an exported session bundle JSON here…"
          value={paste}
          onChange={(e) => setPaste(e.target.value)}
          rows={4}
        />
        <Button onClick={onImport} disabled={busy || !paste.trim()}>Import session</Button>
        {msg && <div className={msg.ok ? "wb-ok" : "ui-form-error"}>{msg.text}</div>}
      </BoxRow>
    </Box>
  );
}

// Built-in browser controls: open a live view (optionally at a URL) and clear
// the persistent profile.
function BrowserControls() {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const qc = useQueryClient();

  async function onOpen() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await openBrowserLiveUrl(url.trim() || undefined);
      window.open(r.url, "_blank", "noopener");
      setMsg({ ok: true, text: "Live view opened in a new tab." });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function onClear() {
    setConfirmClear(false);
    setBusy(true);
    setMsg(null);
    try {
      await resetBrowserSession();
      setMsg({ ok: true, text: "Browser session cleared." });
      qc.invalidateQueries({ queryKey: ["connections"] });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Box title="Browser controls">
      <BoxRow className="wb-row-stack">
        <p className="wb-detail-desc">
          Open a live view to drive the browser by hand. Leave the URL blank to view the current page, or enter a URL to
          navigate there first.
        </p>
        <div className="wb-inline-row">
          <label className="ui-sr-only" htmlFor="browser-url">Navigate to</label>
          <Input
            id="browser-url"
            style={{ flex: 1 }}
            placeholder="https://example.com (optional)"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          <Button onClick={onOpen} disabled={busy}>Open live view</Button>
        </div>
        <Button variant="danger" onClick={() => setConfirmClear(true)} disabled={busy}>Clear session</Button>
        {msg && <div className={msg.ok ? "wb-ok" : "ui-form-error"}>{msg.text}</div>}
      </BoxRow>

      <ConfirmDialog
        open={confirmClear}
        title="Clear browser session"
        body="This signs the shared browser out of every site it is logged into. Cookie-auth integrations will need reconnecting."
        confirmLabel="Clear session"
        destructive
        onCancel={() => setConfirmClear(false)}
        onConfirm={onClear}
      />
    </Box>
  );
}
