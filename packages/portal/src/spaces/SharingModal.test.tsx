import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SharingModal } from "./SharingModal";
import type { SpaceDetail, SpaceSharing } from "../spaces-api";

vi.mock("../spaces-api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../spaces-api")>();
  return { ...real, updateSpaceSharing: vi.fn(), fetchSpace: vi.fn() };
});

vi.mock("../approvals-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../approvals-api")>()),
  fetchApprovals: vi.fn(async () => []),
  approveApproval: vi.fn(async () => undefined),
  rejectApproval: vi.fn(async () => undefined),
}));
import { approveApproval, fetchApprovals } from "../approvals-api";

import { SpaceApiError, fetchSpace, updateSpaceSharing } from "../spaces-api";

const TOOLS: SpaceDetail["tools"] = [
  { name: "jira_search", integration: "jira", integrationName: "Jira", effect: "read", connected: true, description: "Search issues with JQL.", delegable: true },
  { name: "github_list_prs", integration: "github", integrationName: "GitHub", effect: "read", connected: true, delegable: true },
  { name: "github_merge_pr", integration: "github", integrationName: "GitHub", effect: "destructive", connected: true, delegable: true },
  { name: "sheets_append_row", integration: "sheets", integrationName: "Google Sheets", effect: "write", connected: true, delegable: true },
  { name: "acme_set_secret", integration: "acme", integrationName: "Acme", effect: "write", connected: true, delegable: false },
];

function space(over: Partial<SpaceDetail> = {}): SpaceDetail {
  return {
    name: "sprint-board",
    title: "Sprint Board",
    description: null,
    ownerEmail: "dev@example.com",
    mine: true,
    visibility: "org",
    users: [],
    updatedAt: 1,
    tools: TOOLS,
    consented: true,
    appUrl: "/s/sprint-board/app/sig/",
    delegate_access: false,
    delegation_suspended: false,
    delegation_off: null,
    tools_hash: "hash-1",
    can_delegate: true,
    ...over,
  };
}

const saved = (over: Record<string, unknown> = {}) => ({
  visibility: "org" as const,
  users: [],
  delegate_access: true,
  delegation_suspended: false,
  ...over,
});

let onSaved: Mock<(sharing: SpaceSharing) => void>;
let onClose: Mock<() => void>;

/** Opens the dialog; `s` is what the server holds when it reads the Space again. */
async function open(s: SpaceDetail = space(), stale: SpaceDetail = s) {
  onSaved = vi.fn<(sharing: SpaceSharing) => void>();
  onClose = vi.fn<() => void>();
  vi.mocked(fetchSpace).mockResolvedValue(s);
  render(<SharingModal open space={stale} onClose={onClose} onSaved={onSaved} />);
  await screen.findByText("Who can open this Space");
  // The form's Modal focuses its panel from a passive effect once the fetch
  // lands. On a slow runner that can run after a test has moved focus (say to
  // a tab), pulling it back to the panel. Wait for it before handing over.
  const dialog = screen.getByRole("dialog");
  await waitFor(() => expect(dialog).toHaveFocus());
  return dialog;
}

const primary = (root: HTMLElement = screen.getByRole("dialog")) =>
  within(root).getByRole("button", { name: /^(Save|Review and delegate)$/ });
const toTab = (name: RegExp) => fireEvent.click(screen.getByRole("tab", { name }));
const theSwitch = () => screen.getByRole("switch", { name: "Delegate my access" });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(updateSpaceSharing).mockResolvedValue(saved());
});

describe("SharingModal: approvals summary", () => {
  const withApprovals = (modes: Record<string, "auto" | "ask">): SpaceDetail["tools"] =>
    TOOLS.map((t) => (modes[t.name] ? { ...t, approval: modes[t.name], approvalEditable: true } : t));

  it("counts delegable non-read tools that run without asking", async () => {
    const tools = withApprovals({ github_merge_pr: "ask", sheets_append_row: "auto", acme_set_secret: "auto" });
    const dialog = await open(space({ delegate_access: true, tools }));
    expect(dialog).toHaveTextContent("1 action runs without asking for viewers. Change in View tools.");
  });

  it("uses the plural for several", async () => {
    const tools = withApprovals({ github_merge_pr: "auto", sheets_append_row: "auto" });
    const dialog = await open(space({ delegate_access: true, tools }));
    expect(dialog).toHaveTextContent("2 actions run without asking for viewers. Change in View tools.");
  });

  it("is hidden when delegation is off", async () => {
    const tools = withApprovals({ sheets_append_row: "auto" });
    const dialog = await open(space({ delegate_access: false, tools }));
    expect(dialog).not.toHaveTextContent("without asking for viewers");
  });
});

