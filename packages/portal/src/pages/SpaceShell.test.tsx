import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { BrowserRouter, MemoryRouter, Routes, Route } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import SpaceShell from "./SpaceShell";
import type { SpaceDetail } from "../spaces-api";

vi.mock("../context/AuthContext", () => ({
  useAuth: () => ({ user: { id: "u1", email: "dev@example.com" }, token: "t", isLoading: false, login: vi.fn(), logout: vi.fn() }),
}));

vi.mock("../spaces-api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../spaces-api")>();
  return {
    ...real,
    fetchSpace: vi.fn(),
    grantSpaceConsent: vi.fn(async () => undefined),
    revokeSpaceConsent: vi.fn(async () => undefined),
    callSpaceTool: vi.fn(async () => ({ prs: ["#1"] })),
    callSpaceAction: vi.fn(async () => ({ rows: [{ id: 1 }] })),
    fetchSpaceEmbedOrigins: vi.fn(async () => ({ origins: ["https://www.youtube-nocookie.com"], link_origins: ["https://docs.example.com"] })),
    fetchSpaceKvKeys: vi.fn(async () => []),
    fetchSpaceKv: vi.fn(async () => undefined),
    putSpaceKv: vi.fn(async () => undefined),
    deleteSpaceKv: vi.fn(async () => undefined),
    updateSpaceSharing: vi.fn(),
    recordSpaceOpen: vi.fn(async () => undefined),
    setToolApprovals: vi.fn(),
  };
});

vi.mock("../approvals-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../approvals-api")>()),
  requestSpaceAccess: vi.fn(async () => undefined),
}));
import { requestSpaceAccess } from "../approvals-api";
import { ASKED_COPY } from "../spaces/AskAccess";

import {
  SpaceApiError,
  callSpaceAction,
  callSpaceTool,
  fetchSpace,
  fetchSpaceEmbedOrigins,
  grantSpaceConsent,
  recordSpaceOpen,
  revokeSpaceConsent,
  setToolApprovals,
  updateSpaceSharing,
} from "../spaces-api";

function space(overrides: Partial<SpaceDetail> = {}): SpaceDetail {
  return {
    name: "pr-timeline",
    title: "PR timeline",
    description: "Open PRs in one place",
    ownerEmail: "owner@example.com",
    mine: false,
    visibility: "org",
    updatedAt: 1_700_000_000_000,
    consented: true,
    consent_hash: "h1",
    appUrl: "/s/pr-timeline/app/sig-abc/",
    tools: [
      { name: "github_list_prs", integration: "github", integrationName: "GitHub", effect: "read", connected: true, description: "List PRs" },
      { name: "github_comment", integration: "github", integrationName: "GitHub", effect: "write", connected: true, approval: "auto", approvalEditable: true },
      { name: "github_merge_pr", integration: "github", integrationName: "GitHub", effect: "destructive", connected: true, approval: "ask", approvalEditable: true },
      { name: "bitbucket_list_prs", integration: "bitbucket", integrationName: "Bitbucket", effect: "read", connected: false },
      { name: "bitbucket_old_tool", integration: "bitbucket", integrationName: "Bitbucket", effect: "destructive", missing: true, approval: "ask", approvalEditable: false },
    ],
    ...overrides,
  };
}

/** Not yet consented, with every integration the Space uses connected. */
function connectedSpace(): SpaceDetail {
  const base = space({ consented: false });
  return { ...base, tools: base.tools.map((t) => (t.missing ? t : { ...t, connected: true })) };
}

const ports: MessagePort[] = [];
afterEach(() => {
  for (const p of ports.splice(0)) p.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchSpace).mockResolvedValue(space());
});

