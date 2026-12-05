import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ActionPreview } from "./ActionPreview";
import { SpaceApiError, previewSpaceAction, type SpaceAction } from "../spaces-api";

vi.mock("../spaces-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../spaces-api")>()),
  previewSpaceAction: vi.fn(),
}));

const action: SpaceAction = {
  name: "my_orders",
  tool: "sheets_read",
  integration: "sheets",
  integrationName: "Sheets",
  effect: "read",
  flags: [],
  params: {
    status: { type: "enum", values: ["open", "closed"], optional: true },
    limit: { type: "integer", min: 1, max: 50, optional: true },
    mine: { type: "boolean", optional: true },
    note: { type: "string", maxLength: 20, optional: true },
  },
};

const viewer = { email: "qa@example.com", groups: ["idp:sales"], attrs: { region: "eu" } };

beforeEach(() => {
  vi.mocked(previewSpaceAction).mockReset();
});

describe("ActionPreview", () => {
  it("generates an input per param from its definition", () => {
    render(<ActionPreview spaceName="acme" action={action} />);
    expect(screen.getByPlaceholderText("dev@example.com")).toBeInTheDocument();
    expect(screen.getByLabelText("status for my_orders").tagName).toBe("SELECT");
    expect(screen.getByLabelText("status for my_orders")).toHaveClass("ui-select");
    expect(screen.getByLabelText("limit for my_orders")).toHaveAttribute("type", "number");
    expect(screen.getByLabelText("mine for my_orders")).toHaveAttribute("type", "checkbox");
    expect(screen.getByLabelText("note for my_orders")).toHaveAttribute("type", "text");
  });

  it("keeps Run off until there is an email, then sends typed params", async () => {
    vi.mocked(previewSpaceAction).mockResolvedValue({ outcome: { ok: true, body: { rows: [] } }, viewer });
    render(<ActionPreview spaceName="acme" action={action} />);
    const run = screen.getByRole("button", { name: "Run" });
    expect(run).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText("dev@example.com"), { target: { value: "qa@example.com" } });
    fireEvent.change(screen.getByLabelText("status for my_orders"), { target: { value: "open" } });
    fireEvent.change(screen.getByLabelText("limit for my_orders"), { target: { value: "5" } });
    fireEvent.click(screen.getByLabelText("mine for my_orders"));
    fireEvent.click(run);
    await waitFor(() =>
      expect(previewSpaceAction).toHaveBeenCalledWith("acme", {
        action: "my_orders",
        params: { status: "open", limit: 5, mine: true },
        as: "qa@example.com",
      })
    );
  });

  async function runWith(result: Awaited<ReturnType<typeof previewSpaceAction>>) {
    vi.mocked(previewSpaceAction).mockResolvedValue(result);
    render(<ActionPreview spaceName="acme" action={action} />);
    fireEvent.change(screen.getByPlaceholderText("dev@example.com"), { target: { value: "qa@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await screen.findByText("Email");
  }

  it("shows the identity used, the counts and the rows", async () => {
    await runWith({
      outcome: { ok: true, body: { rows: [{ order_id: "1", total: 10 }, { order_id: "2", total: 20 }] } },
      stats: { scanned: 40, returned: 2 },
      viewer,
    });
    expect(screen.getByText("qa@example.com")).toBeInTheDocument();
    expect(screen.getByText("idp:sales")).toBeInTheDocument();
    expect(screen.getByText("region: eu")).toBeInTheDocument();
    expect(screen.getByText("2 of 40 rows")).toBeInTheDocument();
    const table = screen.getByRole("region", { name: "Preview rows" });
    expect(within(table).getByText("order_id")).toBeInTheDocument();
    expect(within(table).getByText("20")).toBeInTheDocument();
    expect(table).toHaveClass("wb-scroll");
  });

  it("shows only the first 20 rows", async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({ n: `row-${i}` }));
    await runWith({ outcome: { ok: true, body: { rows } }, viewer });
    expect(screen.getByText("row-19")).toBeInTheDocument();
    expect(screen.queryByText("row-20")).toBeNull();
    expect(screen.getByText("Showing the first 20 of 25 rows.")).toBeInTheDocument();
  });

  it("shows a picked result", async () => {
    await runWith({ outcome: { ok: true, body: { result: { ts: "2026-12-05" } } }, viewer });
    expect(screen.getByRole("table", { name: "Preview result" })).toHaveTextContent("2026-12-05");
  });

  it("shows the error code and message when the action failed", async () => {
    await runWith({ outcome: { ok: false, code: "INVALID_PARAMS", message: "limit is too large", param: "limit" }, viewer });
    expect(screen.getByRole("alert")).toHaveTextContent("INVALID_PARAMS limit is too large (parameter limit)");
  });

  it("the Differs badge follows the server's `matches`, not a string comparison", async () => {
    await runWith({
      outcome: { ok: true, body: { rows: [] } },
      compared: [
        // Different text, but the typed email comparison matched: no badge.
        { field: "email", row_value: "Dev@Example.com ", viewer_value: "dev@example.com", matches: true },
        // Same text, but the server says it did not match: badge.
        { field: "region", row_value: "eu", viewer_value: "eu", matches: false },
      ],
      viewer,
    });
    const rows = within(screen.getByRole("table", { name: "Compared values" })).getAllByRole("row");
    expect(rows[1]).not.toHaveTextContent("Differs");
    expect(rows[2]).toHaveTextContent("Differs");
  });

  it("shows identity fields only as returned: no Groups line when the server sent none", async () => {
    await runWith({ outcome: { ok: true, body: { rows: [] } }, viewer: { email: "qa@example.com", attrs: {} } });
    expect(screen.getByText("Email")).toBeInTheDocument();
    expect(screen.queryByText("Groups")).toBeNull();
    expect(screen.queryByText("Attributes")).toBeNull();
  });

  it("lists compared values and marks a mismatch", async () => {
    await runWith({
      outcome: { ok: true, body: { rows: [] } },
      compared: [
        { field: "owner_email", row_value: "Dev Person", viewer_value: "qa@example.com", matches: false },
        { field: "region", row_value: "eu", viewer_value: "eu", matches: true },
      ],
      viewer,
    });
    const table = screen.getByRole("table", { name: "Compared values" });
    const rows = within(table).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("Dev Person");
    expect(rows[1]).toHaveTextContent("qa@example.com");
    expect(rows[1]).toHaveTextContent("Differs");
    expect(rows[2]).not.toHaveTextContent("Differs");
  });

  it("explains an unknown user", async () => {
    vi.mocked(previewSpaceAction).mockImplementation(async () => {
      throw new SpaceApiError(404, { code: "USER_NOT_FOUND", message: "x" });
    });
    render(<ActionPreview spaceName="acme" action={action} />);
    fireEvent.change(screen.getByPlaceholderText("dev@example.com"), { target: { value: "nobody@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No one with that email can open this Space.");
  });
});
