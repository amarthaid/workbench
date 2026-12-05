import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ConfirmActionModal } from "./ConfirmActionModal";
import type { ConfirmRequest } from "./bridge";

const base: ConfirmRequest = { tool: "github_merge_pr", integration: "github", integrationName: "GitHub", args: { id: 7 } };

describe("ConfirmActionModal", () => {
  it("keeps the tool wording for a tool call", () => {
    render(<ConfirmActionModal request={base} onAllow={vi.fn()} onDeny={vi.fn()} />);
    expect(screen.getByText("Allow this action?")).toBeInTheDocument();
  });

  it("leads with the action name, then params, then the tool beneath", () => {
    render(
      <ConfirmActionModal
        request={{ ...base, action: { name: "refund", description: "Refund an order" }, params: { id: 7 }, description: "Refund an order" }}
        onAllow={vi.fn()}
        onDeny={vi.fn()}
      />
    );
    expect(screen.getByRole("heading", { name: "Allow refund?" })).toBeInTheDocument();
    expect(screen.getByText("Refund an order")).toBeInTheDocument();
    expect(screen.getByText("id")).toBeInTheDocument();
    expect(screen.getByText("7")).toBeInTheDocument();
    expect(screen.getByText("github_merge_pr")).toBeInTheDocument();
    expect(screen.getByText(/on GitHub/)).toBeInTheDocument();
  });

  it("asks as the owner for a delegated action", () => {
    render(
      <ConfirmActionModal
        request={{ ...base, action: { name: "refund" }, params: {}, runAs: "dev@example.com" }}
        onAllow={vi.fn()}
        onDeny={vi.fn()}
      />
    );
    expect(screen.getByRole("heading", { name: "Run refund as dev@example.com?" })).toBeInTheDocument();
  });
});