function renderShell(qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/s/pr-timeline"]}>
        <Routes>
          <Route path="/s/:name" element={<SpaceShell />} />
          <Route path="/spaces" element={<h1>Gallery</h1>} />
          <Route path="/apps/:name" element={<h1>App page</h1>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

/** The real router, on the real (jsdom) address, as the portal runs it. */
function renderInBrowser(address: string) {
  window.history.replaceState(null, "", address);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <BrowserRouter>
        <Routes>
          <Route path="/s/:name" element={<SpaceShell />} />
          <Route path="/spaces" element={<h1>Gallery</h1>} />
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  );
}

async function frame(): Promise<HTMLIFrameElement> {
  return (await screen.findByTitle("PR timeline")) as HTMLIFrameElement;
}

// Fire the frame's first load and return the Space's end of the channel.
async function handshake() {
  const iframe = await frame();
  const post = vi.spyOn(iframe.contentWindow!, "postMessage");
  fireEvent.load(iframe);
  expect(post).toHaveBeenCalledTimes(1);
  const [msg, origin, transfer] = post.mock.calls[0] as unknown as [Record<string, unknown>, string, MessagePort[]];
  expect(msg).toMatchObject({ __wb: 1, type: "port" });
  expect(origin).toBe("*");
  const port = transfer[0];
  ports.push(port);
  const replies = new Map<string, (r: Record<string, unknown>) => void>();
  const events: Array<Record<string, unknown>> = [];
  port.onmessage = (e: MessageEvent) => {
    if (e.data?.type === "event") events.push(e.data);
    else replies.get(e.data.id)?.(e.data);
  };
  let n = 0;
  const send = (type: string, payload?: unknown, extra: Record<string, unknown> = {}) => {
    const id = `q${++n}`;
    const reply = new Promise<Record<string, unknown>>((resolve) => replies.set(id, resolve));
    port.postMessage({ __wb: 1, id, type, payload, ...extra });
    return reply;
  };
  return { iframe, post, send, msg, events };
}

describe("SpaceShell video.open", () => {
  const link = { url: "https://youtu.be/dQw4w9WgXcQ" };

  it("shows the portal player as a facade, and only creates its frame on Play", async () => {
    vi.mocked(fetchSpace).mockResolvedValue(connectedSpace());
    renderShell();
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    const { send } = await handshake();
    expect(await send("video.open", link)).toMatchObject({ ok: true, result: { opened: true } });
    const dialog = await screen.findByRole("dialog", { name: "Video" });
    expect(dialog.querySelector("iframe")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Play" }));
    expect(dialog.querySelector("iframe")?.getAttribute("src")).toBe("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
    expect(fetchSpaceEmbedOrigins).toHaveBeenCalledTimes(1);
  });

  it("refuses a host that is not allowed and shows no player", async () => {
    vi.mocked(fetchSpace).mockResolvedValue(connectedSpace());
    renderShell();
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    const { send } = await handshake();
    expect(await send("video.open", { url: "https://vimeo.com/76979871" })).toMatchObject({
      ok: false,
      error: { code: "EMBED_NOT_ALLOWED" },
    });
    expect(screen.queryByRole("dialog", { name: "Video" })).not.toBeInTheDocument();
  });
});

describe("SpaceShell", () => {
  it("shows a loading state first", () => {
    vi.mocked(fetchSpace).mockReturnValue(new Promise(() => {}));
    renderShell();
    expect(screen.getByText("Loading Space...")).toBeInTheDocument();
  });

  it("shows only the Space name on a 404, with no not-found wording", async () => {
    vi.mocked(fetchSpace).mockRejectedValue(new SpaceApiError(404, { code: "NOT_FOUND", message: "x" }));
    renderShell();
    expect(await screen.findByRole("heading", { name: "pr-timeline" })).toBeInTheDocument();
    expect(screen.queryByText(/not found|does not exist|not shared/i)).not.toBeInTheDocument();
    expect(screen.queryByTitle("PR timeline")).not.toBeInTheDocument();
  });

  describe("not found: ask the owner", () => {
    beforeEach(() => {
      localStorage.clear();
      vi.mocked(fetchSpace).mockRejectedValue(new SpaceApiError(404, { code: "NOT_FOUND", message: "x" }));
    });

    it("offers a message box and sends the request for this Space name", async () => {
      renderShell();
      fireEvent.change(await screen.findByLabelText("Message for the owner (optional)"), { target: { value: "may I?" } });
      fireEvent.click(screen.getByRole("button", { name: "Ask the owner for access" }));
      await waitFor(() => expect(requestSpaceAccess).toHaveBeenCalledWith("pr-timeline", "may I?"));
      expect(await screen.findByText(ASKED_COPY)).toBeInTheDocument();
    });

    it("shows the waiting copy on a later visit", async () => {
      localStorage.setItem("wb_space_access_asked:pr-timeline", "1");
      renderShell();
      expect(await screen.findByText(ASKED_COPY)).toBeInTheDocument();
    });

    it("is not offered for a failure that is not a 404", async () => {
      vi.mocked(fetchSpace).mockRejectedValue(new SpaceApiError(500, { code: "UPSTREAM_ERROR", message: "boom" }));
      renderShell();
      await screen.findByText("boom");
      expect(screen.queryByRole("button", { name: "Ask the owner for access" })).not.toBeInTheDocument();
    });
  });

  describe("consent screen", () => {
    beforeEach(() => {
      vi.mocked(fetchSpace).mockResolvedValue(space({ consented: false }));
    });

    it("groups tools by integration with their effects and connection state", async () => {
      renderShell();
      expect(await screen.findByRole("heading", { name: "PR timeline" })).toBeInTheDocument();
      expect(screen.getByText("by owner@example.com")).toBeInTheDocument();

      const github = screen.getByRole("heading", { name: "GitHub" }).closest("section")!;
      expect(within(github).getByText("github_list_prs").closest(".ui-box-row")).toHaveTextContent("Reads");
      expect(within(github).getByText("github_comment").closest(".ui-box-row")).toHaveTextContent("Writes");
      expect(within(github).getByText("github_merge_pr").closest(".ui-box-row")).toHaveTextContent("Deletes or changes");
      expect(within(github).queryByText("Not connected")).not.toBeInTheDocument();

      const bitbucket = screen.getByRole("heading", { name: "Bitbucket" }).closest("section")!;
      expect(within(bitbucket).getByText("Not connected")).toBeInTheDocument();
      const missing = within(bitbucket).getByText("bitbucket_old_tool").closest(".ui-box-row")!;
      expect(missing).toHaveTextContent("Missing");
      expect(missing).toHaveTextContent("Asks first");

      expect(screen.queryByTitle("PR timeline")).not.toBeInTheDocument();
    });

    it("blocks Approve and offers Connect while an integration is not connected", async () => {
      renderShell();
      const approve = await screen.findByRole("button", { name: "Approve" });
      expect(approve).toBeDisabled();
      expect(screen.getByRole("status")).toHaveTextContent("Connect Bitbucket to continue");

      const bitbucket = screen.getByRole("heading", { name: "Bitbucket" }).closest("section")!;
      const connect = within(bitbucket).getByRole("link", { name: "Connect" });
      expect(connect).toHaveAttribute("href", "/apps/bitbucket");
      expect(connect).toHaveAttribute("target", "_blank");
      const github = screen.getByRole("heading", { name: "GitHub" }).closest("section")!;
      expect(within(github).getByText("Connected")).toBeInTheDocument();
      expect(within(github).queryByRole("link", { name: "Connect" })).not.toBeInTheDocument();

      fireEvent.click(approve);
      expect(grantSpaceConsent).not.toHaveBeenCalled();
    });

    it("re-checks when the window regains focus", async () => {
      renderShell();
      await screen.findByRole("button", { name: "Approve" });
      expect(fetchSpace).toHaveBeenCalledTimes(1);
      vi.mocked(fetchSpace).mockResolvedValue(connectedSpace());
      fireEvent.focus(window);
      await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
      expect(fetchSpace).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });

    it("ignores a Missing tool when deciding whether everything is connected", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(connectedSpace());
      renderShell();
      expect(await screen.findByRole("button", { name: "Approve" })).toBeEnabled();
      expect(screen.getByText("bitbucket_old_tool")).toBeInTheDocument();
    });

    it("Approve records consent and mounts the sandboxed frame", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(connectedSpace());
      renderShell();
      fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
      const iframe = await frame();
      expect(grantSpaceConsent).toHaveBeenCalledWith("pr-timeline", "h1");
      expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
      // Nothing nested loads inside a Space (video plays in the portal player), so nothing is delegated.
      expect(iframe.getAttribute("allow")).toBe("");
      expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
      expect(iframe.getAttribute("src")).toBe("/s/pr-timeline/app/sig-abc/");
    });

    it("a Space that changed before Approve: says so and shows the new list to approve", async () => {
      vi.mocked(grantSpaceConsent).mockRejectedValueOnce(
        new SpaceApiError(409, { code: "CONSENT_CHANGED", message: "This Space changed. Review it again." })
      );
      vi.mocked(fetchSpace).mockResolvedValue(connectedSpace());
      renderShell();
      fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
      const changed = space({
        consented: false,
        consent_hash: "h2",
        tools: [...connectedSpace().tools, { name: "github_delete_repo", integration: "github", integrationName: "GitHub", effect: "destructive", connected: true }],
      });
      vi.mocked(fetchSpace).mockResolvedValue(changed);
      expect(await screen.findByText("This Space changed. Review it again.")).toBeInTheDocument();
      expect(await screen.findByText("github_delete_repo")).toBeInTheDocument();
      expect(screen.queryByTitle("PR timeline")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await waitFor(() => expect(grantSpaceConsent).toHaveBeenLastCalledWith("pr-timeline", "h2"));
      expect(await frame()).toBeInTheDocument();
    });

    it("a delegated Space shows no connection state at all, and Approve is enabled", async () => {
      // The detail's flags are the owner's; one of them is not connected.
      vi.mocked(fetchSpace).mockResolvedValue(space({ consented: false, delegate_access: true, delegation_off: null }));
      renderShell();
      const approve = await screen.findByRole("button", { name: "Approve" });
      expect(approve).toBeEnabled();
      expect(screen.getByText(/These tools run with owner@example.com's access, not yours/)).toBeInTheDocument();
      const github = screen.getByRole("heading", { name: "GitHub" }).closest("section")!;
      expect(within(github).getByText("github_list_prs").closest(".ui-box-row")).toHaveTextContent("Reads");
      expect(within(github).getByText("github_merge_pr").closest(".ui-box-row")).toHaveTextContent("Asks first");
      expect(screen.queryByText("Connected")).not.toBeInTheDocument();
      expect(screen.queryByText("Not connected")).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Connect" })).not.toBeInTheDocument();
      expect(screen.queryByText(/reconnect/)).not.toBeInTheDocument();
      expect(screen.queryByText(/to continue/)).not.toBeInTheDocument();
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      fireEvent.click(approve);
      await waitFor(() => expect(grantSpaceConsent).toHaveBeenCalledWith("pr-timeline", "h1"));
    });

    it("Cancel goes back to the gallery", async () => {
      renderShell();
      fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
      expect(await screen.findByRole("heading", { name: "Gallery" })).toBeInTheDocument();
      expect(grantSpaceConsent).not.toHaveBeenCalled();
    });
  });

  describe("tool approvals", () => {
    const control = (tool: string) => screen.getByRole("group", { name: `Approval for ${tool}` });
    const choose = (tool: string, label: "Always allow" | "Ask first") =>
      fireEvent.click(within(control(tool)).getByRole("button", { name: label }));
    const withModes = (tools: SpaceDetail["tools"], modes: Record<string, "auto" | "ask">) =>
      tools.map((t) => (modes[t.name] ? { ...t, approval: modes[t.name] } : t));
    const openTools = async () => {
      await frame();
      fireEvent.click(screen.getByRole("button", { name: "Menu" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "View tools" }));
      return screen.findByRole("dialog");
    };

    describe("consent screen", () => {
      it("presets the controls from the detail", async () => {
        vi.mocked(fetchSpace).mockResolvedValue(connectedSpace());
        renderShell();
        await screen.findByRole("button", { name: "Approve" });
        expect(within(control("github_comment")).getByRole("button", { name: "Always allow" })).toHaveAttribute("aria-pressed", "true");
        expect(within(control("github_merge_pr")).getByRole("button", { name: "Ask first" })).toHaveAttribute("aria-pressed", "true");
      });

      it("saves only the changed tools, then posts consent with the detail's hash", async () => {
        vi.mocked(fetchSpace).mockResolvedValue(connectedSpace());
        vi.mocked(setToolApprovals).mockResolvedValue({ tools: withModes(connectedSpace().tools, { github_merge_pr: "auto" }) });
        renderShell();
        await screen.findByRole("button", { name: "Approve" });
        choose("github_merge_pr", "Always allow");
        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        await frame();
        expect(setToolApprovals).toHaveBeenCalledTimes(1);
        expect(setToolApprovals).toHaveBeenCalledWith("pr-timeline", { github_merge_pr: "auto" });
        expect(grantSpaceConsent).toHaveBeenCalledWith("pr-timeline", "h1");
        expect(vi.mocked(setToolApprovals).mock.invocationCallOrder[0]).toBeLessThan(
          vi.mocked(grantSpaceConsent).mock.invocationCallOrder[0]
        );
      });

      it("does not save when nothing changed, or when a change is undone", async () => {
        vi.mocked(fetchSpace).mockResolvedValue(connectedSpace());
        renderShell();
        await screen.findByRole("button", { name: "Approve" });
        choose("github_merge_pr", "Always allow");
        choose("github_merge_pr", "Ask first");
        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        await frame();
        expect(setToolApprovals).not.toHaveBeenCalled();
        expect(grantSpaceConsent).toHaveBeenCalledWith("pr-timeline", "h1");
      });

      it("shows a failed save's message and does not post consent", async () => {
        vi.mocked(fetchSpace).mockResolvedValue(connectedSpace());
        vi.mocked(setToolApprovals).mockRejectedValue(
          new SpaceApiError(400, { code: "INVALID_APPROVAL", message: "github_merge_pr is not available." })
        );
        renderShell();
        await screen.findByRole("button", { name: "Approve" });
        choose("github_merge_pr", "Always allow");
        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        expect(await screen.findByText("github_merge_pr is not available.")).toBeInTheDocument();
        expect(grantSpaceConsent).not.toHaveBeenCalled();
      });

      it("a stale choice is not sent again after CONSENT_CHANGED when the owner turned delegation on", async () => {
        const delegatedNow: SpaceDetail = {
          ...connectedSpace(),
          consent_hash: "h2",
          delegate_access: true,
          delegation_off: null,
          tools: connectedSpace().tools.map((t) => ({ ...t, delegable: true, ...(t.approval ? { approvalEditable: false } : {}) })),
        };
        vi.mocked(fetchSpace).mockResolvedValueOnce(connectedSpace()).mockResolvedValue(delegatedNow);
        vi.mocked(setToolApprovals).mockResolvedValue({ tools: withModes(connectedSpace().tools, { github_merge_pr: "auto" }) });
        vi.mocked(grantSpaceConsent).mockRejectedValueOnce(new SpaceApiError(409, { code: "CONSENT_CHANGED", message: "x" }));
        renderShell();
        await screen.findByRole("button", { name: "Approve" });
        choose("github_merge_pr", "Always allow");
        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        await waitFor(() => expect(grantSpaceConsent).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.queryByRole("group", { name: /Approval for/ })).not.toBeInTheDocument());
        expect(setToolApprovals).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        await waitFor(() => expect(grantSpaceConsent).toHaveBeenCalledTimes(2));
        expect(grantSpaceConsent).toHaveBeenLastCalledWith("pr-timeline", "h2");
        expect(setToolApprovals).toHaveBeenCalledTimes(1);
      });

      it("forgets local choices when the detail's consent_hash changes", async () => {
        const reloaded: SpaceDetail = { ...connectedSpace(), consent_hash: "h2" };
        vi.mocked(fetchSpace).mockResolvedValueOnce(connectedSpace()).mockResolvedValue(reloaded);
        vi.mocked(setToolApprovals).mockResolvedValue({ tools: connectedSpace().tools });
        vi.mocked(grantSpaceConsent).mockRejectedValueOnce(new SpaceApiError(409, { code: "CONSENT_CHANGED", message: "x" }));
        renderShell();
        await screen.findByRole("button", { name: "Approve" });
        choose("github_comment", "Ask first");
        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        await waitFor(() => expect(setToolApprovals).toHaveBeenCalledTimes(1));
        // The reloaded screen shows the server's mode again, not the old choice.
        await waitFor(() =>
          expect(within(control("github_comment")).getByRole("button", { name: "Always allow" })).toHaveAttribute("aria-pressed", "true")
        );
        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        await waitFor(() => expect(grantSpaceConsent).toHaveBeenCalledWith("pr-timeline", "h2"));
        expect(setToolApprovals).toHaveBeenCalledTimes(1);
      });

      it("never sends a tool the server now says is not editable", async () => {
        const locked: SpaceDetail = {
          ...connectedSpace(),
          tools: connectedSpace().tools.map((t) => (t.name === "github_merge_pr" ? { ...t, approvalEditable: false } : t)),
        };
        vi.mocked(fetchSpace).mockResolvedValueOnce(connectedSpace()).mockResolvedValue(locked);
        vi.mocked(grantSpaceConsent).mockRejectedValueOnce(new SpaceApiError(409, { code: "INTEGRATION_NOT_CONNECTED", message: "x" }));
        vi.mocked(setToolApprovals).mockResolvedValue({ tools: connectedSpace().tools });
        renderShell();
        await screen.findByRole("button", { name: "Approve" });
        choose("github_merge_pr", "Always allow");
        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        await waitFor(() => expect(grantSpaceConsent).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.queryByRole("group", { name: "Approval for github_merge_pr" })).not.toBeInTheDocument());
        vi.mocked(setToolApprovals).mockClear();
        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        await waitFor(() => expect(grantSpaceConsent).toHaveBeenCalledTimes(2));
        expect(setToolApprovals).not.toHaveBeenCalled();
      });

      it("a delegated viewer sees badges, no controls, and never saves", async () => {
        const base = space({ consented: false, delegate_access: true, delegation_off: null });
        vi.mocked(fetchSpace).mockResolvedValue({
          ...base,
          tools: base.tools.map((t) => ({ ...t, delegable: true, ...(t.approval ? { approvalEditable: false } : {}) })),
        });
        renderShell();
        fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
        expect(screen.getByText("The owner decides which actions ask first.")).toBeInTheDocument();
        expect(screen.getByText("Runs without asking")).toBeInTheDocument();
        expect(screen.queryByRole("group", { name: /Approval for/ })).not.toBeInTheDocument();
        await waitFor(() => expect(grantSpaceConsent).toHaveBeenCalledWith("pr-timeline", "h1"));
        expect(setToolApprovals).not.toHaveBeenCalled();
      });

      it("explains a re-consent caused by the owner's approval change", async () => {
        vi.mocked(fetchSpace).mockResolvedValue(
          space({ consented: false, delegate_access: true, delegation_off: null, reconsent_reason: "approvals" })
        );
        renderShell();
        expect(await screen.findByText("The owner changed which actions run without asking.")).toBeInTheDocument();
      });

      it("explains a re-consent caused by a change to the Space itself", async () => {
        vi.mocked(fetchSpace).mockResolvedValue(space({ consented: false, reconsent_reason: "page" }));
        renderShell();
        expect(await screen.findByText("This Space was updated since you approved it. Review it again.")).toBeInTheDocument();
        expect(screen.queryByText("The owner changed which actions run without asking.")).not.toBeInTheDocument();
      });

      it("says nothing extra when the tool list changed", async () => {
        vi.mocked(fetchSpace).mockResolvedValue(
          space({ consented: false, delegate_access: true, delegation_off: null, reconsent_reason: "tools" })
        );
        renderShell();
        await screen.findByRole("button", { name: "Approve" });
        expect(screen.queryByText("The owner changed which actions run without asking.")).not.toBeInTheDocument();
      });
    });

    describe("View tools", () => {
      it("a toggle alone sends nothing and shows the Apply bar", async () => {
        renderShell();
        const dialog = await openTools();
        expect(within(dialog).queryByRole("button", { name: "Apply" })).not.toBeInTheDocument();
        choose("github_merge_pr", "Always allow");
        expect(setToolApprovals).not.toHaveBeenCalled();
        expect(within(dialog).getByText("Unsaved changes")).toBeInTheDocument();
        expect(within(dialog).getByRole("button", { name: "Apply" })).toBeInTheDocument();
        expect(within(dialog).getByRole("button", { name: "Discard" })).toBeInTheDocument();
        expect(within(within(dialog).getByRole("group", { name: "Approval for github_merge_pr" })).getByRole("button", { name: "Always allow" })).toHaveAttribute("aria-pressed", "true");
      });

      it("Apply sends one request with every change, and the bridge uses the saved mode on the next call", async () => {
        vi.mocked(setToolApprovals).mockResolvedValue({ tools: withModes(space().tools, { github_merge_pr: "auto", github_comment: "ask" }) });
        renderShell();
        const { send } = await handshake();
        const dialog = await openTools();
        choose("github_merge_pr", "Always allow");
        choose("github_comment", "Ask first");
        fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
        await waitFor(() => expect(setToolApprovals).toHaveBeenCalledTimes(1));
        expect(setToolApprovals).toHaveBeenCalledWith("pr-timeline", { github_merge_pr: "auto", github_comment: "ask" });
        await waitFor(() => expect(within(dialog).queryByRole("button", { name: "Apply" })).not.toBeInTheDocument());
        expect(within(within(dialog).getByRole("group", { name: "Approval for github_merge_pr" })).getByRole("button", { name: "Always allow" })).toHaveAttribute("aria-pressed", "true");
        fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
        await send("call", { integration: "github", tool: "merge_pr" });
        expect(callSpaceTool).toHaveBeenCalledWith("pr-timeline", { tool: "github_merge_pr" });
      });

      it("a change that is undone is not unsaved", async () => {
        renderShell();
        const dialog = await openTools();
        choose("github_merge_pr", "Always allow");
        choose("github_merge_pr", "Ask first");
        expect(within(dialog).queryByRole("button", { name: "Apply" })).not.toBeInTheDocument();
      });

      it("Discard restores the saved choices and sends nothing", async () => {
        renderShell();
        const dialog = await openTools();
        choose("github_merge_pr", "Always allow");
        fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
        expect(setToolApprovals).not.toHaveBeenCalled();
        expect(within(dialog).queryByRole("button", { name: "Apply" })).not.toBeInTheDocument();
        expect(within(control("github_merge_pr")).getByRole("button", { name: "Ask first" })).toHaveAttribute("aria-pressed", "true");
      });

      it("closing the panel discards the draft", async () => {
        renderShell();
        const dialog = await openTools();
        choose("github_merge_pr", "Always allow");
        fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
        expect(setToolApprovals).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Menu" }));
        fireEvent.click(screen.getByRole("menuitem", { name: "View tools" }));
        const again = await screen.findByRole("dialog");
        expect(within(again).queryByRole("button", { name: "Apply" })).not.toBeInTheDocument();
        expect(within(control("github_merge_pr")).getByRole("button", { name: "Ask first" })).toHaveAttribute("aria-pressed", "true");
      });

      it("Allow all is a draft too: nothing is sent until Apply", async () => {
        vi.mocked(setToolApprovals).mockResolvedValue({ tools: space().tools });
        renderShell();
        const dialog = await openTools();
        fireEvent.click(within(dialog).getByRole("switch", { name: "Allow all for GitHub" }));
        expect(setToolApprovals).not.toHaveBeenCalled();
        fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
        await waitFor(() => expect(setToolApprovals).toHaveBeenCalledTimes(1));
      });

      it("shows a failed apply's message and keeps the draft", async () => {
        vi.mocked(setToolApprovals).mockRejectedValue(new SpaceApiError(500, { code: "UPSTREAM_ERROR", message: "Could not save." }));
        renderShell();
        const dialog = await openTools();
        choose("github_merge_pr", "Always allow");
        fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
        expect(await within(dialog).findByText("Could not save.")).toBeInTheDocument();
        expect(within(dialog).getByRole("button", { name: "Apply" })).toBeInTheDocument();
        expect(within(control("github_merge_pr")).getByRole("button", { name: "Always allow" })).toHaveAttribute("aria-pressed", "true");
      });

      it("a delegated viewer sees badges only", async () => {
        const base = space({ delegate_access: true, delegation_off: null });
        vi.mocked(fetchSpace).mockResolvedValue({
          ...base,
          tools: base.tools.map((t) => ({ ...t, delegable: true, ...(t.approval ? { approvalEditable: false } : {}) })),
        });
        renderShell();
        const dialog = await openTools();
        expect(within(dialog).getByText("The owner decides which actions ask first.")).toBeInTheDocument();
        expect(within(dialog).queryByRole("group")).not.toBeInTheDocument();
        expect(within(dialog).queryByText(/Viewers follow these settings/)).not.toBeInTheDocument();
      });

      it("the owner of a delegated Space is told viewers follow these settings", async () => {
        vi.mocked(fetchSpace).mockResolvedValue(space({ mine: true, delegate_access: true }));
        renderShell();
        const dialog = await openTools();
        expect(dialog).toHaveTextContent(
          "Viewers follow these settings. Changing an action to Always allow asks each viewer to approve again."
        );
        expect(control("github_merge_pr")).toBeInTheDocument();
      });

      it("the note is absent when the owner has not delegated", async () => {
        vi.mocked(fetchSpace).mockResolvedValue(space({ mine: true, delegate_access: false }));
        renderShell();
        const dialog = await openTools();
        expect(dialog).not.toHaveTextContent("Viewers follow these settings");
      });
    });
  });

  describe("opening", () => {
    it("tells the server once when the Space is on screen", async () => {
      renderShell();
      await frame();
      expect(recordSpaceOpen).toHaveBeenCalledTimes(1);
      expect(recordSpaceOpen).toHaveBeenCalledWith("pr-timeline");
    });

    it("does not count the consent screen as an open", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(space({ consented: false }));
      renderShell();
      await screen.findByRole("button", { name: "Approve" });
      expect(recordSpaceOpen).not.toHaveBeenCalled();
    });

    it("no longer offers Edit details in the menu, even to the owner", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(space({ mine: true }));
      renderShell();
      await frame();
      fireEvent.click(screen.getByRole("button", { name: "Menu" }));
      expect(screen.queryByRole("menuitem", { name: "Edit details" })).not.toBeInTheDocument();
    });
  });

  describe("sharing", () => {
    const openSharing = async () => {
      await frame();
      fireEvent.click(screen.getByRole("button", { name: "Menu" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Sharing" }));
      // The dialog reads the Space again before it shows the form.
      await screen.findByText("Who can open this Space");
      return screen.getByRole("dialog");
    };

    it("is offered to the owner only", async () => {
      renderShell();
      await frame();
      fireEvent.click(screen.getByRole("button", { name: "Menu" }));
      expect(screen.queryByRole("menuitem", { name: "Sharing" })).not.toBeInTheDocument();
    });

    it("opens a Space to everyone signed in", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(space({ mine: true, visibility: "private", users: [] }));
      vi.mocked(updateSpaceSharing).mockResolvedValue({ visibility: "org", users: [], delegate_access: false, delegation_suspended: false });
      renderShell();
      const dialog = await openSharing();
      expect(within(dialog).getByLabelText(/Only me/)).toBeChecked();
      fireEvent.click(within(dialog).getByLabelText(/Everyone signed in/));
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(updateSpaceSharing).toHaveBeenCalledWith("pr-timeline", { visibility: "org" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    });

    it("adds and removes people, sending only the difference", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(
        space({ mine: true, visibility: "users", users: ["ops@example.com", "qa@example.com"] })
      );
      vi.mocked(updateSpaceSharing).mockResolvedValue({ visibility: "users", users: ["new@example.com", "two@example.com", "qa@example.com"], delegate_access: false, delegation_suspended: false });
      renderShell();
      const dialog = await openSharing();
      const input = within(dialog).getByLabelText("Email addresses to add");
      fireEvent.change(input, { target: { value: "New@Example.com, two@example.com" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(within(dialog).getByText("new@example.com")).toBeInTheDocument();
      expect(within(dialog).getByText("two@example.com")).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove ops@example.com" }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() =>
        expect(updateSpaceSharing).toHaveBeenCalledWith("pr-timeline", {
          add_users: ["new@example.com", "two@example.com"],
          remove_users: ["ops@example.com"],
        })
      );
    });

    it("rejects a bad address and an empty people list without calling the server", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(space({ mine: true, visibility: "users", users: ["qa@example.com"] }));
      renderShell();
      const dialog = await openSharing();
      const input = within(dialog).getByLabelText("Email addresses to add");
      fireEvent.change(input, { target: { value: "not-an-email" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
      expect(within(dialog).getByText(/Not an email address: not-an-email/)).toBeInTheDocument();
      // The bad pill has to go before anything else can be added.
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove not-an-email from the addresses to add" }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove qa@example.com" }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      expect(within(dialog).getByText(/Add at least one person/)).toBeInTheDocument();
      expect(updateSpaceSharing).not.toHaveBeenCalled();
    });

    it("turns comma-separated input into pills, and Backspace drops the last one", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(space({ mine: true, visibility: "users", users: ["qa@example.com"] }));
      vi.mocked(updateSpaceSharing).mockResolvedValue({ visibility: "users", users: ["a@example.com", "qa@example.com"], delegate_access: false, delegation_suspended: false });
      renderShell();
      const dialog = await openSharing();
      const input = within(dialog).getByLabelText("Email addresses to add") as HTMLInputElement;
      fireEvent.change(input, { target: { value: "a@example.com, b@example.com, c@exa" } });
      expect(input.value).toBe("c@exa");
      expect(within(dialog).getByRole("button", { name: "Remove a@example.com from the addresses to add" })).toBeInTheDocument();
      expect(within(dialog).getByRole("button", { name: "Remove b@example.com from the addresses to add" })).toBeInTheDocument();
      fireEvent.change(input, { target: { value: "" } });
      fireEvent.keyDown(input, { key: "Backspace" });
      expect(within(dialog).queryByRole("button", { name: "Remove b@example.com from the addresses to add" })).not.toBeInTheDocument();
      // Save refuses while a pill is waiting to be added.
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      expect(within(dialog).getByText(/Press Add to include/)).toBeInTheDocument();
      expect(updateSpaceSharing).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
      expect(within(dialog).getByText("a@example.com")).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(updateSpaceSharing).toHaveBeenCalledWith("pr-timeline", { add_users: ["a@example.com"] }));
    });

    it("reads the Space again when Sharing opens, and again after a save", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(space({ mine: true, visibility: "private", users: [] }));
      vi.mocked(updateSpaceSharing).mockResolvedValue({ visibility: "org", users: [], delegate_access: false, delegation_suspended: false });
      renderShell();
      await frame();
      expect(fetchSpace).toHaveBeenCalledTimes(1);
      const dialog = await openSharing();
      expect(fetchSpace).toHaveBeenCalledTimes(2);
      fireEvent.click(within(dialog).getByLabelText(/Everyone signed in/));
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      // The detail is invalidated, not patched with the save's partial answer.
      await waitFor(() => expect(fetchSpace).toHaveBeenCalledTimes(3));
    });

    it("shows the server's error and keeps the dialog open", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(space({ mine: true, visibility: "private", users: [] }));
      vi.mocked(updateSpaceSharing).mockRejectedValue(new SpaceApiError(403, { code: "FORBIDDEN", message: "Only the owner can change who can open this Space." }));
      renderShell();
      const dialog = await openSharing();
      fireEvent.click(within(dialog).getByLabelText(/Everyone signed in/));
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      expect(await within(dialog).findByText("Only the owner can change who can open this Space.")).toBeInTheDocument();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });
  });

  describe("running", () => {
    it("shows the top bar", async () => {
      renderShell();
      await frame();
      expect(screen.getByText("by owner@example.com")).toBeInTheDocument();
      expect(screen.getByText("Running as you")).toBeInTheDocument();
    });

    it("shows the workbench mark before Spaces, linking home", async () => {
      renderShell();
      await frame();
      const home = screen.getByRole("link", { name: "workbench home" });
      expect(home).toHaveAttribute("href", "/");
      expect(home.querySelector(".brand-mark")).not.toBeNull();
      const spaces = screen.getByRole("link", { name: "All Spaces" });
      expect(home.compareDocumentPosition(spaces) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("hands the frame a port and round-trips a call", async () => {
      renderShell();
      const { send, post } = await handshake();
      const reply = await send("call", { integration: "github", tool: "list_prs", args: { state: "open" } });
      expect(callSpaceTool).toHaveBeenCalledWith("pr-timeline", { tool: "github_list_prs", args: { state: "open" } });
      expect(reply).toMatchObject({ ok: true, result: { prs: ["#1"] } });
      expect(post).toHaveBeenCalledTimes(1);
    });

    it("answers me with the signed-in viewer", async () => {
      renderShell();
      const { send } = await handshake();
      expect((await send("me")).result).toEqual({ email: "dev@example.com" });
    });

    it("confirms a destructive call: Allow sends confirmed", async () => {
      renderShell();
      const { send } = await handshake();
      const reply = send("call", { integration: "github", tool: "merge_pr", args: { repo: "acme/demo-repo", id: 7 } });
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText("github_merge_pr")).toBeInTheDocument();
      expect(within(dialog).getByText("GitHub")).toBeInTheDocument();
      expect(within(dialog).getByText("acme/demo-repo")).toBeInTheDocument();
      expect(within(dialog).getByText("Raw arguments")).toBeInTheDocument();
      expect(callSpaceTool).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole("button", { name: "Allow" }));
      expect(await reply).toMatchObject({ ok: true });
      expect(callSpaceTool).toHaveBeenCalledWith("pr-timeline", {
        tool: "github_merge_pr",
        args: { repo: "acme/demo-repo", id: 7 },
        confirmed: true,
      });
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    });

    it("confirms a destructive call: Deny answers DENIED", async () => {
      renderShell();
      const { send } = await handshake();
      const reply = send("call", { integration: "github", tool: "merge_pr" });
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Deny" }));
      const r = await reply;
      expect(r.ok).toBe(false);
      expect((r.error as { code: string }).code).toBe("DENIED");
      expect(callSpaceTool).not.toHaveBeenCalled();
    });

    it("ignores a confirmed flag supplied by the Space", async () => {
      renderShell();
      const { send } = await handshake();
      const reply = send("call", { integration: "github", tool: "merge_pr", confirmed: true }, { confirmed: true });
      expect(await screen.findByRole("dialog")).toBeInTheDocument();
      expect(callSpaceTool).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Deny" }));
      expect(((await reply).error as { code: string }).code).toBe("DENIED");
    });

    it("on a 428 shows the modal, then retries with confirmed", async () => {
      vi.mocked(callSpaceTool)
        .mockRejectedValueOnce(new SpaceApiError(428, { code: "CONFIRMATION_REQUIRED", message: "confirm" }))
        .mockResolvedValueOnce({ ok: 1 });
      renderShell();
      const { send } = await handshake();
      const reply = send("call", { integration: "github", tool: "comment" });
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Allow" }));
      expect(await reply).toMatchObject({ ok: true, result: { ok: 1 } });
      expect(vi.mocked(callSpaceTool).mock.calls[1][1]).toEqual({ tool: "github_comment", confirmed: true });
    });

    it("NOT_CONNECTED shows a Connect banner and replies NOT_CONNECTED", async () => {
      vi.mocked(callSpaceTool).mockRejectedValueOnce(
        new SpaceApiError(409, { code: "NOT_CONNECTED", message: "not connected", integration: "bitbucket" })
      );
      renderShell();
      const { send, iframe } = await handshake();
      const r = await send("call", { integration: "bitbucket", tool: "list_prs" });
      expect(r.error).toMatchObject({ code: "NOT_CONNECTED", integration: "bitbucket" });
      const link = await screen.findByRole("link", { name: "Connect Bitbucket" });
      expect(link).toHaveAttribute("href", "/apps/bitbucket");
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener");
      // Non-blocking: the Space keeps running.
      expect(iframe).toBeInTheDocument();
    });

    it("CONSENT_REQUIRED unmounts the frame and returns to the consent screen", async () => {
      vi.mocked(callSpaceTool).mockRejectedValueOnce(
        new SpaceApiError(403, { code: "CONSENT_REQUIRED", message: "consent" })
      );
      renderShell();
      const { send } = await handshake();
      vi.mocked(fetchSpace).mockResolvedValue(space({ consented: false }));
      const r = await send("call", { integration: "github", tool: "list_prs" });
      expect((r.error as { code: string }).code).toBe("CONSENT_REQUIRED");
      expect(await screen.findByRole("button", { name: "Approve" })).toBeInTheDocument();
      expect(screen.queryByTitle("PR timeline")).not.toBeInTheDocument();
    });

    it("a second load unmounts the frame and shows the navigated-away notice", async () => {
      renderShell();
      const { iframe, post } = await handshake();
      fireEvent.load(iframe);
      expect(await screen.findByText("This Space navigated away and was stopped.")).toBeInTheDocument();
      expect(screen.queryByTitle("PR timeline")).not.toBeInTheDocument();
      expect(post).toHaveBeenCalledTimes(1);
    });

    it("Reload Space after a stop mounts a fresh frame", async () => {
      renderShell();
      const { iframe } = await handshake();
      fireEvent.load(iframe);
      fireEvent.click(await screen.findByRole("button", { name: "Reload Space" }));
      expect(await frame()).not.toBe(iframe);
    });

    it("pauses after too many confirmations", async () => {
      renderShell();
      const { send } = await handshake();
      for (let i = 0; i < 5; i++) {
        const reply = send("call", { integration: "github", tool: "merge_pr", args: { i } });
        fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Allow" }));
        await reply;
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      }
      send("call", { integration: "github", tool: "merge_pr" });
      expect(await screen.findByText(/asked for too many confirmations/)).toBeInTheDocument();
      expect(screen.queryByTitle("PR timeline")).not.toBeInTheDocument();
      expect(callSpaceTool).toHaveBeenCalledTimes(5);
    });

    it("View tools lists the declared tools", async () => {
      renderShell();
      await frame();
      fireEvent.click(screen.getByRole("button", { name: "Menu" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "View tools" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText("github_merge_pr")).toBeInTheDocument();
    });

    describe("static Space", () => {
      const staticSpace = (over: Partial<SpaceDetail> = {}) =>
        space({ static: true, tools: [], consent_hash: "h0", ...over });

      it("mounts the frame directly, never shows the consent screen and never grants consent", async () => {
        vi.mocked(fetchSpace).mockResolvedValue(staticSpace());
        renderShell();
        await frame();
        expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
        expect(grantSpaceConsent).not.toHaveBeenCalled();
      });

      it("mounts the frame even if consented were false", async () => {
        vi.mocked(fetchSpace).mockResolvedValue(staticSpace({ consented: false }));
        renderShell();
        await frame();
        expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
      });

      it("View tools shows the empty state and there is no Revoke access", async () => {
        vi.mocked(fetchSpace).mockResolvedValue(staticSpace());
        renderShell();
        await frame();
        fireEvent.click(screen.getByRole("button", { name: "Menu" }));
        expect(screen.queryByRole("menuitem", { name: "Revoke access" })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("menuitem", { name: "View tools" }));
        const dialog = await screen.findByRole("dialog");
        expect(within(dialog).getByText("This Space uses no tools. It cannot read or change anything in your apps.")).toBeInTheDocument();
      });
    });

    it("Revoke access deletes consent and returns to the consent screen", async () => {
      renderShell();
      await frame();
      fireEvent.click(screen.getByRole("button", { name: "Menu" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Revoke access" }));
      expect(await screen.findByRole("button", { name: "Approve" })).toBeInTheDocument();
      expect(revokeSpaceConsent).toHaveBeenCalledWith("pr-timeline");
      expect(screen.queryByTitle("PR timeline")).not.toBeInTheDocument();
    });
  });

  describe("delegated access", () => {
    const delegated = (over: Partial<SpaceDetail> = {}) =>
      space({
        delegate_access: true,
        delegation_off: null,
        tools: [
          ...space().tools.map((t) => ({ ...t, delegable: true, ...(t.approval ? { approvalEditable: false } : {}) })),
          { name: "github_set_token", integration: "github", integrationName: "GitHub", effect: "write", connected: true, delegable: false, approval: "auto", approvalEditable: false },
        ],
        ...over,
      });

    it("the consent screen says whose access the tools run with", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(delegated({ consented: false }));
      renderShell();
      expect(await screen.findByText("These tools run with owner@example.com's access, not yours.")).toBeInTheDocument();
      expect(screen.getByText(/Every call is logged under your name and theirs/)).toBeInTheDocument();
      expect(screen.queryByText(/This Space runs as you/)).not.toBeInTheDocument();
    });

    it("the bar says whose access is used, instead of Running as you", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(delegated());
      renderShell();
      await frame();
      expect(screen.getByText("Using owner@example.com's delegated access")).toBeInTheDocument();
      expect(screen.queryByText("Running as you")).not.toBeInTheDocument();
    });

    it("the owner of a delegated Space still runs as themselves", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(delegated({ mine: true, users: [], can_delegate: true, tools_hash: "h" }));
      renderShell();
      await frame();
      expect(screen.getByText("Running as you")).toBeInTheDocument();
    });

    it("the destructive dialog names the owner and says it is logged under both names", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(delegated());
      renderShell();
      const { send } = await handshake();
      const reply = send("call", { integration: "github", tool: "merge_pr", args: { repo: "acme/demo-repo" } });
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByRole("heading", { name: "Run github_merge_pr as owner@example.com?" })).toBeInTheDocument();
      expect(dialog).toHaveTextContent("with owner@example.com's access, not yours");
      expect(dialog).toHaveTextContent("logged under both names");
      fireEvent.click(within(dialog).getByRole("button", { name: "Allow" }));
      expect(await reply).toMatchObject({ ok: true });
    });

    it.each([
      ["turned_off", "Shared access is off", "This Space's shared access was turned off."],
      ["tools_changed", "Space paused", "This Space's tools changed. The owner needs to confirm them again."],
    ] as const)("opening it while off (%s) shows a full-page card, not the Space", async (reason, title, message) => {
      vi.mocked(fetchSpace).mockResolvedValue(delegated({ delegate_access: false, delegation_off: { reason, message } }));
      renderShell();
      expect(await screen.findByRole("heading", { name: title })).toBeInTheDocument();
      expect(screen.getByText(message)).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Go to Spaces" })).toHaveAttribute("href", "/spaces");
      expect(screen.queryByTitle("PR timeline")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    });

    const WAITING = "owner@example.com needs to reconnect Bitbucket before this Space can be used.";
    const waiting = (over: Partial<SpaceDetail> = {}) =>
      delegated({ delegation_off: { reason: "owner_not_connected", message: WAITING }, ...over });

    it.each([false, true])("the owner missing a connection holds the viewer at a card (consented: %s)", async (consented) => {
      vi.mocked(fetchSpace).mockResolvedValue(waiting({ consented }));
      renderShell();
      expect(await screen.findByRole("heading", { name: "Waiting for the owner" })).toBeInTheDocument();
      expect(screen.getByText(WAITING)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
      expect(screen.queryByTitle("PR timeline")).not.toBeInTheDocument();
    });

    it("Try again on the waiting card refetches and goes on to consent once the owner has connected", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(waiting({ consented: false }));
      renderShell();
      await screen.findByRole("heading", { name: "Waiting for the owner" });

      // Still missing: the card stays.
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(fetchSpace).toHaveBeenCalledTimes(2));
      expect(await screen.findByRole("heading", { name: "Waiting for the owner" })).toBeInTheDocument();

      vi.mocked(fetchSpace).mockResolvedValue(delegated({ consented: false }));
      fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("button", { name: "Approve" })).toBeEnabled();
      expect(screen.queryByRole("heading", { name: "Waiting for the owner" })).not.toBeInTheDocument();
    });

    it("OWNER_NOT_CONNECTED during a call replaces the running Space with the waiting card", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(delegated());
      vi.mocked(callSpaceTool).mockRejectedValueOnce(
        new SpaceApiError(409, { code: "OWNER_NOT_CONNECTED", reason: "owner_not_connected", message: WAITING })
      );
      renderShell();
      const { send } = await handshake();
      const r = await send("call", { integration: "github", tool: "list_prs" });
      expect((r.error as { code: string }).code).toBe("OWNER_NOT_CONNECTED");
      expect(await screen.findByRole("heading", { name: "Waiting for the owner" })).toBeInTheDocument();
      expect(screen.getByText(WAITING)).toBeInTheDocument();
      expect(screen.queryByTitle("PR timeline")).not.toBeInTheDocument();
    });

    it("a 409 OWNER_NOT_CONNECTED on Approve shows the waiting card", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(delegated({ consented: false }));
      vi.mocked(grantSpaceConsent).mockRejectedValueOnce(new SpaceApiError(409, { code: "OWNER_NOT_CONNECTED", message: WAITING }));
      renderShell();
      vi.mocked(fetchSpace).mockResolvedValue(waiting({ consented: false }));
      fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
      expect(await screen.findByRole("heading", { name: "Waiting for the owner" })).toBeInTheDocument();
      vi.mocked(fetchSpace).mockResolvedValue(delegated({ consented: false }));
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("button", { name: "Approve" })).toBeEnabled();
      expect(screen.queryByText("Could not record your approval. Try again.")).not.toBeInTheDocument();
    });

    it("View tools in a running delegated Space shows no connection state", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(delegated());
      renderShell();
      await frame();
      fireEvent.click(screen.getByRole("button", { name: "Menu" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "View tools" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText("bitbucket_list_prs")).toBeInTheDocument();
      expect(within(dialog).queryByText("Not connected")).not.toBeInTheDocument();
    });

    it("DELEGATION_OFF during a call replaces the running Space with the card", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(delegated());
      vi.mocked(callSpaceTool).mockRejectedValueOnce(
        new SpaceApiError(403, { code: "DELEGATION_OFF", reason: "turned_off", message: "This Space's shared access was turned off." })
      );
      renderShell();
      const { send } = await handshake();
      const r = await send("call", { integration: "github", tool: "list_prs" });
      expect((r.error as { code: string }).code).toBe("DELEGATION_OFF");
      expect(await screen.findByRole("heading", { name: "Shared access is off" })).toBeInTheDocument();
      expect(screen.queryByTitle("PR timeline")).not.toBeInTheDocument();
    });

    it("Try again on the card runs the Space again once delegation is back", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(delegated());
      vi.mocked(callSpaceTool).mockRejectedValueOnce(
        new SpaceApiError(403, { code: "DELEGATION_OFF", reason: "turned_off", message: "This Space's shared access was turned off." })
      );
      renderShell();
      const { send } = await handshake();
      await send("call", { integration: "github", tool: "list_prs" });
      await screen.findByRole("heading", { name: "Shared access is off" });

      // Still off: the card stays, with the server's message.
      vi.mocked(fetchSpace).mockResolvedValue(
        delegated({ delegate_access: false, delegation_off: { reason: "turned_off", message: "This Space's shared access was turned off." } })
      );
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(fetchSpace).toHaveBeenCalledTimes(2));
      expect(await screen.findByRole("heading", { name: "Shared access is off" })).toBeInTheDocument();

      // Back on: the Space runs again.
      vi.mocked(fetchSpace).mockResolvedValue(delegated());
      fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
      expect(await frame()).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Shared access is off" })).not.toBeInTheDocument();
    });

    it("a tool that cannot be delegated shows a banner and never asks or calls", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(delegated());
      renderShell();
      const { send, iframe } = await handshake();
      const r = await send("call", { integration: "github", tool: "set_token" });
      expect((r.error as { code: string }).code).toBe("TOOL_NOT_DELEGABLE");
      expect(await screen.findByText("github_set_token cannot run with someone else's access.")).toBeInTheDocument();
      expect(callSpaceTool).not.toHaveBeenCalled();
      expect(iframe).toBeInTheDocument();
    });

    it("the owner not connected: a banner naming the owner, with no Connect link", async () => {
      vi.mocked(fetchSpace).mockResolvedValue(delegated());
      vi.mocked(callSpaceTool).mockRejectedValueOnce(
        new SpaceApiError(409, {
          code: "NOT_CONNECTED",
          delegated: true,
          message: "owner@example.com needs to reconnect GitHub.",
          integration: "github",
        })
      );
      renderShell();
      const { send } = await handshake();
      await send("call", { integration: "github", tool: "list_prs" });
      const banner = (await screen.findByText("owner@example.com needs to reconnect GitHub.")).closest(".space-banner")!;
      expect(within(banner as HTMLElement).queryByRole("link")).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: /Connect/ })).not.toBeInTheDocument();
      fireEvent.click(within(banner as HTMLElement).getByRole("button", { name: "Dismiss" }));
      expect(screen.queryByText("owner@example.com needs to reconnect GitHub.")).not.toBeInTheDocument();
    });
  });
});


