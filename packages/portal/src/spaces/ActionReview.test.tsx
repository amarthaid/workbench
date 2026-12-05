import { describe, it, expect } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { ActionReview, ORG_DATA_NOTE } from "./ActionReview";
import type { SpaceAction } from "../spaces-api";

const ordersDef = {
  description: "Orders that belong to you",
  params: { status: { type: "enum", values: ["open", "closed"], optional: true } },
  when: { left: { $viewer: "groups" }, op: "contains", right: "idp:sales" },
  steps: [{ tool: "sheets_read", args: { spreadsheetId: "1AbC" } }],
  scope: "result",
  result: {
    select: ["order_id", "status"],
    where: { all: [{ left: { $field: "owner_email" }, op: "eq", right: { $viewer: "email" } }] },
  },
};

const issuesDef = {
  steps: [
    {
      tool: "jira_search",
      args: { jql: { $template: "assignee = {{who}}", slots: { who: { from: { $viewer: "attrs.jira_account_id" }, quote: "double" } } } },
    },
  ],
  scope: "query",
  result: { select: ["key"] },
};

const base = { integration: "sheets", integrationName: "Sheets", approval: null } as const;
const actions: SpaceAction[] = [
  { ...base, name: "my_orders", description: "Orders that belong to you", tool: "sheets_read", effect: "read", flags: [], definition: ordersDef, params: ordersDef.params },
  { ...base, name: "my_issues", tool: "jira_search", integration: "jira", integrationName: "Jira", effect: "read", flags: ["no_when"], definition: issuesDef },
  { ...base, name: "everyone", tool: "sheets_read", effect: "read", flags: ["no_when", "all_viewers"], definition: { steps: [{ tool: "sheets_read", args: {} }], scope: "all_viewers", result: { pick: { total: "total" } } } },
  { ...base, name: "add_order", tool: "sheets_append", effect: "write", flags: ["write_without_fail_if", "free_text"], definition: { steps: [{ tool: "sheets_append", args: {} }] } },
];

const card = (name: string) => screen.getByRole("article", { name: `Action ${name}` });

describe("ActionReview", () => {
  it("shows name, description, effect, tool and integration", () => {
    render(<ActionReview spaceName="acme" actions={actions} />);
    const c = within(card("my_orders"));
    expect(c.getByText("Orders that belong to you")).toBeInTheDocument();
    expect(c.getByText("Reads")).toBeInTheDocument();
    expect(card("my_orders")).toHaveTextContent("Runs sheets_read on Sheets");
    expect(within(card("add_order")).getByText("Writes")).toBeInTheDocument();
  });

  it("renders who can call it in words, and any viewer when there is no condition", () => {
    render(<ActionReview spaceName="acme" actions={actions} />);
    expect(card("my_orders")).toHaveTextContent("Who can call it");
    expect(card("my_orders")).toHaveTextContent("Viewers in group idp:sales");
    expect(card("my_issues")).toHaveTextContent("Any viewer");
  });

  it("states each scope kind", () => {
    render(<ActionReview spaceName="acme" actions={actions} />);
    expect(card("my_orders")).toHaveTextContent("Each viewer gets only rows where owner_email matches their email");
    expect(card("my_issues")).toHaveTextContent("Restricted by the query: the viewer's jira_account_id fills who");
    const strong = within(card("everyone")).getByText("Every viewer who can call it gets the same data");
    expect(strong.tagName).toBe("STRONG");
    expect(card("add_order")).not.toHaveTextContent("Scope");
  });

  it("highlights the slot markers inside the query template", () => {
    render(<ActionReview spaceName="acme" actions={actions} />);
    const mark = within(card("my_issues")).getByText("{{who}}");
    expect(mark.tagName).toBe("MARK");
    expect(mark).toHaveClass("space-slot");
  });

  it("lists what the page controls and what comes back, or Nothing", () => {
    render(<ActionReview spaceName="acme" actions={actions} />);
    expect(card("my_orders")).toHaveTextContent("status enum, optional, one of open, closed");
    expect(within(card("my_orders")).getByText("order_id")).toBeInTheDocument();
    expect(within(card("everyone")).getByText("total")).toBeInTheDocument();
    const lines = within(card("add_order")).getAllByText("Nothing");
    expect(lines).toHaveLength(2);
  });

  it("writes the flags as plain notes", () => {
    render(<ActionReview spaceName="acme" actions={actions} />);
    expect(card("add_order")).toHaveTextContent("No error check declared. A failed write could look like success.");
    expect(card("add_order")).toHaveTextContent("Accepts free text from the viewer.");
  });

  it("notes that viewers control part of a query (param_in_query)", () => {
    const withFlag = actions.map((a) => (a.name === "my_issues" ? { ...a, flags: [...a.flags, "param_in_query" as const] } : a));
    render(<ActionReview spaceName="acme" actions={withFlag} />);
    expect(card("my_issues")).toHaveTextContent("Viewers also control part of this query. Check that no value widens it.");
    expect(card("add_order")).not.toHaveTextContent("Viewers also control part of this query.");
  });

  it("says why an action could not be checked, in words", () => {
    render(
      <ActionReview
        spaceName="acme"
        actions={actions}
        unchecked={[
          { action: "my_issues", reason: "UPSTREAM_ERROR" },
          { action: "my_orders", reason: "returns a single result, not rows" },
          { action: "everyone", reason: "ACCOUNT_REQUIRED" },
        ]}
      />
    );
    expect(card("my_issues")).toHaveTextContent("Could not be checked (the integration returned an error)");
    expect(card("my_orders")).toHaveTextContent("Could not be checked (it returns a single result)");
    expect(card("everyone")).toHaveTextContent("Could not be checked (choose a default account)");
    expect(card("add_order")).not.toHaveTextContent("Could not be checked");
  });

  it("opens the full definition below the card, as a scroll block", () => {
    render(<ActionReview spaceName="acme" actions={actions} />);
    const c = within(card("my_orders"));
    expect(c.queryByLabelText("Definition of my_orders")).toBeNull();
    const toggle = c.getByRole("button", { name: "Show full definition" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    const block = c.getByLabelText("Definition of my_orders");
    expect(block.tagName).toBe("PRE");
    expect(block).toHaveClass("wb-scroll");
    expect(block.textContent).toContain('"scope": "result"');
    expect(block.textContent).toContain('\n  "steps"');
    expect(c.getByRole("button", { name: "Hide full definition" })).toHaveAttribute("aria-expanded", "true");
  });

  it("offers a preview only on read actions", () => {
    render(<ActionReview spaceName="acme" actions={actions} />);
    expect(within(card("my_orders")).getByRole("group", { name: "Preview my_orders as a viewer" })).toBeInTheDocument();
    expect(within(card("add_order")).queryByRole("group")).toBeNull();
  });

  it("marks canary failures on the failing action only", () => {
    render(<ActionReview spaceName="acme" actions={actions} failures={[{ action: "my_issues", rows: 3 }]} />);
    expect(card("my_issues")).toHaveTextContent(
      "Returned 3 rows for a viewer who does not exist. Its query does not restrict rows to the viewer."
    );
    expect(card("my_orders")).not.toHaveTextContent("Returned");
  });

  it("ends with the data-editing note", () => {
    render(<ActionReview spaceName="acme" actions={actions} />);
    expect(screen.getByText(ORG_DATA_NOTE)).toBeInTheDocument();
  });
});
