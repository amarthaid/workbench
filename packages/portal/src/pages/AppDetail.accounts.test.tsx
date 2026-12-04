import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import AppDetail from "./AppDetail";
import { ToastProvider } from "../components/ui/Toast";

vi.mock("../api", () => ({
  fetchIntegration: vi.fn(),
  fetchConnections: vi.fn(),
  exportSession: vi.fn(),
  importSession: vi.fn(),
  openBrowserLiveUrl: vi.fn(),
  resetBrowserSession: vi.fn(),
  startIntegrationAuth: vi.fn(),
  startAccountAuth: vi.fn(),
  disconnectIntegration: vi.fn(),
  removeCustomApp: vi.fn(),
  updateCustomAppHeaders: vi.fn(),
  fetchVaultSecrets: vi.fn().mockResolvedValue([]),
  saveReconnectBindings: vi.fn(),
  listAccounts: vi.fn(),
  setDefaultAccount: vi.fn(),
  renameAccount: vi.fn(),
  deleteAccount: vi.fn(),
}));

const auth = vi.hoisted(() => ({ multi: true }));
vi.mock("../context/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "u1", email: "dev@example.com", multiAccountEnabled: auth.multi },
    token: "t",
    isLoading: false,
    login: vi.fn(),
    logout: vi.fn(),
  }),
}));
vi.mock("../components/CookieAuthPopup", () => ({ default: () => null }));
vi.mock("../components/ApiKeyAuthModal", () => ({ default: () => null }));

import {
  fetchIntegration,
  fetchConnections,
  listAccounts,
  setDefaultAccount,
  renameAccount,
  deleteAccount,
  startAccountAuth,
  startIntegrationAuth,
} from "../api";

const DETAIL = {
  name: "acme",
  displayName: "Acme",
  version: "1.0.0",
  description: "Track work",
  categories: [],
  toolCount: 0,
  authType: "oauth2",
  configured: true,
  tools: [],
};

const acct = (id: number, account: string, label: string, over: Record<string, unknown> = {}) => ({
  id,
  account,
  label,
  labelCustom: true,
  remoteId: null,
  isDefault: false,
  connected: true,
  ...over,
});
const THREE = [
  acct(1, "work", "Work", { isDefault: true, remoteId: "dev@work.example.com" }),
  acct(2, "home", "Home"),
  acct(3, "side", "Side project"),
];

function renderAt(path = "/apps/acme") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/apps/:name" element={<AppDetail />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>
  );
}

function setup(accounts: ReturnType<typeof acct>[], opts: { count?: number } = {}) {
  vi.mocked(fetchIntegration).mockResolvedValue(DETAIL as never);
  vi.mocked(fetchConnections).mockResolvedValue({
    connections: [{ name: "acme", connected: accounts.length > 0, accounts: opts.count ?? accounts.length }],
  } as never);
  vi.mocked(listAccounts).mockResolvedValue({ accounts } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.multi = true;
  vi.mocked(setDefaultAccount).mockResolvedValue({ success: true });
  vi.mocked(renameAccount).mockResolvedValue({ success: true, label: "x" });
  vi.mocked(deleteAccount).mockResolvedValue({ success: true });
  vi.mocked(startAccountAuth).mockRejectedValue(new Error("stop"));
});

