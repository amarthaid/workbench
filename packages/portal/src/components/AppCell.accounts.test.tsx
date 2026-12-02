import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppCell } from "./AppCell";
import { AppQuickView } from "./AppQuickView";
import type { IntegrationSummary } from "../api";

vi.mock("../api", () => ({ fetchIntegration: vi.fn().mockResolvedValue({ tools: [] }) }));

const ACME: IntegrationSummary = { name: "acme", displayName: "Acme", version: "1", toolCount: 1, authType: "oauth2", configured: true };

describe("the connection chip with more than one account", () => {
  const cell = (accounts?: number) =>
    render(<AppCell integration={ACME} connected accounts={accounts} busy={false} onOpen={() => {}} onConnect={() => {}} />);

  it("reads Connected (2) with two accounts", () => {
    cell(2);
    expect(screen.getByText("Connected (2)")).toBeInTheDocument();
  });

  it("reads plain Connected with one account, none reported, or an older server", () => {
    for (const n of [1, 0, undefined]) {
      const { unmount } = cell(n);
      expect(screen.getByText("Connected")).toBeInTheDocument();
      unmount();
    }
  });

  it("the quick view chip matches and lists nothing extra", () => {
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <AppQuickView integration={ACME} connected accounts={3} busy={false} onConnect={() => {}} onClose={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    expect(screen.getByText("Connected (3)")).toBeInTheDocument();
    expect(screen.queryByText(/Accounts/)).toBeNull();
  });
});
