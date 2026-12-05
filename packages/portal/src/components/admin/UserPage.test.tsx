import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import UserPage, { isUserTab } from "./UserPage";
import { AdminIdentityError } from "../../api";


const api = vi.hoisted(() => ({
  fetchAdminUser: vi.fn(),
  fetchAdminUserConnections: vi.fn(),
  fetchAdminUserSpaces: vi.fn(),
  fetchAdminActivity: vi.fn(),
  fetchIntegrations: vi.fn(),
  disableAdminUser: vi.fn(),
  enableAdminUser: vi.fn(),
  revokeAdminUserKey: vi.fn(),
  getUserPermissions: vi.fn(),
  setUserPermission: vi.fn(),
  clearUserPermission: vi.fn(),
  getUserIdentity: vi.fn(),
  putUserIdentity: vi.fn(),
}));
vi.mock("../../api", async (orig) => ({ ...(await orig<typeof import("../../api")>()), ...api }));
vi.mock("../../context/AuthContext", () => ({
  useAuth: () => ({ user: { id: "me", email: "admin@example.com", isAdmin: true }, isLoading: false }),
}));

const NOW = Math.floor(Date.now() / 1000);

function user(over: Record<string, unknown> = {}) {
  return {
    id: "u1",
    email: "dev@example.com",
    created_at: NOW - 86400,
    disabled_at: null,
    has_api_key: true,
    connection_count: 2,
    custom_app_count: 1,
    last_activity: NOW - 120,
    ...over,
  };
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchAdminUser.mockResolvedValue({ ...user(), spaces_owned: 2, delegated_spaces: 1, provider: "google", identity_synced_at: Date.now() - 2 * 3600_000 });
  api.fetchAdminUserConnections.mockResolvedValue({ connections: [] });
  api.fetchAdminUserSpaces.mockResolvedValue({ spaces: [], truncated: false });
  api.fetchAdminActivity.mockResolvedValue({ stored: true, events: [], next_cursor: null });
  api.fetchIntegrations.mockResolvedValue({ integrations: [] });
  api.disableAdminUser.mockResolvedValue(undefined);
  api.enableAdminUser.mockResolvedValue(undefined);
  api.revokeAdminUserKey.mockResolvedValue(undefined);
  api.setUserPermission.mockResolvedValue(undefined);
  api.clearUserPermission.mockResolvedValue(undefined);
  api.getUserPermissions.mockResolvedValue(perms());
});

function perm(over: Record<string, unknown> = {}) {
  return {
    capability: "spaces.delegate_access",
    label: "Delegate access in Spaces",
    description: "Lets this user share Spaces that run with their connected apps.",
    default: "deny",
    effect: "deny",
    source: "default",
    grantedBy: null,
    grantedByEmail: null,
    grantedAt: null,
    ...over,
  };
}

function perms(over: Record<string, unknown> = {}, delegatedSpaces = 0) {
  return { permissions: [perm(over)], delegatedSpaces };
}

const GRANTED = {
  effect: "allow",
  source: "rule",
  grantedBy: "me",
  grantedByEmail: "admin@example.com",
  grantedAt: Math.floor(new Date(new Date().getFullYear(), 10, 26, 12).getTime() / 1000),
};

let lastClient: QueryClient;

