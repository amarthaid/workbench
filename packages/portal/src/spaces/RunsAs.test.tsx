import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { RunsAsLines, runsAsText } from "./RunsAs";
import { SpaceDetailModal } from "./SpaceDetailModal";
import { SharingModal } from "./SharingModal";
import { SpaceApiError, fetchSpace, updateSpaceSharing, type SpaceDetail, type SpaceSummary } from "../spaces-api";
import { ConfirmActionModal } from "./ConfirmActionModal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("../spaces-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../spaces-api")>()),
  fetchSpace: vi.fn(),
  updateSpaceSharing: vi.fn(),
}));
vi.mock("../approvals-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../approvals-api")>()),
  fetchApprovals: vi.fn(async () => []),
}));

const OWN = { integration: "github", integrationName: "GitHub", label: "Work" };
const OWNERS = { integration: "github", integrationName: "GitHub", label: null };

describe("RunsAsLines", () => {
  it("renders one muted line per integration", () => {
    render(<RunsAsLines entries={[OWN]} />);
    expect(screen.getByText("GitHub: Runs as Work")).toBeInTheDocument();
  });

  it("a delegated Space whose owner never named the account says so in plain words", () => {
    render(<RunsAsLines entries={[OWNERS]} />);
    expect(screen.getByText("GitHub: Runs as the owner's GitHub account")).toBeInTheDocument();
    expect(runsAsText(OWNERS)).toBe("the owner's GitHub account");
  });

  it("renders nothing for a single-account person", () => {
    const { container } = render(<RunsAsLines entries={undefined} />);
    expect(container).toBeEmptyDOMElement();
    const again = render(<RunsAsLines entries={[]} />);
    expect(again.container).toBeEmptyDOMElement();
  });
});

const summary: SpaceSummary = {
  name: "pr", title: "PRs", description: null, ownerEmail: "owner@example.com", visibility: "org",
  updatedAt: 1, mine: false, favorited: false, favorite_count: 0, last_opened_at: null,
};

function renderModal(detail: Partial<SpaceDetail>) {
  vi.mocked(fetchSpace).mockResolvedValue({ tools: [], users: [], ...detail } as SpaceDetail);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <SpaceDetailModal space={summary} onClose={() => {}} onToggleFavorite={() => {}} onDetailsSaved={() => {}} onEditSharing={() => {}} onDeleted={() => {}} />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("Space detail", () => {
  it("shows the Runs as line", async () => {
    renderModal({ runsAs: [OWNERS] });
    expect(await screen.findByText("GitHub: Runs as the owner's GitHub account")).toBeInTheDocument();
  });

  it("shows none for a single-account person", async () => {
    renderModal({});
    await waitFor(() => expect(screen.queryByText("Loading tools...")).toBeNull());
    expect(screen.queryByText(/Runs as/)).toBeNull();
  });
});

describe("the Ask first prompt", () => {
  it("names the account the call runs as", () => {
    render(
      <ConfirmActionModal
        request={{ tool: "github_merge_pr", integration: "github", integrationName: "GitHub", args: {}, account: "Work" }}
        onAllow={() => {}}
        onDeny={() => {}}
      />
    );
    expect(screen.getByText("Runs as Work")).toBeInTheDocument();
  });
});

const TOOLS: SpaceDetail["tools"] = [
  { name: "github_list_prs", integration: "github", integrationName: "GitHub", effect: "read", connected: true, delegable: true },
];
function sharingSpace(over: Partial<SpaceDetail> = {}): SpaceDetail {
  return {
    name: "pr", title: "PRs", description: null, ownerEmail: "dev@example.com", mine: true, visibility: "org", users: [],
    updatedAt: 1, tools: TOOLS, consented: true, appUrl: "/s/pr/", delegate_access: false, delegation_suspended: false,
    delegation_off: null, tools_hash: "h1", can_delegate: true, ...over,
  };
}

describe("Sharing dialog", () => {
  it("enable refused for an ambiguous owner points at the app page", async () => {
    vi.mocked(fetchSpace).mockResolvedValue(sharingSpace());
    vi.mocked(updateSpaceSharing).mockRejectedValue(
      new SpaceApiError(409, { code: "ACCOUNT_REQUIRED", message: "x", integration: "github" })
    );
    render(<SharingModal open space={sharingSpace()} onClose={() => {}} onSaved={() => {}} />);
    await screen.findByText("Who can open this Space");
    fireEvent.click(screen.getByRole("tab", { name: /access/i }));
    fireEvent.click(screen.getByRole("switch", { name: "Delegate my access" }));
    fireEvent.click(screen.getByRole("button", { name: /Review and delegate/ }));
    const dialogs = await screen.findAllByRole("dialog");
    const confirm = dialogs[dialogs.length - 1];
    fireEvent.click(within(confirm).getByRole("button", { name: "Delegate access" }));
    expect(await screen.findByText(/Choose a default GitHub account first/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open app settings" })).toHaveAttribute("href", "/apps/github");
  });

  it("shows what a delegated Space runs as to the owner", async () => {
    const s = sharingSpace({ delegate_access: true, delegatedAs: [{ integration: "github", integrationName: "GitHub", label: "Work" }] });
    vi.mocked(fetchSpace).mockResolvedValue(s);
    render(<SharingModal open space={s} onClose={() => {}} onSaved={() => {}} />);
    await screen.findByText("Who can open this Space");
    fireEvent.click(screen.getByRole("tab", { name: /access/i }));
    expect(await screen.findByText("GitHub: Runs as Work")).toBeInTheDocument();
  });
});
