import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppCell } from "./AppCell";
import { AppQuickView } from "./AppQuickView";
import type { IntegrationSummary } from "../api";

vi.mock("../api", () => ({ fetchIntegration: vi.fn(() => new Promise(() => {})) }));

// The server answers null while this pod has not yet discovered a custom app's tools.
const CUSTOM: IntegrationSummary = { name: "custom:1", displayName: "Acme MCP", version: "MCP", toolCount: null, authType: "oauth2", custom: true, configured: true };

describe("a custom app whose tool count is not known yet", () => {
  it("the cell reads MCP server alone", () => {
    render(<AppCell integration={CUSTOM} connected busy={false} onOpen={() => {}} onConnect={() => {}} />);
    expect(screen.getByText("MCP server")).toBeInTheDocument();
    expect(screen.queryByText(/tools/)).toBeNull();
  });

  it("the cell still shows a known count", () => {
    render(<AppCell integration={{ ...CUSTOM, toolCount: 3 }} connected busy={false} onOpen={() => {}} onConnect={() => {}} />);
    expect(screen.getByText("3 tools · MCP server")).toBeInTheDocument();
  });

  it("the quick view leaves the count out", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <AppQuickView integration={CUSTOM} connected busy={false} onConnect={() => {}} onClose={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const facts = screen.getByText("oauth2").parentElement!;
    expect(facts.textContent).toBe("oauth2");
  });
});
