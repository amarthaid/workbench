import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithClient } from "../../test-utils";
import ConfigTab from "./ConfigTab";

const api = vi.hoisted(() => ({
  fetchAdminConfig: vi.fn(),
  fetchAdminUsers: vi.fn(),
  setAdminIntegrationEnabled: vi.fn(),
  setAdminBrowserBlockedDomains: vi.fn(),
  setAdminSessionTransfer: vi.fn(),
}));
vi.mock("../../api", async (orig) => ({ ...(await orig<typeof import("../../api")>()), ...api }));

const CONFIG = {
  integrations: [
    { name: "acme", display_name: "Acme", enabled: true },
    { name: "demo-repo", display_name: "Demo Repo", enabled: false },
  ],
  browser_blocked_domains: ["blocked.example"],
  browser_allowed_domains: [] as string[],
};

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchAdminConfig.mockResolvedValue(CONFIG);
  api.fetchAdminUsers.mockResolvedValue({
    users: [
      { id: "u1", email: "dev@example.com" },
      { id: "u2", email: "other@example.com" },
    ],
    total: 2,
  });
  api.setAdminIntegrationEnabled.mockResolvedValue(undefined);
  api.setAdminBrowserBlockedDomains.mockResolvedValue(undefined);
  api.setAdminSessionTransfer.mockResolvedValue(undefined);
});

describe("ConfigTab integrations", () => {
  it("lists each integration with its state", async () => {
    renderWithClient(<ConfigTab />);
    const acme = (await screen.findByText("Acme")).closest("tr")!;
    expect(acme).toHaveTextContent("Enabled");
    expect(screen.getByText("Demo Repo").closest("tr")).toHaveTextContent("Disabled");
  });

  it("disabling asks for confirmation, then saves and refreshes", async () => {
    renderWithClient(<ConfigTab />);
    await screen.findByText("Acme");
    fireEvent.click(screen.getByRole("button", { name: "Disable Acme" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/every user/i)).toBeInTheDocument();
    expect(api.setAdminIntegrationEnabled).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Disable" }));
    await waitFor(() => expect(api.setAdminIntegrationEnabled).toHaveBeenCalledWith("acme", false));
    await waitFor(() => expect(api.fetchAdminConfig).toHaveBeenCalledTimes(2));
  });

  it("enabling needs no confirmation", async () => {
    renderWithClient(<ConfigTab />);
    await screen.findByText("Demo Repo");
    fireEvent.click(screen.getByRole("button", { name: "Enable Demo Repo" }));
    await waitFor(() => expect(api.setAdminIntegrationEnabled).toHaveBeenCalledWith("demo-repo", true));
  });

  it("shows the server's reason when a change is refused", async () => {
    api.setAdminIntegrationEnabled.mockRejectedValueOnce(new Error("That integration is not registered."));
    renderWithClient(<ConfigTab />);
    await screen.findByText("Demo Repo");
    fireEvent.click(screen.getByRole("button", { name: "Enable Demo Repo" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("not registered");
  });

  it("shows an error state when the config cannot be loaded", async () => {
    api.fetchAdminConfig.mockRejectedValue(new Error("boom"));
    renderWithClient(<ConfigTab />);
    expect(await screen.findByText("Couldn't load config.")).toBeInTheDocument();
  });
});

describe("ConfigTab custom apps", () => {
  it("no longer has the custom apps policy box", async () => {
    renderWithClient(<ConfigTab />);
    await screen.findByText("Acme");
    expect(screen.queryByLabelText("Who can add custom apps")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save policy" })).not.toBeInTheDocument();
    expect(api.fetchAdminUsers).not.toHaveBeenCalled();
  });
});

describe("ConfigTab browser blocklist", () => {
  it("shows the current list and saves the edited one, split on lines, spaces and commas", async () => {
    renderWithClient(<ConfigTab />);
    const box = (await screen.findByLabelText(/agent browser tabs may not load/i)) as HTMLTextAreaElement;
    expect(box.value).toBe("blocked.example");
    const save = screen.getByRole("button", { name: "Save blocklist" });
    expect(save).toBeDisabled();
    fireEvent.change(box, { target: { value: "blocked.example\nads.example, ads.example  other.example" } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(api.setAdminBrowserBlockedDomains).toHaveBeenCalledWith(["blocked.example", "ads.example", "other.example"], [])
    );
  });

  it("saves allow exceptions alongside the blocklist", async () => {
    renderWithClient(<ConfigTab />);
    const block = await screen.findByLabelText(/agent browser tabs may not load/i);
    const allow = screen.getByLabelText(/Exceptions/i);
    fireEvent.change(block, { target: { value: "*.prod.example.com" } });
    fireEvent.change(allow, { target: { value: "x.prod.example.com\nz.prod.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Save blocklist" }));
    await waitFor(() =>
      expect(api.setAdminBrowserBlockedDomains).toHaveBeenCalledWith(
        ["*.prod.example.com"],
        ["x.prod.example.com", "z.prod.example.com"]
      )
    );
  });

  it("shows the stored exceptions, and editing only them enables Save", async () => {
    api.fetchAdminConfig.mockResolvedValue({ ...CONFIG, browser_allowed_domains: ["x.prod.example.com"] });
    renderWithClient(<ConfigTab />);
    const allow = (await screen.findByLabelText(/Exceptions/i)) as HTMLTextAreaElement;
    expect(allow.value).toBe("x.prod.example.com");
    const save = screen.getByRole("button", { name: "Save blocklist" });
    expect(save).toBeDisabled();
    fireEvent.change(allow, { target: { value: "" } });
    expect(save).toBeEnabled();
  });

  it("shows the server's reason when an entry is refused", async () => {
    api.setAdminBrowserBlockedDomains.mockRejectedValueOnce(new Error("Some entries are not valid domains: com"));
    renderWithClient(<ConfigTab />);
    const box = await screen.findByLabelText(/agent browser tabs may not load/i);
    fireEvent.change(box, { target: { value: "com" } });
    fireEvent.click(screen.getByRole("button", { name: "Save blocklist" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("not valid domains: com");
  });
});

describe("ConfigTab session transfer", () => {
  it("is a switch, off when the server says nothing (an older server)", async () => {
    renderWithClient(<ConfigTab />);
    const sw = await screen.findByRole("switch", { name: "Show session export and import on app pages" });
    expect(sw).toHaveAttribute("aria-checked", "false");
  });

  it("turning it on saves at once and refreshes", async () => {
    renderWithClient(<ConfigTab />);
    const sw = await screen.findByRole("switch", { name: "Show session export and import on app pages" });
    fireEvent.click(sw);
    await waitFor(() => expect(api.setAdminSessionTransfer).toHaveBeenCalledWith(true));
    await waitFor(() => expect(api.fetchAdminConfig).toHaveBeenCalledTimes(2));
  });

  it("shows the stored state and turns it off", async () => {
    api.fetchAdminConfig.mockResolvedValue({ ...CONFIG, session_transfer_enabled: true });
    renderWithClient(<ConfigTab />);
    const sw = await screen.findByRole("switch", { name: "Show session export and import on app pages" });
    expect(sw).toHaveAttribute("aria-checked", "true");
    fireEvent.click(sw);
    await waitFor(() => expect(api.setAdminSessionTransfer).toHaveBeenCalledWith(false));
  });

  it("shows a failed save", async () => {
    api.setAdminSessionTransfer.mockRejectedValue(new Error("Forbidden"));
    renderWithClient(<ConfigTab />);
    fireEvent.click(await screen.findByRole("switch", { name: "Show session export and import on app pages" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Forbidden");
  });
});