describe("SpaceShell routes", () => {
  const settle = () => new Promise((r) => setTimeout(r, 20));
  let originalTitle = "";
  beforeEach(() => {
    originalTitle = document.title;
    document.title = "workbench";
  });
  afterEach(() => {
    window.history.replaceState(null, "", "/");
    document.title = originalTitle;
  });

  it("hands the Space the route from the portal hash in the handshake", async () => {
    renderInBrowser("/s/pr-timeline?x=1#/report/42?tab=chart");
    const { msg } = await handshake();
    expect(msg).toEqual({ __wb: 1, type: "port", route: "/report/42?tab=chart" });
  });

  it("hands the Space / when the address has no hash", async () => {
    renderInBrowser("/s/pr-timeline");
    const { msg } = await handshake();
    expect(msg).toEqual({ __wb: 1, type: "port", route: "/" });
  });

  it("decodes what the hash had to encode", async () => {
    renderInBrowser("/s/pr-timeline#/a%20b/caf%C3%A9");
    const { msg } = await handshake();
    expect(msg).toMatchObject({ route: "/a b/café" });
  });

  it("keeps the hash through the consent screen and hands it over after Approve", async () => {
    vi.mocked(fetchSpace).mockResolvedValue(connectedSpace());
    renderInBrowser("/s/pr-timeline#/report/7");
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(window.location.hash).toBe("#/report/7");
    const { msg } = await handshake();
    expect(msg).toMatchObject({ route: "/report/7" });
  });

  it("route.push adds a history entry, keeping the path and search", async () => {
    renderInBrowser("/s/pr-timeline?x=1");
    const { send } = await handshake();
    const before = window.history.length;
    expect(await send("route.push", { route: "/report/42?tab=chart" })).toMatchObject({ ok: true, result: undefined });
    expect(window.location.pathname).toBe("/s/pr-timeline");
    expect(window.location.search).toBe("?x=1");
    expect(window.location.hash).toBe("#/report/42?tab=chart");
    expect(window.history.length).toBe(before + 1);
  });

  it("route.replace updates the address without a new entry", async () => {
    renderInBrowser("/s/pr-timeline");
    const { send } = await handshake();
    const before = window.history.length;
    expect(await send("route.replace", { route: "/a b" })).toMatchObject({ ok: true });
    expect(window.location.hash).toBe("#/a%20b");
    expect(window.history.length).toBe(before);
  });

  it("an invalid route is INVALID_ARGS and leaves the address alone", async () => {
    renderInBrowser("/s/pr-timeline#/keep");
    const { send } = await handshake();
    expect(await send("route.push", { route: "/a\u0000" })).toMatchObject({ ok: false, error: { code: "INVALID_ARGS" } });
    expect(window.location.hash).toBe("#/keep");
  });

  it("turns a flood of pushes into replaces", async () => {
    renderInBrowser("/s/pr-timeline");
    const { send } = await handshake();
    const before = window.history.length;
    for (let i = 0; i < 30; i++) await send("route.push", { route: `/p${i}` });
    expect(window.location.hash).toBe("#/p29");
    expect(window.history.length - before).toBeLessThanOrEqual(10);
  });

  it("posts a route event on Back/Forward and on an edited address", async () => {
    renderInBrowser("/s/pr-timeline");
    const { events } = await handshake();
    window.history.pushState(null, "", "/s/pr-timeline#/from/back");
    window.dispatchEvent(new PopStateEvent("popstate"));
    window.history.replaceState(null, "", "/s/pr-timeline#/typed");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await settle();
    expect(events).toEqual([
      { __wb: 1, type: "event", name: "route", route: "/from/back" },
      { __wb: 1, type: "event", name: "route", route: "/typed" },
    ]);
  });

  it("does not echo the Space's own pushes, and sends one event for a popstate plus hashchange pair", async () => {
    renderInBrowser("/s/pr-timeline");
    const { send, events } = await handshake();
    await send("route.push", { route: "/mine" });
    window.dispatchEvent(new PopStateEvent("popstate"));
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await settle();
    expect(events).toEqual([]);
    window.history.replaceState(null, "", "/s/pr-timeline");
    window.dispatchEvent(new PopStateEvent("popstate"));
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await settle();
    expect(events).toEqual([{ __wb: 1, type: "event", name: "route", route: "/" }]);
  });

  it("a hash change does not remount the Space or restart the bridge", async () => {
    renderInBrowser("/s/pr-timeline");
    const { iframe, post } = await handshake();
    window.history.pushState(null, "", "/s/pr-timeline#/elsewhere");
    window.dispatchEvent(new PopStateEvent("popstate"));
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await settle();
    expect(await frame()).toBe(iframe);
    expect(iframe.isConnected).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Space stopped")).not.toBeInTheDocument();
  });

  it("route.title sets the tab title and the old one comes back on unmount", async () => {
    const { unmount } = renderInBrowser("/s/pr-timeline");
    const { send } = await handshake();
    expect(await send("route.title", { title: "Report\u0007 42" })).toMatchObject({ ok: true, result: undefined });
    expect(document.title).toBe("Report 42 · PR timeline");
    expect(await send("route.title", { title: 5 })).toMatchObject({ ok: false, error: { code: "INVALID_ARGS" } });
    unmount();
    expect(document.title).toBe("workbench");
  });
});

