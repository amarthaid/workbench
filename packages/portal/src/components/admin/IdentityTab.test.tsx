import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithClient } from "../../test-utils";
import IdentityTab from "./IdentityTab";
import { AdminIdentityError } from "../../api";

const api = vi.hoisted(() => ({
  listIdentityAttributes: vi.fn(),
  putIdentityAttribute: vi.fn(),
  deleteIdentityAttribute: vi.fn(),
}));
vi.mock("../../api", async (orig) => ({ ...(await orig<typeof import("../../api")>()), ...api }));

const DEPT = { key: "department", label: "Department", type: "string", allowed_values: null, idp_claim: "dept_claim", created_by: "me", created_at: 1 };
const REGION = { key: "region", label: "Region", type: "string[]", allowed_values: ["eu", "us"], idp_claim: null, created_by: "me", created_at: 1 };

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.listIdentityAttributes.mockResolvedValue({ attributes: [DEPT, REGION] });
  api.putIdentityAttribute.mockResolvedValue({ attribute: DEPT });
  api.deleteIdentityAttribute.mockResolvedValue({ ok: true });
});

describe("IdentityTab", () => {
  it("lists the declared attributes", async () => {
    renderWithClient(<IdentityTab />);
    const row = (await screen.findByText("department")).closest("tr")!;
    expect(row).toHaveTextContent("Department");
    expect(row).toHaveTextContent("Text");
    expect(row).toHaveTextContent("Any");
    const region = screen.getByText("region").closest("tr")!;
    expect(region).toHaveTextContent("List");
    expect(region).toHaveTextContent("eu");
    expect(region).toHaveTextContent("Admin only");
  });

  it("shows an empty state", async () => {
    api.listIdentityAttributes.mockResolvedValue({ attributes: [] });
    renderWithClient(<IdentityTab />);
    expect(await screen.findByText("No attributes are declared yet.")).toBeInTheDocument();
  });

  it("adds an attribute with its allowed values and claim", async () => {
    renderWithClient(<IdentityTab />);
    await screen.findByText("department");
    fireEvent.click(screen.getByRole("button", { name: "Add attribute" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Key"), { target: { value: "cost_center" } });
    fireEvent.change(within(dialog).getByLabelText("Label"), { target: { value: "Cost center" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "List" }));
    const allowed = within(dialog).getByLabelText("Allowed values");
    fireEvent.change(allowed, { target: { value: "a1" } });
    fireEvent.keyDown(allowed, { key: "Enter" });
    fireEvent.change(within(dialog).getByLabelText("Provider claim"), { target: { value: "org.cost" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.putIdentityAttribute).toHaveBeenCalledWith("cost_center", {
        label: "Cost center",
        type: "string[]",
        allowed_values: ["a1"],
        idp_claim: "org.cost",
      })
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(api.listIdentityAttributes).toHaveBeenCalledTimes(2));
  });

  it("editing locks the key and sends null for empty optional fields", async () => {
    renderWithClient(<IdentityTab />);
    await screen.findByText("department");
    fireEvent.click(screen.getByRole("button", { name: "Edit department" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Key")).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Provider claim"), { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.putIdentityAttribute).toHaveBeenCalledWith("department", {
        label: "Department",
        type: "string",
        allowed_values: null,
        idp_claim: null,
      })
    );
  });

  it("shows a field error from the server under the field", async () => {
    api.putIdentityAttribute.mockRejectedValue(new AdminIdentityError(400, { error: "invalid_key" }));
    renderWithClient(<IdentityTab />);
    await screen.findByText("department");
    fireEvent.click(screen.getByRole("button", { name: "Add attribute" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Key"), { target: { value: "Bad Key" } });
    fireEvent.change(within(dialog).getByLabelText("Label"), { target: { value: "Bad" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("The key must start with a lowercase letter");
    expect(alert.closest("label")).toContainElement(within(dialog).getByLabelText("Key"));
  });

  it("explains that the type is locked on a 409", async () => {
    api.putIdentityAttribute.mockRejectedValue(new AdminIdentityError(409, { error: "ATTRIBUTE_TYPE_LOCKED" }));
    renderWithClient(<IdentityTab />);
    await screen.findByText("department");
    fireEvent.click(screen.getByRole("button", { name: "Edit department" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "List" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "The type cannot change while any user has a value for this attribute."
    );
  });

  it("delete asks first, then deletes and refreshes", async () => {
    renderWithClient(<IdentityTab />);
    await screen.findByText("department");
    fireEvent.click(screen.getByRole("button", { name: "Delete department" }));
    const dialog = await screen.findByRole("dialog");
    expect(api.deleteIdentityAttribute).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(api.deleteIdentityAttribute).toHaveBeenCalledWith("department"));
    await waitFor(() => expect(api.listIdentityAttributes).toHaveBeenCalledTimes(2));
  });

  it("lists the Spaces that still use an attribute when delete is refused", async () => {
    api.deleteIdentityAttribute.mockRejectedValue(new AdminIdentityError(409, { error: "ATTRIBUTE_IN_USE", spaces: ["orders", "acme-board"] }));
    renderWithClient(<IdentityTab />);
    await screen.findByText("department");
    fireEvent.click(screen.getByRole("button", { name: "Delete department" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    const list = await within(dialog).findByRole("list", { name: "Spaces using this attribute" });
    expect(within(list).getByText("orders")).toBeInTheDocument();
    expect(within(list).getByText("acme-board")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Delete" })).toBeDisabled();
  });
});