describe("SharingModal: Delegate my access", () => {
  it("is hidden without the admin permission", async () => {
    await open(space({ can_delegate: false }));
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByText("Delegate my access")).not.toBeInTheDocument();
  });

  it("starts off, with what it means, and lists nothing until turned on", async () => {
    const dialog = await open();
    expect(theSwitch()).toHaveAttribute("aria-checked", "false");
    expect(theSwitch()).toBeEnabled();
    expect(dialog).toHaveTextContent(
      "People who open this Space use your connected apps, not theirs. Every call is logged under both names."
    );
    expect(within(dialog).queryByText("jira_search")).not.toBeInTheDocument();
  });

  it("is disabled on Only me, with a hint", async () => {
    const dialog = await open(space({ visibility: "private" }));
    expect(theSwitch()).toBeDisabled();
    expect(dialog).toHaveTextContent("Share with specific people or everyone signed in to delegate access.");
  });

  it("choosing Only me turns it off in the dialog too", async () => {
    const dialog = await open();
    fireEvent.click(theSwitch());
    expect(theSwitch()).toHaveAttribute("aria-checked", "true");
    toTab(/^People/);
    fireEvent.click(within(dialog).getByRole("radio", { name: /Only me/ }));
    toTab(/^Access/);
    expect(theSwitch()).toHaveAttribute("aria-checked", "false");
    expect(theSwitch()).toBeDisabled();
    expect(within(dialog).queryByText("jira_search")).not.toBeInTheDocument();
  });

  it("turning it on lists every declared tool with its effect, reads included", async () => {
    const dialog = await open();
    fireEvent.click(theSwitch());
    const warning = within(dialog).getByRole("note");
    expect(warning).toHaveTextContent("Viewers can call these with your access, with any input.");
    expect(warning).toHaveTextContent("This is every tool the Space declares, reads included.");
    for (const t of TOOLS) expect(within(warning).getByText(t.name)).toBeInTheDocument();
    const row = (name: string) => within(warning).getByText(name).closest(".ui-box-row")!;
    expect(row("jira_search")).toHaveTextContent("Reads");
    expect(row("github_merge_pr")).toHaveTextContent("Deletes or changes");
    expect(row("sheets_append_row")).toHaveTextContent("Writes");
    expect(row("acme_set_secret")).toHaveTextContent("Owner only");
    expect(row("jira_search")).not.toHaveTextContent("Owner only");
  });

  it("Save asks a second time, and Back returns without saving", async () => {
    const dialog = await open();
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    const confirm = screen.getByRole("dialog");
    expect(within(confirm).getByRole("heading", { name: "Delegate your access?" })).toBeInTheDocument();
    expect(confirm).toHaveTextContent(
      "Everyone signed in who opens Sprint Board will run its tools as you, with your connected apps."
    );
    expect(confirm).toHaveTextContent("Viewers can call these with your access, with any input.");
    expect(within(confirm).getByText("github_merge_pr")).toBeInTheDocument();
    expect(confirm).toHaveTextContent("Every call is logged under both names.");
    expect(updateSpaceSharing).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Back" }));
    expect(theSwitch()).toHaveAttribute("aria-checked", "true");
    expect(updateSpaceSharing).not.toHaveBeenCalled();
  });

  it("Delegate access saves the mode with the reviewed tools_hash, with the audience change", async () => {
    const dialog = await open(space({ visibility: "private" }));
    fireEvent.click(within(dialog).getByLabelText(/Everyone signed in/));
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
    await waitFor(() =>
      expect(updateSpaceSharing).toHaveBeenCalledWith("sprint-board", {
        visibility: "org",
        delegate_access: true,
        tools_hash: "hash-1",
      })
    );
    expect(onSaved).toHaveBeenCalledWith(saved());
    expect(onClose).toHaveBeenCalled();
  });

  it("names the people when shared with specific people", async () => {
    const dialog = await open(space({ visibility: "users", users: ["qa@example.com", "ops@example.com"] }));
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    expect(screen.getByRole("dialog")).toHaveTextContent("The 2 people you shared Sprint Board with will run its tools as you");
  });

  it("already on: a plain Save sends no mode, and turning it off sends false without a second step", async () => {
    let dialog = await open(space({ delegate_access: true }));
    expect(theSwitch()).toHaveAttribute("aria-checked", "true");
    expect(within(dialog).queryByRole("note")).not.toBeInTheDocument();
    fireEvent.click(primary(dialog));
    await waitFor(() => expect(updateSpaceSharing).toHaveBeenCalledWith("sprint-board", {}));

    vi.clearAllMocks();
    document.body.innerHTML = "";
    dialog = await open(space({ delegate_access: true }));
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    await waitFor(() => expect(updateSpaceSharing).toHaveBeenCalledWith("sprint-board", { delegate_access: false }));
  });

  it("on, then Only me: saves the private audience with the mode off", async () => {
    const dialog = await open(space({ delegate_access: true }));
    toTab(/^People/);
    fireEvent.click(within(dialog).getByRole("radio", { name: /Only me/ }));
    toTab(/^Access/);
    expect(theSwitch()).toHaveAttribute("aria-checked", "false");
    fireEvent.click(primary(dialog));
    await waitFor(() =>
      expect(updateSpaceSharing).toHaveBeenCalledWith("sprint-board", { visibility: "private", delegate_access: false })
    );
  });

  describe("suspended after a tool change", () => {
    const paused = () => space({ delegate_access: true, delegation_suspended: true, tools_hash: "hash-2" });

    it("says so, lists the tools, and Confirm tools goes through the second step", async () => {
      const dialog = await open(paused());
      const box = within(dialog).getByRole("note");
      expect(box).toHaveTextContent("The tool list changed. Review and confirm to resume.");
      expect(box).toHaveTextContent("Delegation is paused. Viewers can call these with your access, with any input.");
      expect(within(box).getByText("sheets_append_row")).toBeInTheDocument();
      fireEvent.click(within(box).getByRole("button", { name: "Confirm tools" }));
      fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
      await waitFor(() =>
        expect(updateSpaceSharing).toHaveBeenCalledWith("sprint-board", { delegate_access: true, tools_hash: "hash-2" })
      );
    });

    it("a plain Save leaves it paused", async () => {
      const dialog = await open(paused());
      fireEvent.click(primary(dialog));
      await waitFor(() => expect(updateSpaceSharing).toHaveBeenCalledWith("sprint-board", {}));
    });
  });

  it("TOOLS_CHANGED: fetches the new list, shows it, and confirms the new hash next time", async () => {
    vi.mocked(updateSpaceSharing).mockRejectedValueOnce(
      new SpaceApiError(409, { code: "TOOLS_CHANGED", message: "The tool list changed. Review it again." })
    );
    const newTool = { name: "github_delete_repo", integration: "github", integrationName: "GitHub", effect: "destructive", connected: true, delegable: true };
    const dialog = await open();
    vi.mocked(fetchSpace).mockResolvedValue(space({ tools: [...TOOLS, newTool], tools_hash: "hash-3" }));
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
    expect(await screen.findByText(/The tool list changed while you were reviewing it/)).toBeInTheDocument();
    expect(fetchSpace).toHaveBeenCalledTimes(2);
    const note = within(screen.getByRole("dialog")).getByRole("note");
    expect(within(note).getByText("github_delete_repo")).toBeInTheDocument();

    fireEvent.click(primary());
    fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
    await waitFor(() =>
      expect(updateSpaceSharing).toHaveBeenLastCalledWith("sprint-board", { delegate_access: true, tools_hash: "hash-3" })
    );
  });

  it.each([
    ["CONFLICT", 409, "This Space changed while you were editing. Try again."],
    ["DELEGATION_NOT_ALLOWED", 403, "An admin has not allowed you to delegate access. Ask an admin to allow it."],
  ])("%s shows a clear message and keeps the dialog open", async (code, status, text) => {
    vi.mocked(updateSpaceSharing).mockRejectedValueOnce(new SpaceApiError(status, { code, message: "server text" }));
    const dialog = await open();
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("permission revoked while on: no tabs, a muted line, and Turn off sends delegate_access:false", async () => {
    const dialog = await open(space({ delegate_access: true, can_delegate: true, delegation_blocked: "no_permission" }));
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(dialog).toHaveTextContent("Delegated access is off because an admin removed your permission.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn off" }));
    expect(within(dialog).queryByRole("button", { name: "Turn off" })).not.toBeInTheDocument();
    fireEvent.click(primary(dialog));
    await waitFor(() => expect(updateSpaceSharing).toHaveBeenCalledWith("sprint-board", { delegate_access: false }));
  });

  it("blocked but never on: no tabs and no line, and a plain Save sends nothing about delegation", async () => {
    const dialog = await open(space({ delegation_blocked: "no_permission" }));
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(dialog).not.toHaveTextContent("admin removed your permission");
    expect(within(dialog).queryByRole("button", { name: "Turn off" })).not.toBeInTheDocument();
    fireEvent.click(primary(dialog));
    await waitFor(() => expect(updateSpaceSharing).toHaveBeenCalledWith("sprint-board", {}));
  });

  it("reads the Space again on open, so a stale page copy is never what is confirmed", async () => {
    // The page still thinks delegation runs; the server says it is paused on a new list.
    const dialog = await open(
      space({ delegate_access: true, delegation_suspended: true, tools_hash: "hash-new" }),
      space({ delegate_access: true, tools_hash: "hash-old" })
    );
    expect(fetchSpace).toHaveBeenCalledWith("sprint-board");
    fireEvent.click(within(within(dialog).getByRole("note")).getByRole("button", { name: "Confirm tools" }));
    fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
    await waitFor(() =>
      expect(updateSpaceSharing).toHaveBeenCalledWith("sprint-board", { delegate_access: true, tools_hash: "hash-new" })
    );
  });

  it("says so when the Space cannot be read again", async () => {
    vi.mocked(fetchSpace).mockRejectedValue(new SpaceApiError(0, { code: "UPSTREAM_ERROR", message: "x" }));
    render(<SharingModal open space={space()} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText("Could not load the sharing settings. Close and try again.")).toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  describe("changing the audience while on", () => {
    it("widening to everyone signed in shows the warning again and asks a second time", async () => {
      const dialog = await open(space({ visibility: "users", users: ["qa@example.com"], delegate_access: true }));
      expect(within(dialog).queryByRole("note")).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByLabelText(/Everyone signed in/));
      const note = within(dialog).getByRole("note");
      expect(note).toHaveTextContent("Viewers can call these with your access, with any input.");
      expect(note).toHaveTextContent("Everyone signed in will be able to use your access.");
      for (const t of TOOLS) expect(within(note).getByText(t.name)).toBeInTheDocument();
      fireEvent.click(primary(dialog));
      expect(screen.getByRole("heading", { name: "Delegate your access?" })).toBeInTheDocument();
      expect(updateSpaceSharing).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
      await waitFor(() =>
        expect(updateSpaceSharing).toHaveBeenCalledWith("sprint-board", {
          visibility: "org",
          delegate_access: true,
          tools_hash: "hash-1",
        })
      );
    });

    it("narrowing from everyone signed in to specific people saves without a second step", async () => {
      vi.mocked(updateSpaceSharing).mockResolvedValue(saved({ visibility: "users", users: ["qa@example.com"] }));
      const dialog = await open(space({ visibility: "org", users: ["qa@example.com"], delegate_access: true }));
      fireEvent.click(within(dialog).getByLabelText(/Specific people/));
      expect(within(dialog).queryByRole("note")).not.toBeInTheDocument();
      fireEvent.click(primary(dialog));
      await waitFor(() => expect(updateSpaceSharing).toHaveBeenCalledWith("sprint-board", { visibility: "users" }));
      expect(screen.queryByRole("heading", { name: "Delegate your access?" })).not.toBeInTheDocument();
    });
  });

  it("without a tools_hash in the detail, sends nothing and asks for a reload", async () => {
    const dialog = await open(space({ tools_hash: undefined }));
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
    expect(await screen.findByText("Reload this Space and try again.")).toBeInTheDocument();
    expect(updateSpaceSharing).not.toHaveBeenCalled();
  });

  it("a reopen reads the Space again and never shows the old copy", async () => {
    vi.mocked(fetchSpace).mockResolvedValue(space({ visibility: "org" }));
    const props = { space: space(), onClose: vi.fn(), onSaved: vi.fn() };
    const { rerender } = render(<SharingModal open {...props} />);
    await screen.findByText("Who can open this Space");
    expect(screen.getByLabelText(/Everyone signed in/)).toBeChecked();
    rerender(<SharingModal open={false} {...props} />);
    let resolve: (d: SpaceDetail) => void = () => undefined;
    vi.mocked(fetchSpace).mockReturnValue(new Promise<SpaceDetail>((r) => (resolve = r)));
    rerender(<SharingModal open {...props} />);
    // Still reading: the form (with the old answer) is not on screen.
    expect(screen.getByText("Loading sharing settings...")).toBeInTheDocument();
    expect(screen.queryByText("Who can open this Space")).not.toBeInTheDocument();
    resolve(space({ visibility: "private" }));
    await screen.findByText("Who can open this Space");
    expect(screen.getByRole("radio", { name: /Only me/, hidden: true })).toBeChecked();
    expect(fetchSpace).toHaveBeenCalledTimes(2);
  });

  it("permission revoked while on: widening is blocked with a hint, narrowing and turning off still work", async () => {
    const dialog = await open(
      space({ visibility: "users", users: ["qa@example.com"], delegate_access: true, can_delegate: false })
    );
    fireEvent.click(within(dialog).getByLabelText(/Everyone signed in/));
    expect(
      within(dialog).getByText(
        "Turn off Delegate my access to change who can open this Space, or ask an admin to allow it again."
      )
    ).toBeInTheDocument();
    expect(primary(dialog)).toBeDisabled();
    expect(within(dialog).queryByRole("note")).not.toBeInTheDocument();
    expect(updateSpaceSharing).not.toHaveBeenCalled();

    // Turning it off lifts the block: the audience change saves with the mode off.
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn off" }));
    expect(within(dialog).queryByText(/Turn off Delegate my access/)).not.toBeInTheDocument();
    fireEvent.click(primary(dialog));
    await waitFor(() =>
      expect(updateSpaceSharing).toHaveBeenCalledWith("sprint-board", { visibility: "org", delegate_access: false })
    );
  });

  describe("tabs", () => {
    it("renders Access first and selected, People second, and switches with the arrow keys", async () => {
      await open(space({ visibility: "users", users: ["qa@example.com"] }));
      const access = screen.getByRole("tab", { name: /^Access/ });
      const people = screen.getByRole("tab", { name: /^People/ });
      expect(screen.getAllByRole("tab")).toEqual([access, people]);
      expect(access).toHaveAttribute("aria-selected", "true");
      expect(people).toHaveAttribute("aria-selected", "false");
      expect(screen.getByRole("tabpanel")).toHaveAccessibleName(/Access/);
      access.focus();
      fireEvent.keyDown(access, { key: "ArrowRight" });
      expect(people).toHaveAttribute("aria-selected", "true");
      await waitFor(() => expect(people).toHaveFocus());
      expect(screen.getByRole("tabpanel")).toHaveAccessibleName(/People/);
      expect(screen.getByRole("radio", { name: /Specific people/ })).toBeInTheDocument();
      fireEvent.keyDown(people, { key: "ArrowLeft" });
      expect(access).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("switch", { name: "Delegate my access" })).toBeInTheDocument();
    });

    it("badges: Access is empty when off, On when on, Paused, and Not saved after a local change", async () => {
      await open();
      const access = () => screen.getByRole("tab", { name: /^Access/ });
      expect(access()).toHaveTextContent(/^Access$/);
      fireEvent.click(theSwitch());
      expect(access()).toHaveTextContent("Not saved");
      document.body.innerHTML = "";
      await open(space({ delegate_access: true }));
      expect(access()).toHaveTextContent("On");
      document.body.innerHTML = "";
      await open(space({ delegate_access: true, delegation_suspended: true }));
      expect(access()).toHaveTextContent("Paused");
    });

    it("badges: People shows the count, Only me or Everyone", async () => {
      const people = () => screen.getByRole("tab", { name: /^People/ });
      await open(space({ visibility: "users", users: ["a@example.com", "b@example.com"] }));
      expect(people()).toHaveTextContent("2");
      document.body.innerHTML = "";
      await open(space({ visibility: "private" }));
      expect(people()).toHaveTextContent("Only me");
      document.body.innerHTML = "";
      await open(space({ visibility: "org" }));
      expect(people()).toHaveTextContent("Everyone");
    });

    it("off view says viewers use their own access and what turning on would lend", async () => {
      const dialog = await open();
      expect(dialog).toHaveTextContent("Viewers use their own access");
      expect(dialog).toHaveTextContent("Turning this on would lend 5 tools across 4 apps.");
    });

    it("on and saved: a status line and the lent tools grouped by app, no warning", async () => {
      const dialog = await open(space({ delegate_access: true }));
      expect(dialog).toHaveTextContent("Everyone signed in can use your access");
      expect(within(dialog).getByText("github_merge_pr")).toBeInTheDocument();
      expect(within(dialog).getByText("GitHub")).toBeInTheDocument();
    });

    it("has no tab strip when delegation is blocked, and shows the People content", async () => {
      await open(space({ delegation_blocked: "no_permission" }));
      expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
      expect(screen.queryByRole("tab")).not.toBeInTheDocument();
      expect(screen.getByRole("radio", { name: /Everyone signed in/ })).toBeInTheDocument();
    });

    it("primary button: Save normally, Review and delegate when Save leads to the confirm step", async () => {
      const dialog = await open();
      expect(within(dialog).getByRole("button", { name: "Save" })).toBeInTheDocument();
      fireEvent.click(theSwitch());
      expect(within(dialog).getByRole("button", { name: "Review and delegate" })).toBeInTheDocument();
      expect(within(dialog).queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
      fireEvent.click(theSwitch());
      expect(within(dialog).getByRole("button", { name: "Save" })).toBeInTheDocument();
    });

    it("primary button says Review and delegate when widening, and Save while paused", async () => {
      let dialog = await open(space({ visibility: "users", users: ["qa@example.com"], delegate_access: true }));
      expect(within(dialog).getByRole("button", { name: "Save" })).toBeInTheDocument();
      fireEvent.click(within(dialog).getByLabelText(/Everyone signed in/));
      expect(within(dialog).getByRole("button", { name: "Review and delegate" })).toBeInTheDocument();
      document.body.innerHTML = "";
      dialog = await open(space({ delegate_access: true, delegation_suspended: true }));
      expect(within(dialog).getByRole("button", { name: "Save" })).toBeInTheDocument();
    });

    it("Only me: the switch is disabled and a link jumps to the People tab", async () => {
      await open(space({ visibility: "private" }));
      expect(theSwitch()).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Choose who can open it" }));
      expect(screen.getByRole("tab", { name: /^People/ })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("radio", { name: /Only me/ })).toBeChecked();
    });

    it("the confirm step is unchanged: its own dialog with Back and Delegate access", async () => {
      const dialog = await open();
      fireEvent.click(theSwitch());
      fireEvent.click(primary(dialog));
      const confirm = screen.getByRole("dialog");
      expect(within(confirm).getByRole("heading", { name: "Delegate your access?" })).toBeInTheDocument();
      expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
      expect(within(confirm).getByRole("button", { name: "Back" })).toBeInTheDocument();
      expect(within(confirm).getByRole("button", { name: "Delegate access" })).toBeInTheDocument();
    });
  });
});

