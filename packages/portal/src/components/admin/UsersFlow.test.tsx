import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useParams } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import UsersTab from "./UsersTab";
import UserPage, { isUserTab } from "./UserPage";

const api = vi.hoisted(() => ({
  fetchAdminUsers: vi.fn(),
  fetchAdminUser: vi.fn(),
  fetchAdminUserConnections: vi.fn(),
  fetchAdminUserSpaces: vi.fn(),
}));
vi.mock("../../api", async (orig) => ({ ...(await orig<typeof import("../../api")>()), ...api }));
vi.mock("../../context/AuthContext", () => ({
  useAuth: () => ({ user: { id: "me", email: "admin@example.com", isAdmin: true }, isLoading: false }),
}));

const NOW = Math.floor(Date.now() / 1000);
const row = (id: string, email: string) => ({
  id,
  email,
  created_at: NOW - 86400,
  disabled_at: null,
  status: "active",
  has_api_key: false,
  connection_count: 0,
  custom_app_count: 0,
  last_activity: null,
});

function Page() {
  const p = useParams();
  const sub = (p["*"] ?? "") || "overview";
  return <UserPage id={p.id!} tab={isUserTab(sub) ? sub : "overview"} />;
}

function Where() {
  const l = useLocation();
  return <div data-testid="where">{l.pathname + l.search}</div>;
}

function renderFlow(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Where />
        <Routes>
          <Route path="/admin/users" element={<UsersTab />} />
          <Route path="/admin/users/:id/*" element={<Page />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchAdminUsers.mockResolvedValue({
    users: [row("u1", "dev@example.com"), row("u2", "qa@example.com"), { ...row("u3", "new@example.com"), status: "pending" }],
    total: 3,
  });
  api.fetchAdminUser.mockImplementation(async (id: string) => ({
    ...row(id, id === "u2" ? "qa@example.com" : "dev@example.com"),
    spaces_owned: 0,
    delegated_spaces: 0,
    provider: null,
    identity_synced_at: null,
  }));
  api.fetchAdminUserConnections.mockResolvedValue({ connections: [] });
  api.fetchAdminUserSpaces.mockResolvedValue({ spaces: [], truncated: false });
});

describe("Users list to user page", () => {
  it("clicking anywhere on a row opens that user's page", async () => {
    renderFlow("/admin/users");
    const cell = (await screen.findByText("qa@example.com")).closest("tr")!.querySelectorAll("td")[1];
    fireEvent.click(cell);
    expect(await screen.findByRole("heading", { name: "qa@example.com" })).toBeInTheDocument();
    expect(screen.getByTestId("where")).toHaveTextContent("/admin/users/u2");
  });

  it("the email link opens the page, and Back restores ?q= and ?show=", async () => {
    renderFlow("/admin/users?q=example&show=all");
    expect(await screen.findByText("new@example.com")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "dev@example.com" }));
    expect(await screen.findByRole("heading", { name: "dev@example.com" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Back to Users" }));
    expect(await screen.findByText("new@example.com")).toBeInTheDocument();
    expect(screen.getByTestId("where")).toHaveTextContent("/admin/users?q=example&show=all");
    expect(screen.getByLabelText("Search users by email")).toHaveValue("example");
  });

  it("typing in the search and switching the view write to the URL", async () => {
    renderFlow("/admin/users");
    await screen.findByText("dev@example.com");
    fireEvent.change(screen.getByLabelText("Search users by email"), { target: { value: "qa" } });
    expect(screen.getByTestId("where")).toHaveTextContent("/admin/users?q=qa");
    fireEvent.click(screen.getByRole("button", { name: /Pending/ }));
    expect(screen.getByTestId("where")).toHaveTextContent("/admin/users?q=qa&show=pending");
  });
});
