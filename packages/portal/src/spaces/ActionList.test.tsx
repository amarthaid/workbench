import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { SpaceCapabilities } from "./ActionList";
import type { SpaceAction, SpaceTool } from "../spaces-api";

const tools: SpaceTool[] = [
  { name: "github_list_prs", integration: "github", integrationName: "GitHub", effect: "read", connected: true },
  { name: "github_create_issue", integration: "github", integrationName: "GitHub", effect: "write", connected: true, approval: "auto", approvalEditable: true },
  { name: "github_stray", integration: "github", integrationName: "GitHub", effect: "read", connected: true },
];
const actions: SpaceAction[] = [
  { name: "list_prs", description: "Open pull requests", tool: "github_list_prs", integration: "github", integrationName: "GitHub", effect: "read", approval: null, flags: [] },
  { name: "file_bug", description: "Open a bug", tool: "github_create_issue", integration: "github", integrationName: "GitHub", effect: "write", approval: "auto", flags: [] },
  { name: "file_task", tool: "github_create_issue", integration: "github", integrationName: "GitHub", effect: "write", approval: "auto", flags: [] },
];

describe("SpaceCapabilities", () => {
  it("shows the plain tool list without actions", () => {
    render(<SpaceCapabilities tools={tools} />);
    expect(screen.queryByText("This Space can do the following")).toBeNull();
    expect(screen.getByText("github_list_prs")).toBeInTheDocument();
  });

  it("lists actions with description and effect badge, under the heading", () => {
    render(<SpaceCapabilities tools={tools} actions={actions} hasActions />);
    expect(screen.getByRole("heading", { name: "This Space can do the following" })).toBeInTheDocument();
    expect(screen.getByText("Open pull requests")).toBeInTheDocument();
    expect(screen.getAllByText("Reads").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Writes")).toHaveLength(2);
    expect(screen.getByText("file_bug")).toBeInTheDocument();
  });

  it("names the tool each group runs and says when it is shared", () => {
    render(<SpaceCapabilities tools={tools} actions={actions} hasActions />);
    expect(screen.getByText("github_list_prs")).toBeInTheDocument();
    expect(screen.getByText(/shared by 2 actions/)).toBeInTheDocument();
  });

  it("shows the approval control once per tool and edits by tool name", () => {
    const onChange = vi.fn();
    render(<SpaceCapabilities tools={tools} actions={actions} hasActions approvals={{}} onApprovalChange={onChange} />);
    const groups = screen.getAllByRole("group", { name: "Approval for github_create_issue" });
    expect(groups).toHaveLength(1);
    fireEvent.click(within(groups[0]).getByRole("button", { name: "Ask first" }));
    expect(onChange).toHaveBeenCalledWith({ github_create_issue: "ask" });
    expect(screen.queryByRole("group", { name: "Approval for github_list_prs" })).toBeNull();
  });

  it("shows a badge instead of a control when not editable", () => {
    render(<SpaceCapabilities tools={tools} actions={actions} hasActions />);
    expect(screen.getByText("Runs without asking")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /Approval for/ })).toBeNull();
  });

  it("still lists a tool no action uses", () => {
    render(<SpaceCapabilities tools={tools} actions={actions} hasActions />);
    expect(screen.getByText("github_stray")).toBeInTheDocument();
    expect(screen.queryByText("github_create_issue", { selector: ".space-tool-text > .wb-mono" })).toBeNull();
  });

  it("says so when a Space declares an empty action list", () => {
    render(<SpaceCapabilities tools={[]} actions={[]} hasActions />);
    expect(screen.getByText("This Space declares no actions.")).toBeInTheDocument();
  });

  it("shows the static empty state", () => {
    render(<SpaceCapabilities tools={[]} isStatic />);
    expect(screen.getByText("This Space uses no tools. It cannot read or change anything in your apps.")).toBeInTheDocument();
  });
});