describe("SharingModal: open requests", () => {
  const WARNING = "This Space runs with your connected apps. Approving lets this person use them.";
  const request = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    kind: "space.access" as const,
    subject: "sprint-board",
    subject_label: "Sprint Board",
    requester_email: `${id}@example.com`,
    message: `please ${id}`,
    status: "pending" as const,
    created_at: Math.floor(Date.now() / 1000) - 30,
    delegated: false,
    ...over,
  });

  it("lists this Space's open requests with Approve and Reject", async () => {
    vi.mocked(fetchApprovals).mockResolvedValue([request("r1"), request("r2", { subject: "elsewhere" })]);
    await open();
    expect(await screen.findByText("r1@example.com")).toBeInTheDocument();
    expect(screen.getByText("please r1")).toBeInTheDocument();
    expect(screen.queryByText("r2@example.com")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reject r1@example.com" })).toBeInTheDocument();
  });

  it("warns on a delegated Space and reports an approval", async () => {
    vi.mocked(fetchApprovals).mockResolvedValue([request("r1", { delegated: true })]);
    const decided = vi.fn();
    vi.mocked(fetchSpace).mockResolvedValue(space());
    render(<SharingModal open space={space()} onClose={vi.fn()} onSaved={vi.fn()} onRequestsDecided={decided} />);
    expect(await screen.findByText(WARNING)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Approve r1@example.com" }));
    await waitFor(() => expect(approveApproval).toHaveBeenCalledWith("r1"));
    await waitFor(() => expect(decided).toHaveBeenCalled());
  });

  it("shows no requests section when nobody is waiting", async () => {
    vi.mocked(fetchApprovals).mockResolvedValue([]);
    await open();
    await waitFor(() => expect(fetchApprovals).toHaveBeenCalled());
    expect(screen.queryByText(/Requests to open this Space/)).not.toBeInTheDocument();
  });
});

