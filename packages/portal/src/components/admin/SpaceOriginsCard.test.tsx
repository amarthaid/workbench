import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithClient } from "../../test-utils";
import { SpaceOriginsCard } from "./SpaceOriginsCard";
import ConfigTab from "./ConfigTab";
import type { SpaceOrigin } from "../../api";

const api = vi.hoisted(() => ({
  fetchAdminConfig: vi.fn(),
  setAdminSpaceOrigins: vi.fn(),
}));
vi.mock("../../api", async (orig) => ({ ...(await orig<typeof import("../../api")>()), ...api }));

const NOW = Math.floor(Date.now() / 1000);
const LIST: SpaceOrigin[] = [
  { origin: "https://www.youtube-nocookie.com", uses: ["embed"], added_by: "admin@example.com", added_at: NOW - 3 * 86400 },
  { origin: "https://images.example.com", uses: ["media", "embed"], added_by: null, added_at: null },
];
const body = (o: SpaceOrigin[]) => o.map(({ origin, uses }) => ({ origin, uses }));

const onSaved = vi.fn();
const renderCard = (origins: SpaceOrigin[] = LIST) => renderWithClient(<SpaceOriginsCard origins={origins} onSaved={onSaved} />);
const row = (host: string) => screen.getByText(host).closest("li") as HTMLElement;
const chip = (r: HTMLElement, name: string) => within(r).getByRole("button", { name });

beforeEach(() => {
  api.fetchAdminConfig.mockReset();
  api.setAdminSpaceOrigins.mockReset();
  api.setAdminSpaceOrigins.mockResolvedValue([]);
  onSaved.mockReset();
});

describe("SpaceOriginsCard list", () => {
  it("renders each host with pressed-state chips and who added it", () => {
    renderCard();
    const yt = row("https://www.youtube-nocookie.com");
    expect(within(yt).getByRole("group", { name: "Allowed for https://www.youtube-nocookie.com" })).toBeInTheDocument();
    expect(chip(yt, "Video and embeds")).toHaveAttribute("aria-pressed", "true");
    expect(chip(yt, "Images, media, fonts")).toHaveAttribute("aria-pressed", "false");
    expect(chip(yt, "Styles and scripts")).toHaveAttribute("aria-pressed", "false");
    expect(yt).toHaveTextContent("Added by admin@example.com, 3d ago");
    expect(within(yt).getByRole("button", { name: "Remove https://www.youtube-nocookie.com" })).toBeInTheDocument();
  });

  it("falls back when who and when were not recorded", () => {
    renderCard();
    expect(row("https://images.example.com")).toHaveTextContent("Added by unknown");
  });

  it("says plainly when nothing is allowed", () => {
    renderCard([]);
    expect(screen.getByText("Nothing allowed. Spaces cannot load from outside this workbench.")).toBeInTheDocument();
  });

  it("explains that video and embeds play in the portal player, not in the Space", () => {
    renderCard([]);
    expect(
      screen.getByText("Video and embeds are played in the portal's own player when a Space asks for one. They never load inside the Space.")
    ).toBeInTheDocument();
  });

  it("shows Links as the fourth chip, after the others, with its helper line", () => {
    renderCard();
    const yt = row("https://www.youtube-nocookie.com");
    const names = within(yt).getAllByRole("button", { name: /^(?!Remove)/ }).map((b) => b.textContent);
    expect(names).toEqual(["Video and embeds", "Images, media, fonts", "Styles and scripts", "Links"]);
    expect(chip(yt, "Links")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("Links: sites a Space may open for viewers. A Space cannot open any other outside site.")).toBeInTheDocument();
  });

  it("states what is always blocked", () => {
    renderCard([]);
    expect(screen.getByText("Always blocked")).toBeInTheDocument();
    expect(screen.getByText(/never allowed/i)).toBeInTheDocument();
  });
});

