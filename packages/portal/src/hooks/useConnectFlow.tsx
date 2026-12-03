import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  startIntegrationAuth,
  startAccountAuth,
  listAccounts,
  disconnectIntegration,
  type AccountIntent,
  type IntegrationSummary,
  type ApiKeyField,
} from "../api";
import CookieAuthPopup from "../components/CookieAuthPopup";
import ApiKeyAuthModal from "../components/ApiKeyAuthModal";
import { ConfirmDialog } from "../components/dialogs/ConfirmDialog";
import { InstanceUrlDialog } from "../components/dialogs/InstanceUrlDialog";
import { useAuth } from "../context/AuthContext";

interface CookieAuthState {
  integration: string;
  loginUrl: string;
  cdpProxyUrl: string;
}

interface ApiKeyAuthState {
  integration: string;
  displayName?: string;
  fields: ApiKeyField[];
}

/**
 * The connect/disconnect state machine, owned in one place so that Home, Apps
 * and the app detail page all drive the same flow rather than each keeping a
 * private copy. Render `dialogs` somewhere in the consuming page — everything
 * the flow needs to put on screen lives in there.
 */
export function useConnectFlow() {
  const qc = useQueryClient();
  const { user } = useAuth();
  const multiAccount = user?.multiAccountEnabled === true;

  const [cookieAuth, setCookieAuth] = useState<CookieAuthState | null>(null);
  const [apiKeyAuth, setApiKeyAuth] = useState<ApiKeyAuthState | null>(null);
  const [pendingInstance, setPendingInstance] = useState<{ integ: IntegrationSummary; intent?: AccountIntent; prefill: boolean } | null>(null);
  const [pendingDisconnect, setPendingDisconnect] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  function refresh() {
    qc.invalidateQueries({ queryKey: ["connections"] });
    qc.invalidateQueries({ queryKey: ["integrations"] });
    // A cookie capture adds or renews an account without leaving the page.
    qc.invalidateQueries({ queryKey: ["accounts"] });
  }

  /** Resolves true once the flow is handed off (redirect or auth dialog), false on failure. */
  async function start(integ: IntegrationSummary, instanceUrl?: string, intent?: AccountIntent): Promise<boolean> {
    setError(null);
    setBusy(integ.name);
    // This connect started inside the portal, so the result page should offer a
    // way back rather than telling the human to close the tab. A marker left by
    // an abandoned connect link earlier in the same tab would say otherwise.
    sessionStorage.removeItem("awb_connect_origin");
    try {
      // With an intent (add an account, or renew one) the server starts the flow
      // for that account; without one this is the legacy connect, unchanged.
      // A reconnect never carries an instance: the account keeps its own.
      const result = intent
        ? await startAccountAuth(integ.name, intent, intent === "add" ? instanceUrl : undefined)
        : await startIntegrationAuth(integ.name, instanceUrl);

      if (result.type === "cookie") {
        // Cookie connect always returns login_required: open the live view so
        // the human logs in and clicks Capture. Nothing identifying travels
        // with it — the live view authenticates with the portal bearer and the
        // server resolves this user's own session from it.
        setCookieAuth({
          integration: integ.name,
          loginUrl: result.loginUrl,
          cdpProxyUrl: result.cdpProxyUrl,
        });
        return true;
      }
      if (result.type === "oauth2") {
        window.location.href = result.url;
        return true;
      }
      if (result.type === "apikey") {
        setApiKeyAuth({ integration: integ.name, displayName: integ.displayName, fields: result.fields });
        return true;
      }
      setError(`Manual auth required for ${integ.displayName || integ.name}.`);
      return false;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Connect failed");
      return false;
    } finally {
      setBusy(null);
    }
  }

  /**
   * With several accounts on, a cookie Connect/Reconnect that names no account
   * (the page-level button, the Apps quick view) is resolved here: no account
   * yet is an add (asks for the instance), otherwise a reconnect of the default
   * account (asks nothing). The legacy route with a typed instance URL would
   * otherwise renew the default account while the person logs in elsewhere.
   */
  async function cookieIntent(integ: IntegrationSummary): Promise<AccountIntent | null> {
    try {
      const { accounts } = await listAccounts(integ.name);
      if (accounts.length === 0) return "add";
      const def = accounts.find((a) => a.isDefault) ?? (accounts.length === 1 ? accounts[0] : undefined);
      if (!def) {
        setError(`Choose the ${integ.displayName || integ.name} account to reconnect in the Accounts list.`);
        return null;
      }
      return `reconnect:${def.id}`;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Connect failed");
      return null;
    }
  }

  async function defaultInstanceTaken(integ: IntegrationSummary): Promise<boolean> {
    const def = integ.instance?.default;
    if (!def) return false;
    let host: string;
    try {
      host = new URL(def).hostname.toLowerCase();
    } catch {
      return false;
    }
    try {
      const { accounts } = await listAccounts(integ.name);
      return accounts.some((a) => a.instanceHost?.toLowerCase() === host);
    } catch {
      return false;
    }
  }

  async function connect(integ: IntegrationSummary, intent?: AccountIntent): Promise<boolean> {
    setError(null);
    if (intent === undefined && multiAccount && integ.authType === "cookie" && !integ.custom) {
      const resolved = await cookieIntent(integ);
      if (!resolved) return false;
      intent = resolved;
    }
    // A cookie account keeps the instance it was added with: renewing it
    // opens that instance again, so there is nothing to ask.
    const fixedInstance = integ.authType === "cookie" && intent !== undefined && intent !== "add";
    if (integ.instance && !fixedInstance) {
      // Adding a cookie account: when the default instance already has one,
      // offer an empty field rather than a value that can only answer 409.
      const prefill = !(intent === "add" && integ.authType === "cookie" && (await defaultInstanceTaken(integ)));
      setPendingInstance({ integ, intent, prefill });
      return true;
    }
    return start(integ, undefined, intent);
  }

  function disconnect(name: string) {
    setError(null);
    setPendingDisconnect(name);
  }

  async function confirmDisconnect() {
    const name = pendingDisconnect;
    setPendingDisconnect(null);
    if (!name) return;
    setBusy(name);
    try {
      await disconnectIntegration(name);
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Disconnect failed");
    } finally {
      setBusy(null);
    }
  }

  const dialogs = (
    <>
      {pendingInstance?.integ.instance && (
        <InstanceUrlDialog
          open
          config={pendingInstance.integ.instance}
          prefill={pendingInstance.prefill}
          onCancel={() => setPendingInstance(null)}
          onSubmit={(url) => {
            const { integ, intent } = pendingInstance;
            setPendingInstance(null);
            void start(integ, url, intent);
          }}
        />
      )}

      <ConfirmDialog
        open={pendingDisconnect !== null}
        title={`Disconnect ${pendingDisconnect ?? ""}`}
        body="Stored credentials for this integration will be removed. Agents will lose access to its tools until you connect it again."
        confirmLabel="Disconnect"
        destructive
        onCancel={() => setPendingDisconnect(null)}
        onConfirm={confirmDisconnect}
      />

      {cookieAuth && (
        <CookieAuthPopup
          integration={cookieAuth.integration}
          loginUrl={cookieAuth.loginUrl}
          cdpProxyUrl={cookieAuth.cdpProxyUrl}
          onClose={() => setCookieAuth(null)}
          onSuccess={refresh}
        />
      )}

      {apiKeyAuth && (
        <ApiKeyAuthModal
          integration={apiKeyAuth.integration}
          displayName={apiKeyAuth.displayName}
          fields={apiKeyAuth.fields}
          onClose={() => setApiKeyAuth(null)}
          onSuccess={refresh}
        />
      )}
    </>
  );

  return { connect, disconnect, error, busy, dialogs };
}
