import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useConnectFlow } from "./useConnectFlow";
import type { IntegrationSummary } from "../api";

vi.mock("../api", () => ({
  startIntegrationAuth: vi.fn(),
  startAccountAuth: vi.fn(),
  listAccounts: vi.fn(),
  disconnectIntegration: vi.fn(),
}));

const auth = vi.hoisted(() => ({ multi: false }));
vi.mock("../context/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "u1", email: "dev@example.com", multiAccountEnabled: auth.multi },
    token: "t",
    isLoading: false,
    login: vi.fn(),
    logout: vi.fn(),
  }),
}));

// The two auth popups mount heavyweight browser machinery; stand them in.
vi.mock("../components/CookieAuthPopup", () => ({ default: () => <div>cookie popup</div> }));
vi.mock("../components/ApiKeyAuthModal", () => ({ default: () => <div>api key modal</div> }));

import { startIntegrationAuth, startAccountAuth, listAccounts, disconnectIntegration } from "../api";

const OAUTH: IntegrationSummary = { name: "acme", version: "1.0.0", toolCount: 3, authType: "oauth2" };
const SELF_HOSTED: IntegrationSummary = {
  ...OAUTH,
  name: "demo-repo",
  instance: { label: "Instance URL", default: "https://example.com" },
};

function Harness({ integration }: { integration: IntegrationSummary }) {
  const { connect, disconnect, error, dialogs } = useConnectFlow();
  return (
    <div>
      <button onClick={() => connect(integration)}>do connect</button>
      <button onClick={() => disconnect(integration.name)}>do disconnect</button>
      {error && <p>err: {error}</p>}
      {dialogs}
    </div>
  );
}

function renderHarness(integration: IntegrationSummary) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <Harness integration={integration} />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  auth.multi = false;
});

const COOKIE: IntegrationSummary = {
  name: "grafana",
  version: "1.0.0",
  toolCount: 3,
  authType: "cookie",
  instance: { label: "Grafana URL", default: "https://grafana.example.com" },
};
const COOKIE_START = { type: "cookie" as const, status: "login_required" as const, loginUrl: "https://grafana.example.com/login", cdpProxyUrl: "/cdp" };
const account = (id: number, isDefault: boolean) => ({
  id,
  account: isDefault ? "default" : `a${id}`,
  label: `host-${id}.example.com`,
  labelCustom: false,
  remoteId: null,
  isDefault,
  connected: true,
});

function IntentHarness({ integration, intent }: { integration: IntegrationSummary; intent?: "add" | `reconnect:${number}` }) {
  const { connect, error, dialogs } = useConnectFlow();
  return (
    <div>
      <button onClick={() => void connect(integration, intent)}>go</button>
      {error && <p>err: {error}</p>}
      {dialogs}
    </div>
  );
}

function renderIntent(integration: IntegrationSummary, intent?: "add" | `reconnect:${number}`) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <IntentHarness integration={integration} intent={intent} />
    </QueryClientProvider>
  );
}