describe("SpaceOriginsCard changes", () => {
  it("turning on a harmless use sends the full list with that one change, no confirm", async () => {
    renderCard();
    fireEvent.click(chip(row("https://www.youtube-nocookie.com"), "Images, media, fonts"));
    await waitFor(() =>
      expect(api.setAdminSpaceOrigins).toHaveBeenCalledWith([
        { origin: "https://www.youtube-nocookie.com", uses: ["embed", "media"] },
        { origin: "https://images.example.com", uses: ["media", "embed"] },
      ])
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it("turning on Links needs no confirm and keeps the use order", async () => {
    renderCard();
    fireEvent.click(chip(row("https://images.example.com"), "Links"));
    await waitFor(() =>
      expect(api.setAdminSpaceOrigins).toHaveBeenCalledWith([
        body(LIST)[0],
        { origin: "https://images.example.com", uses: ["embed", "media", "link"] },
      ])
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("turning a use off needs no confirm", async () => {
    renderCard();
    fireEvent.click(chip(row("https://images.example.com"), "Video and embeds"));
    await waitFor(() =>
      expect(api.setAdminSpaceOrigins).toHaveBeenCalledWith([
        body(LIST)[0],
        { origin: "https://images.example.com", uses: ["media"] },
      ])
    );
  });

  it("turning on Styles and scripts for an existing host confirms first, naming the host", async () => {
    renderCard();
    fireEvent.click(chip(row("https://www.youtube-nocookie.com"), "Styles and scripts"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("https://www.youtube-nocookie.com");
    expect(dialog).toHaveTextContent(/run code/i);
    expect(api.setAdminSpaceOrigins).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow styles and scripts" }));
    await waitFor(() =>
      expect(api.setAdminSpaceOrigins).toHaveBeenCalledWith([
        { origin: "https://www.youtube-nocookie.com", uses: ["embed", "code"] },
        body(LIST)[1],
      ])
    );
  });

  it("cancelling the confirm changes nothing", async () => {
    renderCard();
    fireEvent.click(chip(row("https://www.youtube-nocookie.com"), "Styles and scripts"));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(api.setAdminSpaceOrigins).not.toHaveBeenCalled();
    expect(chip(row("https://www.youtube-nocookie.com"), "Styles and scripts")).toHaveAttribute("aria-pressed", "false");
  });

  it("an enabled code chip is marked as higher risk", () => {
    renderCard([{ origin: "https://cdn.example.com/lib@1.2.3/", uses: ["code"], added_by: "a@example.com", added_at: NOW }]);
    expect(chip(row("https://cdn.example.com/lib@1.2.3/"), "Styles and scripts")).toHaveClass("is-risk", "is-on");
  });

  it("Remove confirms, then sends the list without the host", async () => {
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Remove https://images.example.com" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("https://images.example.com");
    expect(dialog).toHaveTextContent(/next load/i);
    expect(api.setAdminSpaceOrigins).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove host" }));
    await waitFor(() => expect(api.setAdminSpaceOrigins).toHaveBeenCalledWith([body(LIST)[0]]));
  });

  it("shows the server's message verbatim and keeps the list unchanged on failure", async () => {
    api.setAdminSpaceOrigins.mockRejectedValueOnce(new Error("origin must be https: nope"));
    renderCard();
    const yt = row("https://www.youtube-nocookie.com");
    fireEvent.click(chip(yt, "Images, media, fonts"));
    expect(await screen.findByRole("alert")).toHaveTextContent("origin must be https: nope");
    expect(chip(yt, "Images, media, fonts")).toHaveAttribute("aria-pressed", "false");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("disables every control while a save is pending", async () => {
    let done!: (v: SpaceOrigin[]) => void;
    api.setAdminSpaceOrigins.mockReturnValueOnce(new Promise((r) => (done = r)));
    renderCard();
    const yt = row("https://www.youtube-nocookie.com");
    fireEvent.click(chip(yt, "Images, media, fonts"));
    await waitFor(() => expect(chip(yt, "Video and embeds")).toBeDisabled());
    expect(screen.getByRole("button", { name: "Remove https://images.example.com" })).toBeDisabled();
    expect(screen.getByLabelText("Host to add")).toBeDisabled();
    done(LIST);
    await waitFor(() => expect(chip(yt, "Video and embeds")).toBeEnabled());
  });
});

describe("SpaceOriginsCard add form", () => {
  const add = (host: string) => {
    fireEvent.change(screen.getByLabelText("Host to add"), { target: { value: host } });
    fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  };

  it("labels the controls, defaults to Embeds, and disables Add until valid input", () => {
    renderCard([]);
    const group = screen.getByRole("group", { name: "Allowed for the new host" });
    expect(within(group).getByRole("button", { name: "Video and embeds" })).toHaveAttribute("aria-pressed", "true");
    const btn = screen.getByRole("button", { name: "Add host" });
    expect(btn).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Host to add"), { target: { value: "https://player.example.com" } });
    expect(btn).toBeEnabled();
    fireEvent.click(within(group).getByRole("button", { name: "Video and embeds" }));
    expect(btn).toBeDisabled();
  });

  it("adds a host with its uses, appended to the full list", async () => {
    renderCard();
    add("  https://player.example.com ");
    await waitFor(() =>
      expect(api.setAdminSpaceOrigins).toHaveBeenCalledWith([...body(LIST), { origin: "https://player.example.com", uses: ["embed"] }])
    );
    expect(screen.getByLabelText("Host to add")).toHaveValue("");
  });

  it("shows the higher-risk note when Styles and scripts is chosen, and confirms before adding", async () => {
    renderCard([]);
    expect(screen.queryByText("Higher risk")).not.toBeInTheDocument();
    const group = screen.getByRole("group", { name: "Allowed for the new host" });
    fireEvent.click(within(group).getByRole("button", { name: "Styles and scripts" }));
    expect(screen.getByText("Higher risk")).toBeInTheDocument();
    expect(screen.getByText(/vetted CDN, pinned to a versioned path/)).toBeInTheDocument();
    add("https://cdn.example.com/chart.js@4.4.1/");
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("https://cdn.example.com/chart.js@4.4.1/");
    expect(api.setAdminSpaceOrigins).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add host" }));
    await waitFor(() =>
      expect(api.setAdminSpaceOrigins).toHaveBeenCalledWith([{ origin: "https://cdn.example.com/chart.js@4.4.1/", uses: ["embed", "code"] }])
    );
  });

  it("adds a host for Links only, with no confirm", async () => {
    renderCard([]);
    const group = screen.getByRole("group", { name: "Allowed for the new host" });
    fireEvent.click(within(group).getByRole("button", { name: "Video and embeds" }));
    fireEvent.click(within(group).getByRole("button", { name: "Links" }));
    add("https://docs.example.com");
    await waitFor(() =>
      expect(api.setAdminSpaceOrigins).toHaveBeenCalledWith([{ origin: "https://docs.example.com", uses: ["link"] }])
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each([
    ["http://player.example.com", /https/i],
    ["player.example.com", /https/i],
    ["https://user:pw@player.example.com", /credentials/i],
    ["https://player.example.com/?a=1", /query or fragment/i],
    ["https://player.example.com/#x", /query or fragment/i],
    ["https://*.example.com", /wildcard/i],
    ["https://www.youtube-nocookie.com", /already/i],
  ])("rejects %s before sending", (host, message) => {
    renderCard();
    fireEvent.change(screen.getByLabelText("Host to add"), { target: { value: host } });
    fireEvent.click(screen.getByRole("button", { name: "Add host" }));
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(api.setAdminSpaceOrigins).not.toHaveBeenCalled();
  });

  it("shows the server's rejection under the form and keeps the typed host", async () => {
    api.setAdminSpaceOrigins.mockRejectedValueOnce(new Error("origin too long"));
    renderCard([]);
    add("https://player.example.com");
    expect(await screen.findByRole("alert")).toHaveTextContent("origin too long");
    expect(screen.getByLabelText("Host to add")).toHaveValue("https://player.example.com");
  });
});

describe("ConfigTab mount", () => {
  it("shows the card from the config query and refreshes after a save", async () => {
    api.fetchAdminConfig.mockResolvedValue({ integrations: [], browser_blocked_domains: [], browser_allowed_domains: [], space_origins: LIST });
    api.setAdminSpaceOrigins.mockResolvedValue(LIST);
    renderWithClient(<ConfigTab />);
    expect(await screen.findByText("Space trusted origins")).toBeInTheDocument();
    fireEvent.click(chip(row("https://www.youtube-nocookie.com"), "Images, media, fonts"));
    await waitFor(() => expect(api.fetchAdminConfig).toHaveBeenCalledTimes(2));
  });

  it("treats a missing list as empty", async () => {
    api.fetchAdminConfig.mockResolvedValue({ integrations: [], browser_blocked_domains: [], browser_allowed_domains: [] });
    renderWithClient(<ConfigTab />);
    expect(await screen.findByText(/Nothing allowed/)).toBeInTheDocument();
  });
});