describe("SpaceShell link.open", () => {
  let open: ReturnType<typeof vi.spyOn>;
  const nav = navigator as Navigator & { userActivation?: { isActive: boolean } };
  const hadActivation = "userActivation" in navigator;
  const originalActivation = nav.userActivation;
  const setActivation = (value: { isActive: boolean } | undefined) =>
    Object.defineProperty(navigator, "userActivation", { configurable: true, get: () => value });

  beforeEach(() => {
    open = vi.spyOn(window, "open").mockImplementation(() => null);
    setActivation({ isActive: true });
  });
  afterEach(() => {
    open.mockRestore();
    if (hadActivation) setActivation(originalActivation);
    else delete (navigator as unknown as Record<string, unknown>).userActivation;
  });

  const OUTSIDE = "https://docs.example.com/guides/" + "deep/".repeat(30) + "page?ref=space";
  const promptShown = () => screen.queryByRole("dialog", { name: "Open link" });

  it("opens a listed outside link at once in a new tab, with no prompt, while the click is still active", async () => {
    renderShell();
    const { send } = await handshake();
    expect(await send("link.open", { url: OUTSIDE })).toMatchObject({ ok: true, result: { opened: true } });
    expect(open).toHaveBeenCalledWith(OUTSIDE, "_blank", "noopener,noreferrer");
    expect(promptShown()).not.toBeInTheDocument();
  });

  it("opens a workbench link in this tab through the router, with no prompt", async () => {
    renderShell();
    const { send } = await handshake();
    expect(await send("link.open", { url: "/apps/github" })).toMatchObject({ ok: true, result: { opened: true } });
    expect(await screen.findByRole("heading", { name: "App page" })).toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
    expect(promptShown()).not.toBeInTheDocument();
  });

  it("opens a workbench link in a new tab at once when asked", async () => {
    renderShell();
    const { send } = await handshake();
    expect(await send("link.open", { url: "/apps/github", newTab: true })).toMatchObject({ ok: true, result: { opened: true } });
    expect(open).toHaveBeenCalledWith(`${window.location.origin}/apps/github`, "_blank", "noopener,noreferrer");
    expect(screen.getByTitle("PR timeline")).toBeInTheDocument();
    expect(promptShown()).not.toBeInTheDocument();
  });

  it("opens directly in a browser without userActivation", async () => {
    setActivation(undefined);
    delete (navigator as unknown as Record<string, unknown>).userActivation;
    renderShell();
    const { send } = await handshake();
    expect(await send("link.open", { url: OUTSIDE })).toMatchObject({ ok: true, result: { opened: true } });
    expect(open).toHaveBeenCalledWith(OUTSIDE, "_blank", "noopener,noreferrer");
    expect(promptShown()).not.toBeInTheDocument();
  });

  it("without an active click, asks for one in the portal and opens from that click", async () => {
    setActivation({ isActive: false });
    renderShell();
    const { send } = await handshake();
    const reply = send("link.open", { url: OUTSIDE });
    const dialog = await screen.findByRole("dialog", { name: "Open link" });
    expect(open).not.toHaveBeenCalled();
    expect(within(dialog).getByText("docs.example.com")).toBeInTheDocument();
    expect(within(dialog).getByTitle(OUTSIDE)).toHaveTextContent("...");
    expect(dialog).not.toHaveTextContent(/trust|leaving/i);
    fireEvent.click(within(dialog).getByRole("button", { name: "Open link" }));
    expect(open).toHaveBeenCalledWith(OUTSIDE, "_blank", "noopener,noreferrer");
    expect(await reply).toMatchObject({ ok: true, result: { opened: true } });
    expect(promptShown()).not.toBeInTheDocument();
  });

  it("a workbench new-tab link without an active click also asks for the click", async () => {
    setActivation({ isActive: false });
    renderShell();
    const { send } = await handshake();
    const reply = send("link.open", { url: "/apps/github", newTab: true });
    const dialog = await screen.findByRole("dialog", { name: "Open link" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Open link" }));
    expect(open).toHaveBeenCalledWith(`${window.location.origin}/apps/github`, "_blank", "noopener,noreferrer");
    expect(await reply).toMatchObject({ ok: true, result: { opened: true } });
  });

  it("a same-tab workbench link never needs a click", async () => {
    setActivation({ isActive: false });
    renderShell();
    const { send } = await handshake();
    expect(await send("link.open", { url: "/apps/github" })).toMatchObject({ ok: true, result: { opened: true } });
    expect(await screen.findByRole("heading", { name: "App page" })).toBeInTheDocument();
    expect(promptShown()).not.toBeInTheDocument();
  });

  it("Cancel in the fallback answers opened false and opens nothing", async () => {
    setActivation({ isActive: false });
    renderShell();
    const { send } = await handshake();
    const reply = send("link.open", { url: "https://docs.example.com/a" });
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Open link" })).getByRole("button", { name: "Cancel" }));
    expect(await reply).toMatchObject({ ok: true, result: { opened: false } });
    expect(open).not.toHaveBeenCalled();
    expect(promptShown()).not.toBeInTheDocument();
  });

  it("Escape in the fallback answers opened false", async () => {
    setActivation({ isActive: false });
    renderShell();
    const { send } = await handshake();
    const reply = send("link.open", { url: "https://docs.example.com/a" });
    await screen.findByRole("dialog", { name: "Open link" });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(await reply).toMatchObject({ ok: true, result: { opened: false } });
  });

  it("one fallback prompt at a time: a second request answers the first opened false", async () => {
    setActivation({ isActive: false });
    renderShell();
    const { send } = await handshake();
    const first = send("link.open", { url: "https://docs.example.com/first" });
    await screen.findByRole("dialog", { name: "Open link" });
    const second = send("link.open", { url: "https://docs.example.com/second" });
    expect(await first).toMatchObject({ ok: true, result: { opened: false } });
    const dialogs = await screen.findAllByRole("dialog", { name: "Open link" });
    expect(dialogs).toHaveLength(1);
    await waitFor(() => expect(within(dialogs[0]).getByTitle("https://docs.example.com/second")).toBeInTheDocument());
    fireEvent.click(within(dialogs[0]).getByRole("button", { name: "Open link" }));
    expect(await second).toMatchObject({ ok: true, result: { opened: true } });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("https://docs.example.com/second", "_blank", "noopener,noreferrer");
  });

  it("refuses an outside host that is not allowed, with no prompt", async () => {
    renderShell();
    const { send } = await handshake();
    expect(await send("link.open", { url: "https://evil.example/x" })).toMatchObject({
      ok: false,
      error: { code: "LINK_NOT_ALLOWED", message: "An admin has not allowed links to evil.example." },
    });
    expect(promptShown()).not.toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
  });

  it("a malformed link is INVALID_ARGS", async () => {
    renderShell();
    const { send } = await handshake();
    expect(await send("link.open", { url: "javascript:alert(1)" })).toMatchObject({ ok: false, error: { code: "INVALID_ARGS" } });
    expect(open).not.toHaveBeenCalled();
  });

  it("a link to a screen of this same Space keeps it running and hands it the route", async () => {
    renderInBrowser("/s/pr-timeline");
    const { send, events, iframe, post } = await handshake();
    expect(await send("link.open", { url: "/s/pr-timeline#/report/9" })).toMatchObject({ ok: true, result: { opened: true } });
    await waitFor(() => expect(window.location.hash).toBe("#/report/9"));
    await waitFor(() => expect(events).toEqual([{ __wb: 1, type: "event", name: "route", route: "/report/9" }]));
    expect(await frame()).toBe(iframe);
    expect(post).toHaveBeenCalledTimes(1);
    window.history.replaceState(null, "", "/");
  });
});

describe("SpaceShell actions", () => {
  const ACTION = {
    name: "refund",
    description: "Refund an order",
    tool: "github_merge_pr",
    integration: "github",
    integrationName: "GitHub",
    effect: "destructive" as const,
    approval: "ask" as const,
    flags: [],
  };
  const READ_ACTION = { ...ACTION, name: "list_orders", description: "Open orders", tool: "github_list_prs", effect: "read" as const, approval: null };

  beforeEach(() => {
    vi.mocked(fetchSpace).mockResolvedValue(space({ has_actions: true, actions: [READ_ACTION, ACTION] }));
  });

  it("round-trips an action through callSpaceAction", async () => {
    renderShell();
    const { send } = await handshake();
    const reply = await send("action", { name: "list_orders", params: { status: "open" } });
    expect(reply).toMatchObject({ ok: true, result: { rows: [{ id: 1 }] } });
    expect(callSpaceAction).toHaveBeenCalledWith("pr-timeline", { action: "list_orders", params: { status: "open" } });
  });

  it("confirms a destructive action with its name, then sends confirmed", async () => {
    renderShell();
    const { send } = await handshake();
    const reply = send("action", { name: "refund", params: { id: 7 } });
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Allow refund?" })).toBeInTheDocument();
    expect(within(dialog).getByText("github_merge_pr")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow" }));
    expect(await reply).toMatchObject({ ok: true });
    expect(callSpaceAction).toHaveBeenLastCalledWith("pr-timeline", { action: "refund", params: { id: 7 }, confirmed: true });
  });

  it("shows the sign-in banner on REAUTH_REQUIRED", async () => {
    vi.mocked(callSpaceAction).mockRejectedValueOnce(new SpaceApiError(401, { code: "REAUTH_REQUIRED", message: "Sign in again to refresh your access." }));
    renderShell();
    const { send } = await handshake();
    const reply = await send("action", { name: "list_orders" });
    expect((reply.error as { code: string }).code).toBe("REAUTH_REQUIRED");
    expect(await screen.findByText("Sign in again to refresh your access")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeInTheDocument();
  });

  it("lists actions on the consent screen", async () => {
    const base = connectedSpace();
    vi.mocked(fetchSpace).mockResolvedValue({ ...base, has_actions: true, actions: [READ_ACTION, ACTION] });
    renderShell();
    expect(await screen.findByText("This Space can do the following")).toBeInTheDocument();
    expect(screen.getByText("refund")).toBeInTheDocument();
    expect(screen.getByText("Refund an order")).toBeInTheDocument();
  });
});