describe("flag off, or one account: one row, page-level actions", () => {
  it("flag off: one account with nothing to show gets no card, no Add account and no per-row management", async () => {
    auth.multi = false;
    setup([acct(1, "default", "Work", { isDefault: true })]);
    renderAt();
    await screen.findByRole("button", { name: "Reconnect" });
    await waitFor(() => expect(listAccounts).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    // A lone row with no host, state or signed-in-as and no actions is not worth a card.
    expect(screen.queryByRole("heading", { name: /^Accounts/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Disconnect" })).toHaveLength(1);
  });

  it("flag off with two rows left over: the default row still carries the Default chip, and no row actions", async () => {
    auth.multi = false;
    setup(THREE.slice(0, 2));
    renderAt();
    const box = (await screen.findByRole("heading", { name: "Accounts (2)" })).closest("section")!;
    const work = within(box).getByText("Work").closest(".ui-list-row") as HTMLElement;
    const home = within(box).getByText("Home").closest(".ui-list-row") as HTMLElement;
    expect(within(work).getByText("Default")).toBeInTheDocument();
    expect(within(home).queryByText("Default")).toBeNull();
    expect(within(box).queryByRole("button", { name: /Set default|Edit label|Disconnect/ })).toBeNull();
  });

  it("flag on, one account: only a quiet Add account; Reconnect and Disconnect stay on the page", async () => {
    setup([acct(1, "default", "Work", { isDefault: true })]);
    renderAt();
    await screen.findByRole("button", { name: "Add account" });
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
    // The lone row has nothing to show and no actions: no card at all.
    expect(screen.queryByRole("heading", { name: /^Accounts/ })).toBeNull();
    expect(screen.queryByText("Name your accounts so you and your agents can tell them apart. Edit label on each row.")).toBeNull();
  });

  it("flag on but not connected: no Add account", async () => {
    setup([]);
    renderAt();
    await screen.findByRole("button", { name: "Connect" });
    expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
  });

  it("Add account starts the flow with the add intent", async () => {
    setup([acct(1, "default", "Work", { isDefault: true })]);
    renderAt();
    fireEvent.click(await screen.findByRole("button", { name: "Add account" }));
    await waitFor(() => expect(startAccountAuth).toHaveBeenCalledWith("acme", "add", undefined));
  });
});

describe("Accounts box", () => {
  it("lists every account with one Default chip, and moves the page-level buttons into the rows", async () => {
    setup(THREE);
    renderAt();
    await screen.findByText("Accounts (3)");
    expect(screen.getAllByText("Default")).toHaveLength(1);
    expect(screen.getByText("Signed in as dev@work.example.com")).toBeInTheDocument();
    // The page header no longer carries an ambiguous Reconnect / Disconnect.
    expect(screen.getAllByRole("button", { name: "Reconnect" })).toHaveLength(3);
    expect(screen.getAllByRole("button", { name: "Disconnect" })).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Add account" })).toBeInTheDocument();
  });

  it("Set default is hidden on the default row and switches the default", async () => {
    setup(THREE);
    renderAt();
    await screen.findByText("Accounts (3)");
    expect(screen.getAllByRole("button", { name: "Set default" })).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: "Set default" })[0]);
    await waitFor(() => expect(setDefaultAccount).toHaveBeenCalledWith("acme", 2));
  });

  it("Edit label saves the new label", async () => {
    setup(THREE);
    renderAt();
    await screen.findByText("Accounts (3)");
    fireEvent.click(screen.getAllByRole("button", { name: "Edit label" })[1]);
    const input = await screen.findByLabelText("Label");
    fireEvent.change(input, { target: { value: "Home account" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(renameAccount).toHaveBeenCalledWith("acme", 2, "Home account"));
  });

  it("Reconnect starts the flow for that account", async () => {
    setup(THREE);
    renderAt();
    await screen.findByText("Accounts (3)");
    fireEvent.click(screen.getAllByRole("button", { name: "Reconnect" })[2]);
    await waitFor(() => expect(startAccountAuth).toHaveBeenCalledWith("acme", "reconnect:3", undefined));
  });

  it("Disconnect confirms by the account's name, then removes only that account", async () => {
    setup(THREE);
    renderAt();
    await screen.findByText("Accounts (3)");
    fireEvent.click(screen.getAllByRole("button", { name: "Disconnect" })[1]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Disconnect Home?")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(deleteAccount).toHaveBeenCalledWith("acme", 2));
    expect(setDefaultAccount).not.toHaveBeenCalled();
  });

  it("Disconnect on the default with three accounts first asks which one takes over", async () => {
    setup(THREE);
    renderAt();
    await screen.findByText("Accounts (3)");
    fireEvent.click(screen.getAllByRole("button", { name: "Disconnect" })[0]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Choose which account becomes the default/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("radio", { name: "Side project" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(deleteAccount).toHaveBeenCalledWith("acme", 1));
    expect(setDefaultAccount).toHaveBeenCalledWith("acme", 3);
    expect(vi.mocked(setDefaultAccount).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deleteAccount).mock.invocationCallOrder[0]);
  });

  it("Disconnect on the default with two accounts is a plain confirm (the server promotes the other)", async () => {
    setup(THREE.slice(0, 2));
    renderAt();
    await screen.findByText("Accounts (2)");
    fireEvent.click(screen.getAllByRole("button", { name: "Disconnect" })[0]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("radio")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(deleteAccount).toHaveBeenCalledWith("acme", 1));
    expect(setDefaultAccount).not.toHaveBeenCalled();
  });

  it("shows a notice while any account is unnamed", async () => {
    setup([THREE[0], acct(2, "home", "me@example.com", { labelCustom: false })]);
    renderAt();
    await screen.findByText("Accounts (2)");
    expect(screen.getByText(/Name your accounts/)).toBeInTheDocument();
  });
});

describe("naming a newly added account", () => {
  const two = () => [acct(1, "work", "Work", { isDefault: true }), acct(2, "home", "me@example.com", { labelCustom: false })];

  it("asks for a name and a default after the second account is added", async () => {
    setup(two());
    renderAt("/apps/acme?added=home");
    const dialog = await screen.findByRole("dialog", { name: "Name this account" });
    expect(within(dialog).getByLabelText("Name")).toHaveValue("me@example.com");
    expect(within(dialog).getByRole("radio", { name: "Keep Work as the default" })).toBeChecked();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Personal" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: "Make this one the default" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(renameAccount).toHaveBeenCalledWith("acme", 2, "Personal"));
    expect(setDefaultAccount).toHaveBeenCalledWith("acme", 2);
  });

  it("keeping the default saves only the name", async () => {
    setup(two());
    renderAt("/apps/acme?added=home");
    const dialog = await screen.findByRole("dialog", { name: "Name this account" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(renameAccount).toHaveBeenCalled());
    expect(setDefaultAccount).not.toHaveBeenCalled();
  });

  it("requires a name", async () => {
    setup(two());
    renderAt("/apps/acme?added=home");
    const dialog = await screen.findByRole("dialog", { name: "Name this account" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "  " } });
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("dismissing changes nothing and leaves the notice", async () => {
    setup(two());
    renderAt("/apps/acme?added=home");
    const dialog = await screen.findByRole("dialog", { name: "Name this account" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(renameAccount).not.toHaveBeenCalled();
    expect(setDefaultAccount).not.toHaveBeenCalled();
    expect(screen.getByText(/Name your accounts/)).toBeInTheDocument();
  });

  it("does not ask when the account was already named, or the person has one account", async () => {
    setup([acct(1, "work", "Work", { isDefault: true }), acct(2, "home", "Home")]);
    renderAt("/apps/acme?added=home");
    await screen.findByText("Accounts (2)");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("an add that met an already connected account says so", async () => {
    setup([acct(1, "work", "Work", { isDefault: true })]);
    renderAt("/apps/acme?refreshed=1");
    expect(await screen.findByText("That account is already connected, credentials refreshed")).toBeInTheDocument();
  });
});

describe("cookie app with an instance (one account)", () => {
  const COOKIE_DETAIL = {
    ...DETAIL,
    name: "grafana",
    displayName: "Grafana",
    authType: "cookie",
    instance: { label: "Grafana URL", default: "https://grafana.example.com" },
  };
  function setupCookie() {
    vi.mocked(fetchIntegration).mockResolvedValue(COOKIE_DETAIL as never);
    vi.mocked(fetchConnections).mockResolvedValue({ connections: [{ name: "grafana", connected: true, accounts: 1 }] } as never);
    vi.mocked(listAccounts).mockResolvedValue({
      accounts: [acct(7, "default", "grafana.example.com", { isDefault: true })],
    } as never);
  }

  it("two accounts: each row shows its own host and auto-reconnect state beside the usual actions", async () => {
    vi.mocked(fetchIntegration).mockResolvedValue({
      ...COOKIE_DETAIL,
      autoReconnect: { credentials: [{ key: "password", label: "Password", secret: true }] },
    } as never);
    vi.mocked(fetchConnections).mockResolvedValue({ connections: [{ name: "grafana", connected: true, accounts: 2 }] } as never);
    vi.mocked(listAccounts).mockResolvedValue({
      accounts: [
        acct(7, "default", "Production", {
          isDefault: true,
          instanceHost: "grafana.example.com",
          autoReconnect: { bindings: { password: "pw" }, missing: [], dead: false },
        }),
        acct(8, "uat", "UAT", {
          instanceHost: "uat.example.org",
          autoReconnect: { bindings: { password: "pw" }, missing: [], dead: true, last: { at: Date.now(), ok: false, error: "x" } },
        }),
      ],
    } as never);
    renderAt("/apps/grafana");
    const box = (await screen.findByRole("heading", { name: "Accounts (2)" })).closest("section")!;
    const prod = within(box).getByText("Production").closest(".ui-list-row") as HTMLElement;
    const uat = within(box).getByText("UAT").closest(".ui-list-row") as HTMLElement;
    expect(within(prod).getByText("grafana.example.com")).toBeInTheDocument();
    expect(within(prod).getByText("auto-reconnect ready")).toBeInTheDocument();
    expect(within(uat).getByText("uat.example.org")).toBeInTheDocument();
    expect(within(uat).getByText("auto-reconnect failed: x")).toBeInTheDocument();
    for (const row of [prod, uat]) {
      expect(within(row).getByRole("button", { name: "Edit label" })).toBeInTheDocument();
      expect(within(row).getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
      expect(within(row).getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
      expect(within(row).getByRole("button", { name: /^Auto-reconnect settings for / })).toBeInTheDocument();
    }
    expect(within(uat).getByRole("button", { name: "Set default" })).toBeInTheDocument();
  });

  it("an older server with no per-row autoReconnect: the default row falls back to the connection's state, others show none", async () => {
    vi.mocked(fetchIntegration).mockResolvedValue({
      ...COOKIE_DETAIL,
      autoReconnect: { credentials: [{ key: "password", label: "Password", secret: true }] },
    } as never);
    vi.mocked(fetchConnections).mockResolvedValue({
      connections: [
        {
          name: "grafana",
          connected: true,
          accounts: 2,
          autoReconnect: { bindings: {}, missing: [], dead: true, last: { at: Date.now(), ok: false, error: "login form changed" } },
        },
      ],
    } as never);
    vi.mocked(listAccounts).mockResolvedValue({
      accounts: [
        acct(7, "default", "Production", { isDefault: true, instanceHost: "grafana.example.com" }),
        acct(8, "uat", "UAT", { instanceHost: "uat.example.org" }),
      ],
    } as never);
    renderAt("/apps/grafana");
    const box = (await screen.findByRole("heading", { name: "Accounts (2)" })).closest("section")!;
    const prod = within(box).getByText("Production").closest(".ui-list-row") as HTMLElement;
    const uat = within(box).getByText("UAT").closest(".ui-list-row") as HTMLElement;
    expect(within(prod).getByText("auto-reconnect failed: login form changed")).toBeInTheDocument();
    expect(within(prod).getByRole("button", { name: "Auto-reconnect settings for Production" })).toBeInTheDocument();
    // No state to show for a non-default row, and so no settings for it either.
    expect(within(uat).queryByText(/auto-reconnect/)).toBeNull();
    expect(within(uat).queryByRole("button", { name: /^Auto-reconnect settings/ })).toBeNull();
  });

  it("page-level Reconnect renews that account by id, without a URL prompt or the legacy route", async () => {
    setupCookie();
    renderAt("/apps/grafana");
    fireEvent.click(await screen.findByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(startAccountAuth).toHaveBeenCalledWith("grafana", "reconnect:7", undefined));
    expect(screen.queryByLabelText("Grafana URL")).toBeNull();
    expect(startIntegrationAuth).not.toHaveBeenCalled();
  });

  it("Add account asks for the URL and sends it with the add intent; a 409 is shown", async () => {
    setupCookie();
    vi.mocked(startAccountAuth).mockRejectedValue(
      new Error('grafana.example.com is already connected to grafana as account "grafana.example.com". Reconnect that account instead: one account per instance host is supported.')
    );
    renderAt("/apps/grafana");
    fireEvent.click(await screen.findByRole("button", { name: "Add account" }));
    fireEvent.change(await screen.findByLabelText("Grafana URL"), { target: { value: "https://grafana.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(startAccountAuth).toHaveBeenCalledWith("grafana", "add", "https://grafana.example.com"));
    expect(await screen.findByText(/is already connected to grafana as account/)).toBeInTheDocument();
    expect(startIntegrationAuth).not.toHaveBeenCalled();
  });
});