describe("useConnectFlow, cookie accounts (multi-account on)", () => {
  beforeEach(() => {
    auth.multi = true;
  });

  it("a page-level Reconnect renews the default account and never asks for or sends a URL", async () => {
    vi.mocked(listAccounts).mockResolvedValue({ accounts: [account(1, true)] });
    vi.mocked(startAccountAuth).mockResolvedValue(COOKIE_START);
    renderIntent(COOKIE);
    fireEvent.click(screen.getByText("go"));

    await waitFor(() => expect(startAccountAuth).toHaveBeenCalledWith("grafana", "reconnect:1", undefined));
    expect(screen.queryByLabelText("Grafana URL")).toBeNull();
    expect(startIntegrationAuth).not.toHaveBeenCalled();
    expect(await screen.findByText("cookie popup")).toBeInTheDocument();
  });

  it("with no account yet, Connect asks for the instance and adds it", async () => {
    vi.mocked(listAccounts).mockResolvedValue({ accounts: [] });
    vi.mocked(startAccountAuth).mockResolvedValue(COOKIE_START);
    renderIntent(COOKIE);
    fireEvent.click(screen.getByText("go"));

    const field = await screen.findByLabelText("Grafana URL");
    fireEvent.change(field, { target: { value: "https://play.example.net" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(startAccountAuth).toHaveBeenCalledWith("grafana", "add", "https://play.example.net"));
    expect(startIntegrationAuth).not.toHaveBeenCalled();
  });

  it("Add account sends the add intent with the typed URL", async () => {
    vi.mocked(startAccountAuth).mockResolvedValue(COOKIE_START);
    renderIntent(COOKIE, "add");
    fireEvent.click(screen.getByText("go"));

    const field = await screen.findByLabelText("Grafana URL");
    fireEvent.change(field, { target: { value: "https://play.example.net" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(startAccountAuth).toHaveBeenCalledWith("grafana", "add", "https://play.example.net"));
  });

  it("Add account when the default instance already has an account: the field starts empty, the default is only the placeholder", async () => {
    vi.mocked(listAccounts).mockResolvedValue({ accounts: [{ ...account(1, true), instanceHost: "grafana.example.com" }] });
    vi.mocked(startAccountAuth).mockResolvedValue(COOKIE_START);
    renderIntent(COOKIE, "add");
    fireEvent.click(screen.getByText("go"));

    const field = (await screen.findByLabelText("Grafana URL")) as HTMLInputElement;
    expect(field.value).toBe("");
    expect(field.placeholder).toBe("https://grafana.example.com");
    const cont = screen.getByRole("button", { name: "Continue" });
    expect(cont).toBeDisabled();
    fireEvent.click(cont);
    expect(startAccountAuth).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "https://play.example.net" } });
    expect(cont).not.toBeDisabled();
    fireEvent.click(cont);
    await waitFor(() => expect(startAccountAuth).toHaveBeenCalledWith("grafana", "add", "https://play.example.net"));
  });

  it("Add account when only other instances have accounts: the default is still filled in", async () => {
    vi.mocked(listAccounts).mockResolvedValue({ accounts: [{ ...account(1, true), instanceHost: "uat.example.org" }] });
    renderIntent(COOKIE, "add");
    fireEvent.click(screen.getByText("go"));
    const field = (await screen.findByLabelText("Grafana URL")) as HTMLInputElement;
    expect(field.value).toBe("https://grafana.example.com");
    expect(screen.getByRole("button", { name: "Continue" })).not.toBeDisabled();
  });

  it("a 409 on add is shown as is, with no fallback to another route", async () => {
    vi.mocked(startAccountAuth).mockRejectedValue(
      new Error('host-1.example.com is already connected to grafana as account "host-1.example.com". Reconnect that account instead: one account per instance host is supported.')
    );
    renderIntent(COOKIE, "add");
    fireEvent.click(screen.getByText("go"));
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));

    expect(await screen.findByText(/err: host-1.example.com is already connected to grafana as account/)).toBeInTheDocument();
    expect(startAccountAuth).toHaveBeenCalledTimes(1);
    expect(startIntegrationAuth).not.toHaveBeenCalled();
    expect(screen.queryByText("cookie popup")).toBeNull();
  });

  it("several accounts and no default: asks the person to pick one, starts nothing", async () => {
    vi.mocked(listAccounts).mockResolvedValue({ accounts: [account(1, false), account(2, false)] });
    renderIntent(COOKIE);
    fireEvent.click(screen.getByText("go"));
    expect(await screen.findByText(/err: Choose the grafana account to reconnect/)).toBeInTheDocument();
    expect(startAccountAuth).not.toHaveBeenCalled();
    expect(startIntegrationAuth).not.toHaveBeenCalled();
  });

  it("flag off: the cookie connect keeps the legacy route and its instance prompt", async () => {
    auth.multi = false;
    vi.mocked(startIntegrationAuth).mockResolvedValue(COOKIE_START);
    renderIntent(COOKIE);
    fireEvent.click(screen.getByText("go"));
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    await waitFor(() => expect(startIntegrationAuth).toHaveBeenCalledWith("grafana", "https://grafana.example.com"));
    expect(listAccounts).not.toHaveBeenCalled();
  });
});

describe("useConnectFlow", () => {
  it("sends an oauth2 integration straight to its authorization URL", async () => {
    vi.mocked(startIntegrationAuth).mockResolvedValue({ type: "oauth2", url: "https://example.com/authorize" });
    const assign = vi.fn();
    Object.defineProperty(window, "location", { value: { href: "", assign }, writable: true });

    renderHarness(OAUTH);
    fireEvent.click(screen.getByText("do connect"));

    await waitFor(() => expect(startIntegrationAuth).toHaveBeenCalledWith("acme", undefined));
    await waitFor(() => expect(window.location.href).toBe("https://example.com/authorize"));
  });

  it("clears any agent-link marker so a portal-initiated connect is not mistaken for one", async () => {
    sessionStorage.setItem("awb_connect_origin", "link");
    vi.mocked(startIntegrationAuth).mockResolvedValue({ type: "oauth2", url: "https://example.com/authorize" });
    Object.defineProperty(window, "location", { value: { href: "" }, writable: true });

    renderHarness(OAUTH);
    fireEvent.click(screen.getByText("do connect"));

    await waitFor(() => expect(window.location.href).toBe("https://example.com/authorize"));
    expect(sessionStorage.getItem("awb_connect_origin")).toBeNull();
  });

  it("asks for an instance URL first when the integration declares one", async () => {
    renderHarness(SELF_HOSTED);
    fireEvent.click(screen.getByText("do connect"));

    expect(await screen.findByLabelText("Instance URL")).toHaveValue("https://example.com");
    expect(startIntegrationAuth).not.toHaveBeenCalled();

    vi.mocked(startIntegrationAuth).mockResolvedValue({ type: "oauth2", url: "https://example.com/authorize" });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() =>
      expect(startIntegrationAuth).toHaveBeenCalledWith("demo-repo", "https://example.com")
    );
  });

  it("confirms before disconnecting, and does nothing if the human cancels", async () => {
    renderHarness(OAUTH);
    fireEvent.click(screen.getByText("do disconnect"));

    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(disconnectIntegration).not.toHaveBeenCalled();
  });

  it("disconnects once confirmed", async () => {
    vi.mocked(disconnectIntegration).mockResolvedValue({ success: true });
    renderHarness(OAUTH);
    fireEvent.click(screen.getByText("do disconnect"));

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(disconnectIntegration).toHaveBeenCalledWith("acme"));
  });

  it("surfaces a failure instead of swallowing it", async () => {
    vi.mocked(startIntegrationAuth).mockRejectedValue(new Error("Connect failed"));
    renderHarness(OAUTH);
    fireEvent.click(screen.getByText("do connect"));
    expect(await screen.findByText("err: Connect failed")).toBeInTheDocument();
  });
});