function renderPage(tab = "overview", id = "u1", state?: unknown) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  lastClient = qc;
  const path = `/admin/users/${id}${tab === "overview" ? "" : `/${tab}`}`;
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[state === undefined ? path : { pathname: path, state }]}>
        <Routes>
          <Route path="/admin/users/:id/*" element={<PageRoute />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

import { useParams } from "react-router-dom";
function PageRoute() {
  const p = useParams();
  const sub = (p["*"] ?? "") || "overview";
  return <UserPage id={p.id!} tab={isUserTab(sub) ? sub : "overview"} />;
}

describe("UserPage permissions", () => {
  async function openPanel() {
    renderPage("permissions");
    return screen.findByRole("group", { name: "Delegate access in Spaces for dev@example.com" });
  }

  it("shows a panel for the user with each capability at its default", async () => {
    const group = await openPanel();
    expect(api.getUserPermissions).toHaveBeenCalledWith("u1");
    const row = group.closest(".wb-perm-row") as HTMLElement;
    expect(row).toHaveTextContent("Delegate access in Spaces");
    expect(row).toHaveTextContent("Lets this user share Spaces that run with their connected apps.");
    expect(row).toHaveTextContent("Default: off");
    expect(within(group).getByRole("button", { name: "Default" })).toHaveAttribute("aria-pressed", "true");
    expect(within(group).getByRole("button", { name: "Allow" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("Default follows the instance setting")).toBeInTheDocument();
  });

  it("lists the custom apps capability next to delegation, Default off, and sets Allow without the delegate confirm", async () => {
    api.getUserPermissions.mockResolvedValue({
      permissions: [
        perm(),
        perm({
          capability: "custom_apps.create",
          label: "Add and use custom apps",
          description: "Lets this user connect their own MCP servers as custom apps.",
        }),
      ],
      delegatedSpaces: 2,
    });
    renderPage("permissions");
    const group = await screen.findByRole("group", { name: "Add and use custom apps for dev@example.com" });
    const row = group.closest(".wb-perm-row") as HTMLElement;
    expect(row).toHaveTextContent("Lets this user connect their own MCP servers as custom apps.");
    expect(row).toHaveTextContent("Default: off");
    expect(within(group).getByRole("button", { name: "Default" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("group", { name: "Delegate access in Spaces for dev@example.com" })).toBeInTheDocument();
    fireEvent.click(within(group).getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(api.setUserPermission).toHaveBeenCalledWith("u1", "custom_apps.create", "allow"));
  });

  it("resetting custom apps to Default never shows the delegated Spaces warning", async () => {
    api.getUserPermissions.mockResolvedValue({
      permissions: [
        perm(),
        perm({ capability: "custom_apps.create", label: "Add and use custom apps", description: "x", ...GRANTED }),
      ],
      delegatedSpaces: 3,
    });
    renderPage("permissions");
    const group = await screen.findByRole("group", { name: "Add and use custom apps for dev@example.com" });
    fireEvent.click(within(group).getByRole("button", { name: "Default" }));
    await waitFor(() => expect(api.clearUserPermission).toHaveBeenCalledWith("u1", "custom_apps.create"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("Allow sets the opposite of the default and refreshes the panel", async () => {
    const group = await openPanel();
    api.getUserPermissions.mockResolvedValue(perms(GRANTED));
    fireEvent.click(within(group).getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(api.setUserPermission).toHaveBeenCalledWith("u1", "spaces.delegate_access", "allow"));
    expect(await screen.findByText(/Granted by admin@example.com, 26 Nov/)).toBeInTheDocument();
    expect(within(group).getByRole("button", { name: "Allow" })).toHaveAttribute("aria-pressed", "true");
  });

  it("Default with no delegated Spaces clears the rule without asking", async () => {
    api.getUserPermissions.mockResolvedValue(perms(GRANTED, 0));
    const group = await openPanel();
    fireEvent.click(within(group).getByRole("button", { name: "Default" }));
    await waitFor(() => expect(api.clearUserPermission).toHaveBeenCalledWith("u1", "spaces.delegate_access"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("Default with delegated Spaces asks first; Cancel keeps the grant", async () => {
    api.getUserPermissions.mockResolvedValue(perms(GRANTED, 2));
    const group = await openPanel();
    fireEvent.click(within(group).getByRole("button", { name: "Default" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Remove permission" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent(
      "dev@example.com has 2 Spaces using delegated access. They will stop working for viewers until it is allowed again."
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(api.clearUserPermission).not.toHaveBeenCalled();
  });

  it("Set to Default in the confirmation clears the rule", async () => {
    api.getUserPermissions.mockResolvedValue(perms(GRANTED, 1));
    const group = await openPanel();
    fireEvent.click(within(group).getByRole("button", { name: "Default" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("has 1 Space using delegated access");
    fireEvent.click(within(dialog).getByRole("button", { name: "Set to Default" }));
    await waitFor(() => expect(api.clearUserPermission).toHaveBeenCalledWith("u1", "spaces.delegate_access"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("shows the server's reason when a change is refused", async () => {
    api.setUserPermission.mockRejectedValueOnce(new Error("That user no longer exists."));
    const group = await openPanel();
    fireEvent.click(within(group).getByRole("button", { name: "Allow" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("That user no longer exists.");
  });

  it("says so when the permissions cannot be loaded", async () => {
    api.getUserPermissions.mockRejectedValue(new Error("boom"));
    renderPage("permissions");
    expect(await screen.findByText("Couldn't load permissions.")).toBeInTheDocument();
  });
});

describe("UserPage Identity tab", () => {
  const DEFS = [
    { key: "department", label: "Department", type: "string", allowed_values: null, idp_claim: "department", created_by: "me", created_at: 1 },
    { key: "region", label: "Region", type: "string", allowed_values: ["eu", "us"], idp_claim: null, created_by: "me", created_at: 1 },
    { key: "roles", label: "Roles", type: "string[]", allowed_values: null, idp_claim: null, created_by: "me", created_at: 1 },
    { key: "tier", label: "Tier", type: "string[]", allowed_values: ["gold", "silver"], idp_claim: null, created_by: "me", created_at: 1 },
  ];
  const IDENTITY = {
    groups: [
      { name: "sales", source: "idp" },
      { name: "pilot", source: "admin" },
    ],
    attributes: [
      { key: "department", value: "Sales", source: "idp" },
      { key: "region", value: "eu", source: "admin" },
    ],
    definitions: DEFS,
    synced_at: Date.now() - 3 * 3600 * 1000,
  };

  async function openIdentity() {
    api.getUserIdentity.mockResolvedValue(IDENTITY);
    api.putUserIdentity.mockResolvedValue({ ok: true });
    renderPage("identity");
    await screen.findByRole("button", { name: "Save identity" });
  }

  it("shows provider values read-only, labelled From sign-in with the sync time", async () => {
    await openIdentity();
    expect(screen.getByText("idp:sales")).toBeInTheDocument();
    expect(screen.getByText("department: Sales")).toBeInTheDocument();
    expect(screen.getByText("Last synced 3h ago")).toBeInTheDocument();
    expect(api.getUserIdentity).toHaveBeenCalledWith("u1");
  });

  it("says never synced when there was no sign-in sync", async () => {
    api.getUserIdentity.mockResolvedValue({ ...IDENTITY, synced_at: null });
    renderPage("identity");
    expect(await screen.findByText("Never synced")).toBeInTheDocument();
  });

  it("shows the admin groups with the wb: prefix and one editor per declared attribute", async () => {
    await openIdentity();
    expect(screen.getByLabelText("Groups for dev@example.com")).toBeInTheDocument();
    expect(screen.getByText("pilot")).toBeInTheDocument();
    expect(screen.getByText("wb:")).toBeInTheDocument();
    expect(screen.getByLabelText("Department for dev@example.com").tagName).toBe("INPUT");
    expect(screen.getByLabelText("Region for dev@example.com").tagName).toBe("SELECT");
    expect(screen.getByLabelText("Region for dev@example.com")).toHaveValue("eu");
    expect(screen.getByLabelText("Roles for dev@example.com").tagName).toBe("INPUT");
    expect(screen.getByRole("group", { name: "Tier for dev@example.com" })).toBeInTheDocument();
  });

  it("says an admin value overrides the sign-in value", async () => {
    await openIdentity();
    expect(screen.queryByText(/Overrides the sign-in value/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Department for dev@example.com"), { target: { value: "Ops" } });
    expect(screen.getByText("Overrides the sign-in value (Sales)")).toBeInTheDocument();
  });

  it("Save sends the admin groups and filled attributes only", async () => {
    await openIdentity();
    const groups = screen.getByLabelText("Groups for dev@example.com");
    fireEvent.change(groups, { target: { value: "beta" } });
    fireEvent.keyDown(groups, { key: "Enter" });
    fireEvent.change(screen.getByLabelText("Region for dev@example.com"), { target: { value: "us" } });
    fireEvent.click(screen.getByLabelText("gold"));
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() =>
      expect(api.putUserIdentity).toHaveBeenCalledWith("u1", {
        groups: ["pilot", "beta"],
        attributes: { region: "us", tier: ["gold"] },
      })
    );
    expect(await screen.findByText("Saved")).toBeInTheDocument();
  });

  it("clearing a value drops it from the replacement", async () => {
    await openIdentity();
    fireEvent.change(screen.getByLabelText("Region for dev@example.com"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => expect(api.putUserIdentity).toHaveBeenCalledWith("u1", { groups: ["pilot"], attributes: {} }));
  });

  it("shows the server's field error under the attribute that failed", async () => {
    await openIdentity();
    api.putUserIdentity.mockRejectedValue(new AdminIdentityError(400, { error: "invalid_attribute_value", key: "region" }));
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("That value is not allowed.");
    expect(alert.closest(".wb-identity-cell")).toContainElement(screen.getByLabelText("Region for dev@example.com"));
  });

  it("shows other errors at the top of the section", async () => {
    await openIdentity();
    api.putUserIdentity.mockRejectedValue(new AdminIdentityError(400, { error: "invalid_group" }));
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("A group name is not valid.");
  });

  it("tells the admin to declare attributes when there are none", async () => {
    api.getUserIdentity.mockResolvedValue({ ...IDENTITY, definitions: [] });
    renderPage("identity");
    expect(await screen.findByText(/No attributes are declared yet/)).toBeInTheDocument();
  });

});


describe("UserPage", () => {
  const detail = (over: Record<string, unknown> = {}) => ({
    ...user(), spaces_owned: 2, delegated_spaces: 1, provider: "google", identity_synced_at: Date.now() - 2 * 3600_000, ...over,
  });

  it("shows the header, the breadcrumb and the Overview stats and account box", async () => {
    renderPage();
    expect(await screen.findByRole("heading", { name: "dev@example.com" })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Users/dev@example.com");
    expect(screen.getByRole("link", { name: "Back to Users" })).toHaveAttribute("href", "/admin/users");
    expect(screen.getByText("Active")).toBeInTheDocument();
    expect(document.querySelector(".wb-user-meta")).toHaveTextContent(/Joined .*Last active 2m ago/);
    const stats = screen.getByText("Spaces owned").closest(".ui-stat-cells") as HTMLElement;
    for (const label of ["Connections", "Custom apps", "Spaces owned", "Delegated Spaces", "API key"]) {
      expect(within(stats).getByText(label)).toBeInTheDocument();
    }
    expect(within(stats).getByText("Yes")).toBeInTheDocument();
    expect(screen.getByText("Sign-in provider").nextSibling).toHaveTextContent("Google");
    expect(screen.getByText("Identity last synced").nextSibling).toHaveTextContent("2h ago");
    expect(api.fetchAdminUser).toHaveBeenCalledWith("u1");
  });

  it("omits the provider row when it is unknown", async () => {
    api.fetchAdminUser.mockResolvedValue(detail({ provider: null, identity_synced_at: null }));
    renderPage();
    await screen.findByText("Identity last synced");
    expect(screen.queryByText("Sign-in provider")).toBeNull();
    expect(screen.getByText("Never synced")).toBeInTheDocument();
  });

  it("has one route per sub-tab and marks the open one", async () => {
    renderPage("connections");
    const tabs = await screen.findByRole("tablist", { name: "User sections" });
    expect(within(tabs).getAllByRole("tab").map((t) => t.textContent)).toEqual([
      "Overview", "Permissions", "Identity", "Activity", "Connections", "Spaces",
    ]);
    expect(within(tabs).getByRole("tab", { name: "Connections" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(within(tabs).getByRole("tab", { name: "Spaces" }));
    expect(await screen.findByText("No Spaces.")).toBeInTheDocument();
  });

  it("shows skeletons, not text, while the user loads", () => {
    api.fetchAdminUser.mockReturnValue(new Promise(() => {}));
    renderPage();
    expect(screen.getAllByRole("status", { name: "Loading user" }).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Loading/)).toBeNull();
    expect(screen.getByRole("link", { name: "Back to Users" })).toBeInTheDocument();
  });

  it("says the user was not found, with a link back", async () => {
    api.fetchAdminUser.mockResolvedValue(null);
    renderPage("overview", "nope");
    expect(await screen.findByText("User not found")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to the user list" })).toHaveAttribute("href", "/admin/users");
  });

  it("says so when the user cannot be loaded, and Try again loads it", async () => {
    api.fetchAdminUser.mockRejectedValue(new Error("boom"));
    renderPage();
    expect(await screen.findByText("Couldn't load this user.", undefined, { timeout: 3000 })).toBeInTheDocument();
    api.fetchAdminUser.mockResolvedValue({ ...user(), spaces_owned: 0, delegated_spaces: 0, provider: null, identity_synced_at: null });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "dev@example.com" })).toBeInTheDocument();
    expect(api.fetchAdminUser).toHaveBeenCalledTimes(3);
  });

  it("a rejected fetch shows the error after one retry, not three", async () => {
    api.fetchAdminUser.mockRejectedValue(new Error("boom"));
    renderPage();
    expect(await screen.findByText("Couldn't load this user.", undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(api.fetchAdminUser).toHaveBeenCalledTimes(2);
  });

  it("the back link restores the list's search and view, and names its target", async () => {
    renderPage("overview", "u1", { listSearch: "?q=dev&show=all" });
    const back = await screen.findByRole("link", { name: "Back to Users" });
    expect(back).toHaveAttribute("href", "/admin/users?q=dev&show=all");
  });

  it("keeps the list search when moving between sub-tabs", async () => {
    renderPage("overview", "u1", { listSearch: "?q=dev" });
    fireEvent.click(await screen.findByRole("tab", { name: "Spaces" }));
    expect(await screen.findByText("No Spaces.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to Users" })).toHaveAttribute("href", "/admin/users?q=dev");
  });

  it("titles the document with the user and restores it after", async () => {
    document.title = "workbench";
    const { unmount } = renderPage();
    await screen.findByRole("heading", { name: "dev@example.com" });
    expect(document.title).toBe("dev@example.com · Users · workbench");
    unmount();
    expect(document.title).toBe("workbench");
  });

  describe("account actions", () => {
    it("disabling asks for confirmation first, then calls the API and refreshes", async () => {
      renderPage();
      fireEvent.click(await screen.findByRole("button", { name: "Disable dev@example.com" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(/signed out/i)).toBeInTheDocument();
      expect(api.disableAdminUser).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole("button", { name: "Disable" }));
      await waitFor(() => expect(api.disableAdminUser).toHaveBeenCalledWith("u1"));
      await waitFor(() => expect(api.fetchAdminUser).toHaveBeenCalledTimes(2));
    });

    it("an action invalidates the user queries and the approvals queue, and nothing else", async () => {
      renderPage();
      const spy = vi.spyOn(lastClient, "invalidateQueries");
      fireEvent.click(await screen.findByRole("button", { name: "Revoke API key for dev@example.com" }));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke key" }));
      await waitFor(() => expect(api.revokeAdminUserKey).toHaveBeenCalledWith("u1"));
      await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
      expect(spy.mock.calls.map((c) => c[0]?.queryKey)).toEqual([["admin", "users"], ["admin", "approvals"]]);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("cancelling the confirmation does nothing", async () => {
      renderPage();
      fireEvent.click(await screen.findByRole("button", { name: "Disable dev@example.com" }));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
      expect(api.disableAdminUser).not.toHaveBeenCalled();
    });

    it("revoking a key asks first, and is offered only when the user has a key", async () => {
      renderPage();
      fireEvent.click(await screen.findByRole("button", { name: "Revoke API key for dev@example.com" }));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke key" }));
      await waitFor(() => expect(api.revokeAdminUserKey).toHaveBeenCalledWith("u1"));
    });

    it("offers no Revoke without a key", async () => {
      api.fetchAdminUser.mockResolvedValue(detail({ has_api_key: false }));
      renderPage();
      await screen.findByRole("heading", { name: "dev@example.com" });
      expect(screen.queryByRole("button", { name: /Revoke API key/ })).toBeNull();
    });

    it("offers Approve for a pending user, with no confirmation", async () => {
      api.fetchAdminUser.mockResolvedValue(detail({ status: "pending" }));
      renderPage();
      expect(await screen.findByText("Pending")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^Enable/ })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Approve dev@example.com" }));
      await waitFor(() => expect(api.enableAdminUser).toHaveBeenCalledWith("u1"));
    });

    it("offers Enable, and no Disable, for a disabled user", async () => {
      api.fetchAdminUser.mockResolvedValue(detail({ disabled_at: NOW - 5, status: "disabled" }));
      renderPage();
      expect(await screen.findByText("Disabled")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^Disable/ })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Enable dev@example.com" }));
      await waitFor(() => expect(api.enableAdminUser).toHaveBeenCalledWith("u1"));
    });

    it("offers no Disable on your own page", async () => {
      api.fetchAdminUser.mockResolvedValue(detail({ id: "me", email: "admin@example.com" }));
      renderPage("overview", "me");
      await screen.findByRole("heading", { name: "admin@example.com" });
      expect(screen.queryByRole("button", { name: /^Disable/ })).toBeNull();
    });

    it("shows the server's reason when an action is refused", async () => {
      api.disableAdminUser.mockRejectedValueOnce(new Error("Admins named in ADMIN_EMAILS can't be disabled here."));
      renderPage();
      fireEvent.click(await screen.findByRole("button", { name: "Disable dev@example.com" }));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Disable" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("can't be disabled here");
    });

    it("uses red-text outline buttons for Disable and Revoke", async () => {
      renderPage();
      for (const name of ["Disable dev@example.com", "Revoke API key for dev@example.com"]) {
        const b = await screen.findByRole("button", { name });
        expect(b).toHaveClass("wb-btn-danger-text");
        expect(b).not.toHaveClass("ui-button-danger");
      }
    });
  });

  describe("Connections tab", () => {
    it("lists integrations with status and date, and nothing token related", async () => {
      api.fetchAdminUserConnections.mockResolvedValue({
        connections: [
          { integration: "google-sheets", integration_name: "Google Sheets", kind: "integration", status: "connected", connected_at: NOW - 86400 * 3 },
          { integration: "slack", integration_name: "Slack", kind: "integration", status: "needs_reconnect", connected_at: NOW - 86400 * 9 },
        ],
      });
      renderPage("connections");
      expect(await screen.findByText("Google Sheets")).toBeInTheDocument();
      expect(screen.getByText("Connected")).toBeInTheDocument();
      expect(screen.getByText("Needs reconnect")).toBeInTheDocument();
      expect(screen.getAllByText(/^Connected \d/)).toHaveLength(2);
      expect(api.fetchAdminUserConnections).toHaveBeenCalledWith("u1");
    });

    it("has an empty state", async () => {
      renderPage("connections");
      expect(await screen.findByText("No connections.")).toBeInTheDocument();
    });

    it("marks custom apps with a chip and a neutral icon instead of a logo", async () => {
      api.fetchAdminUserConnections.mockResolvedValue({
        connections: [
          { integration: "custom:abc", integration_name: "Acme Tracker", kind: "custom_app", status: "connected", connected_at: NOW },
          { integration: "slack", integration_name: "Slack", kind: "integration", status: "connected", connected_at: NOW },
        ],
      });
      renderPage("connections");
      const row = (await screen.findByText("Acme Tracker")).closest(".ui-list-row") as HTMLElement;
      expect(within(row).getByText("Custom app")).toBeInTheDocument();
      expect(row.querySelector(".wb-custom-app-icon")).not.toBeNull();
      const slack = screen.getByText("Slack").closest(".ui-list-row") as HTMLElement;
      expect(within(slack).queryByText("Custom app")).toBeNull();
    });

    it("shows repeated rows for several connections to one integration", async () => {
      const row = { integration: "slack", integration_name: "Slack", kind: "integration", status: "connected", connected_at: NOW };
      api.fetchAdminUserConnections.mockResolvedValue({ connections: [row, row] });
      renderPage("connections");
      expect(await screen.findAllByText("Slack")).toHaveLength(2);
    });

    it("a failed load shows the error with Try again, not an empty list", async () => {
      api.fetchAdminUserConnections.mockRejectedValue(new Error("boom"));
      renderPage("connections");
      expect(await screen.findByText("Couldn't load connections.", undefined, { timeout: 3000 })).toBeInTheDocument();
      expect(screen.queryByText("No connections.")).toBeNull();
      api.fetchAdminUserConnections.mockResolvedValue({
        connections: [{ integration: "slack", integration_name: "Slack", kind: "integration", status: "connected", connected_at: NOW }],
      });
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByText("Slack")).toBeInTheDocument();
    });
  });

  describe("Spaces tab", () => {
    it("shows audience, delegation badges and a link to open each Space", async () => {
      api.fetchAdminUserSpaces.mockResolvedValue({
        spaces: [
          { name: "orders", title: "Orders", visibility: "users", delegate_access: true, delegation_suspended: false, updated_at: Date.now() - 86400_000 },
          { name: "pr-timeline", title: "PR timeline", visibility: "org", delegate_access: true, delegation_suspended: true, updated_at: Date.now() - 86400_000 },
          { name: "notes", title: "Notes", visibility: "private", delegate_access: false, delegation_suspended: false, updated_at: Date.now() },
        ],
      });
      renderPage("spaces");
      expect(await screen.findByRole("link", { name: "Orders" })).toHaveAttribute("href", "/s/orders");
      expect(screen.getByText("Specific people")).toBeInTheDocument();
      expect(screen.getByText("Everyone signed in")).toBeInTheDocument();
      expect(screen.getByText("Only them")).toBeInTheDocument();
      expect(screen.getByText("Delegated")).toBeInTheDocument();
      expect(screen.getByText("Delegated, paused")).toBeInTheDocument();
    });

    it("has an empty state", async () => {
      renderPage("spaces");
      expect(await screen.findByText("No Spaces.")).toBeInTheDocument();
      expect(screen.queryByText(/Showing the first 200/)).toBeNull();
    });

    it("says when the list stops at 200", async () => {
      api.fetchAdminUserSpaces.mockResolvedValue({
        spaces: [{ name: "orders", title: "Orders", visibility: "users", delegate_access: false, delegation_suspended: false, updated_at: Date.now() }],
        truncated: true,
      });
      renderPage("spaces");
      expect(await screen.findByText("Showing the first 200 Spaces")).toBeInTheDocument();
    });

    it("a failed load shows the error with Try again, not an empty list", async () => {
      api.fetchAdminUserSpaces.mockRejectedValue(new Error("boom"));
      renderPage("spaces");
      expect(await screen.findByText("Couldn't load Spaces.", undefined, { timeout: 3000 })).toBeInTheDocument();
      expect(screen.queryByText("No Spaces.")).toBeNull();
      api.fetchAdminUserSpaces.mockResolvedValue({ spaces: [], truncated: false });
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByText("No Spaces.")).toBeInTheDocument();
    });
  });

  describe("Activity tab", () => {
    it("asks for this user's events only and hides the person filter", async () => {
      renderPage("activity");
      await waitFor(() => expect(api.fetchAdminActivity).toHaveBeenCalled());
      expect(api.fetchAdminActivity.mock.calls[0][0]).toMatchObject({ email: "dev@example.com" });
      fireEvent.click(await screen.findByRole("button", { name: "Filters" }));
      const pop = screen.getByRole("dialog", { name: "Filters" });
      expect(within(pop).getByText("Credential")).toBeInTheDocument();
      expect(within(pop).queryByText("User")).toBeNull();
    });

    it("labels the second column Origin, not User", async () => {
      api.fetchAdminActivity.mockResolvedValue({
        stored: true,
        events: [{ id: 1, user_id: "u1", user_email: "dev@example.com", created_at: NOW - 60, integration: null, tool: "x_tool", success: true, duration_ms: 5, auth: "session" }],
        next_cursor: null,
      });
      renderPage("activity");
      const table = await screen.findByRole("table", { name: "Tool calls by dev@example.com" });
      expect(within(table).getByRole("columnheader", { name: "Origin" })).toBeInTheDocument();
      expect(within(table).queryByRole("columnheader", { name: "User" })).toBeNull();
    });

    it("a failed load shows the error", async () => {
      api.fetchAdminActivity.mockRejectedValue(new Error("boom"));
      renderPage("activity");
      expect(await screen.findByText("Couldn't load activity.")).toBeInTheDocument();
    });
  });
});