describe("SharingModal: Spaces with actions", () => {
  const ACTIONS: NonNullable<SpaceDetail["actions"]> = [
    {
      name: "my_orders",
      description: "Orders that belong to you",
      tool: "jira_search",
      integration: "jira",
      integrationName: "Jira",
      effect: "read",
      scope: "result",
      approval: null,
      flags: ["no_when"],
      definition: {
        steps: [{ tool: "jira_search", args: {} }],
        scope: "result",
        result: { select: ["key"], where: { left: { $field: "owner" }, op: "eq", right: { $viewer: "email" } } },
      },
    },
    {
      name: "add_order",
      tool: "sheets_append_row",
      integration: "sheets",
      integrationName: "Google Sheets",
      effect: "write",
      approval: "auto",
      flags: ["write_without_fail_if"],
      definition: { steps: [{ tool: "sheets_append_row", args: {} }] },
    },
  ];
  const withActions = (over: Partial<SpaceDetail> = {}) => space({ has_actions: true, actions: ACTIONS, ...over });
  const NEEDS = "Delegated access needs actions. Ask your agent to redeploy this Space with actions.";

  it("disables the switch with one line when the Space has no actions", async () => {
    const dialog = await open(space({ has_actions: false }));
    expect(theSwitch()).toBeDisabled();
    expect(dialog).toHaveTextContent(NEEDS);
    expect(within(dialog).getAllByText(NEEDS)).toHaveLength(1);
  });

  it("keeps the legacy behaviour when the server does not say", async () => {
    await open(space());
    expect(theSwitch()).toBeEnabled();
  });

  it("on turning it on, shows a summary here and the full review at the second step", async () => {
    const dialog = await open(withActions());
    fireEvent.click(theSwitch());
    const warning = within(dialog).getByRole("note");
    expect(warning).toHaveTextContent("Viewers can call these actions with your access, within the limits shown.");
    expect(within(warning).getByText("my_orders")).toBeInTheDocument();
    expect(warning).not.toHaveTextContent("with any input");
    fireEvent.click(primary(dialog));
    const confirm = screen.getByRole("dialog");
    expect(within(confirm).getByRole("article", { name: "Action my_orders" })).toHaveTextContent("Any viewer");
    expect(within(confirm).getByRole("article", { name: "Action my_orders" })).toHaveTextContent(
      "Each viewer gets only rows where owner matches their email"
    );
    expect(within(confirm).getByRole("article", { name: "Action add_order" })).toHaveTextContent("No error check declared");
    expect(confirm).toHaveTextContent("People who can edit the underlying data can change which rows belong to whom.");
    expect(confirm).not.toHaveTextContent("Viewers can call these with your access, with any input.");
  });

  it("a legacy Space keeps the old copy at the second step", async () => {
    const dialog = await open();
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    expect(screen.getByRole("dialog")).toHaveTextContent("Viewers can call these with your access, with any input.");
  });

  it("ACTIONS_REQUIRED: says so and keeps delegation off", async () => {
    vi.mocked(updateSpaceSharing).mockRejectedValue(new SpaceApiError(409, { code: "ACTIONS_REQUIRED", message: "no actions" }));
    const dialog = await open(space());
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
    await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent(NEEDS));
    expect(theSwitch()).toHaveAttribute("aria-checked", "false");
    expect(theSwitch()).toBeDisabled();
  });

  it("CANARY_FAILED: marks the failing action, stays on the review and keeps delegation off", async () => {
    vi.mocked(updateSpaceSharing).mockRejectedValue(
      new SpaceApiError(409, { code: "CANARY_FAILED", message: "leak", actions: [{ action: "my_orders", rows: 4 }] })
    );
    const dialog = await open(withActions());
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
    const confirm = await screen.findByText(/Returned 4 rows for a viewer who does not exist/);
    expect(confirm).toHaveTextContent("Its query does not restrict rows to the viewer.");
    expect(screen.getByRole("article", { name: "Action add_order" })).not.toHaveTextContent("Returned");
    const summary = screen.getByTestId("canary-summary");
    expect(summary).toHaveTextContent("Delegation was not turned on");
    const firstCard = screen.getAllByRole("article")[0];
    expect(summary.compareDocumentPosition(firstCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Delegate access" })).toBeInTheDocument();
  });

  it("CANARY_UNCHECKED: marks each action in words, offers Enable anyway, and resends with canary_ack", async () => {
    vi.mocked(updateSpaceSharing)
      .mockRejectedValueOnce(
        new SpaceApiError(409, {
          code: "CANARY_UNCHECKED",
          message: "x",
          actions: [{ action: "my_orders", reason: "TIMEOUT" }, { action: "add_order", reason: "TOO_MANY_VARIANTS" }],
        })
      )
      .mockResolvedValue(saved({ canary: { checked: [], unchecked: [{ action: "my_orders", reason: "TIMEOUT" }] } }));
    const dialog = await open(withActions());
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
    const orders = await screen.findByRole("article", { name: "Action my_orders" });
    expect(orders).toHaveTextContent("Could not be checked (it timed out)");
    expect(screen.getByRole("article", { name: "Action add_order" })).toHaveTextContent("Could not be checked (too many parameter combinations)");
    expect(screen.queryByRole("button", { name: "Delegate access" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Enable anyway" }));
    await waitFor(() => expect(updateSpaceSharing).toHaveBeenCalledTimes(2));
    expect(vi.mocked(updateSpaceSharing).mock.calls[1][1]).toMatchObject({ delegate_access: true, canary_ack: ["my_orders", "add_order"] });
    expect(vi.mocked(updateSpaceSharing).mock.calls[0][1]).not.toHaveProperty("canary_ack");
  });

  it("CANARY_FAILED has no override: the button stays Delegate access and no ack is sent", async () => {
    vi.mocked(updateSpaceSharing).mockRejectedValue(
      new SpaceApiError(409, { code: "CANARY_FAILED", message: "leak", actions: [{ action: "my_orders", rows: 1 }] })
    );
    const dialog = await open(withActions());
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
    await screen.findByText(/Returned 1 row for a viewer/);
    expect(screen.queryByRole("button", { name: "Enable anyway" })).toBeNull();
  });

  it("success with a canary report shows what was checked and what could not be, then Done closes", async () => {
    vi.mocked(updateSpaceSharing).mockResolvedValue(
      saved({ canary: { checked: ["my_orders"], unchecked: [{ action: "my_issues", reason: "the tool returned an error" }] } })
    );
    const dialog = await open(withActions());
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
    const done = await screen.findByRole("dialog", { name: /Delegated access is on/ });
    expect(onSaved).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(done).toHaveTextContent("Checked: my_orders");
    expect(done).toHaveTextContent("Could not check: my_issues (the tool returned an error)");
    fireEvent.click(within(done).getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("success without a canary report closes at once", async () => {
    const dialog = await open(withActions());
    fireEvent.click(theSwitch());
    fireEvent.click(primary(dialog));
    fireEvent.click(screen.getByRole("button", { name: "Delegate access" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("delegation paused for actions_required says so and cannot be confirmed", async () => {
    const dialog = await open(
      space({
        has_actions: false,
        delegate_access: true,
        delegation_suspended: true,
        delegation_off: { reason: "actions_required", message: "Needs actions" },
      })
    );
    expect(dialog).toHaveTextContent(NEEDS);
    expect(within(dialog).getByRole("button", { name: "Confirm tools" })).toBeDisabled();
    expect(theSwitch()).toBeEnabled();
  });

  it("paused with actions: asks to confirm the actions", async () => {
    const dialog = await open(
      withActions({ delegate_access: true, delegation_suspended: true, delegation_off: { reason: "tools_changed", message: "Changed" } })
    );
    expect(dialog).toHaveTextContent("The actions changed. Review and confirm to resume.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm actions" }));
    expect(within(screen.getByRole("dialog")).getByRole("article", { name: "Action my_orders" })).toBeInTheDocument();
  });
});
