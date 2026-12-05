import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import UsersTab from "./UsersTab";


const api = vi.hoisted(() => ({
  fetchAdminUsers: vi.fn(),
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
  api.fetchAdminUsers.mockResolvedValue({ users: [user()], total: 1 });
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


function renderList(path = "/admin/users") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <UsersTab />
      </MemoryRouter>
    </QueryClientProvider>
  );
}
describe("UsersTab", () => {
  it("lists users with counts, key state and status", async () => {
    api.fetchAdminUsers.mockResolvedValue({
      users: [user(), user({ id: "u2", email: "off@example.com", disabled_at: NOW - 5, has_api_key: false, last_activity: null })],
      total: 2,
    });
    renderList();
    const dev = (await screen.findByText("dev@example.com")).closest("tr")!;
    expect(dev).toHaveTextContent("Active");
    expect(dev).toHaveTextContent("2");
    const off = screen.getByText("off@example.com").closest("tr")!;
    expect(off).toHaveTextContent("Disabled");
    expect(off).toHaveTextContent("Never");
    expect(off).not.toHaveTextContent("\u2014");
  });

  it("shows empty and error states", async () => {
    api.fetchAdminUsers.mockResolvedValueOnce({ users: [], total: 0 });
    const { unmount } = renderList();
    expect(await screen.findByText("No users yet.")).toBeInTheDocument();
    unmount();
    api.fetchAdminUsers.mockRejectedValue(new Error("boom"));
    renderList();
    expect(await screen.findByText("Couldn't load users.")).toBeInTheDocument();
  });


  it("each row opens that user's page through a link in the user cell, with no row action buttons", async () => {
    renderList();
    const link = await screen.findByRole("link", { name: "dev@example.com" });
    expect(link).toHaveAttribute("href", "/admin/users/u1");
    const row = link.closest("tr")!;
    expect(within(row).queryByRole("button")).toBeNull();
    expect(screen.queryByRole("button", { name: /Permissions for|Identity for|Disable|Revoke key|Approve|Enable/ })).toBeNull();
  });

  it("keeps the search and view in the URL so the page's back link can restore them", async () => {
    api.fetchAdminUsers.mockResolvedValue({ users: [user(), user({ id: "u2", email: "qa@example.com" })], total: 2 });
    renderList("/admin/users?q=qa");
    expect(await screen.findByText("qa@example.com")).toBeInTheDocument();
    expect(screen.queryByText("dev@example.com")).toBeNull();
    expect(screen.getByLabelText("Search users by email")).toHaveValue("qa");
  });
});

describe("UsersTab search", () => {
  const MANY = [
    user({ id: "u1", email: "alice@example.com" }),
    user({ id: "u2", email: "Bob.Builder@example.com" }),
    user({ id: "u3", email: "carol@corp.example.org" }),
    user({ id: "u4", email: null }),
  ];

  beforeEach(() => {
    api.fetchAdminUsers.mockResolvedValue({ users: MANY, total: 4 });
  });

  const search = (value: string) =>
    fireEvent.change(screen.getByLabelText("Search users by email"), { target: { value } });

  it("filters the list by email as you type, ignoring case", async () => {
    renderList();
    await screen.findByText("alice@example.com");
    search("BOB");
    expect(screen.getByText("Bob.Builder@example.com")).toBeInTheDocument();
    expect(screen.queryByText("alice@example.com")).not.toBeInTheDocument();
    expect(screen.queryByText("carol@corp.example.org")).not.toBeInTheDocument();
  });

  it("matches anywhere in the address, and ignores surrounding spaces", async () => {
    renderList();
    await screen.findByText("alice@example.com");
    search("  corp.example ");
    expect(screen.getByText("carol@corp.example.org")).toBeInTheDocument();
    expect(screen.queryByText("alice@example.com")).not.toBeInTheDocument();
  });

  it("says how many match, and restores the full list when cleared", async () => {
    renderList();
    await screen.findByText("alice@example.com");
    search("example.com");
    expect(screen.getByText("Showing 2 of 4 users.")).toBeInTheDocument();
    search("");
    expect(screen.queryByText(/Showing \d+ of/)).not.toBeInTheDocument();
    expect(screen.getByText("carol@corp.example.org")).toBeInTheDocument();
  });

  it("explains when nothing matches, instead of showing an empty table", async () => {
    renderList();
    await screen.findByText("alice@example.com");
    search("nobody-here");
    expect(screen.getByText('No users match "nobody-here".')).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("links the right user while a filter is applied", async () => {
    renderList();
    await screen.findByText("alice@example.com");
    search("carol");
    expect(screen.getByRole("link", { name: "carol@corp.example.org" })).toHaveAttribute("href", "/admin/users/u3");
  });

  it("is honest when the server list was cut off, since search only covers what was loaded", async () => {
    api.fetchAdminUsers.mockResolvedValue({ users: MANY, total: 900 });
    renderList();
    await screen.findByText("alice@example.com");
    expect(screen.getByText(/Loaded the first 4 of 900 users/)).toBeInTheDocument();
  });
});

describe("UsersTab pending sign-ups", () => {
    const pendingUser = (over: Record<string, unknown> = {}) =>
      user({ id: "p1", email: "new@example.com", status: "pending", has_api_key: false, last_activity: null, ...over });

    beforeEach(() => {
      api.fetchAdminUsers.mockResolvedValue({
        users: [user({ status: "active" }), pendingUser(), user({ id: "u3", email: "off@example.com", status: "disabled", disabled_at: NOW - 5 })],
        total: 3,
      });
    });

    it("hides pending users by default and shows how many wait on the filter chip", async () => {
      renderList();
      expect(await screen.findByText("dev@example.com")).toBeInTheDocument();
      expect(screen.queryByText("new@example.com")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Pending (1)" })).toBeInTheDocument();
      expect(screen.getByText("off@example.com")).toBeInTheDocument();
    });

    it("shows pending users with a Pending badge under the Pending view", async () => {
      renderList();
      fireEvent.click(await screen.findByRole("button", { name: "Pending (1)" }));
      const row = (await screen.findByText("new@example.com")).closest("tr")!;
      expect(within(row).getByText("Pending")).toBeInTheDocument();
      expect(screen.queryByText("dev@example.com")).not.toBeInTheDocument();
    });

    it("shows a Disabled badge for a disabled user", async () => {
      renderList();
      const row = (await screen.findByText("off@example.com")).closest("tr")!;
      expect(within(row).getByText("Disabled")).toBeInTheDocument();
    });

    it("shows everyone under All", async () => {
      renderList();
      fireEvent.click(await screen.findByRole("button", { name: "All" }));
      expect(await screen.findByText("new@example.com")).toBeInTheDocument();
      expect(screen.getByText("dev@example.com")).toBeInTheDocument();
    });

    it("treats a row without status as active or disabled by disabled_at", async () => {
      api.fetchAdminUsers.mockResolvedValue({ users: [user(), user({ id: "u3", email: "off@example.com", disabled_at: NOW - 5 })], total: 2 });
      renderList();
      expect(await screen.findByText("dev@example.com")).toBeInTheDocument();
      expect(screen.getByText("off@example.com")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Pending (0)" })).toBeInTheDocument();
    });
  });