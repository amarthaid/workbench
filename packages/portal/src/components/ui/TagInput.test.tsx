import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { TagInput } from "./TagInput";

function Harness({ initial = [], onChange }: { initial?: string[]; onChange?: (v: string[]) => void }) {
  const [v, setV] = useState(initial);
  return (
    <TagInput
      label="Groups"
      prefix="wb:"
      value={v}
      onChange={(n) => {
        setV(n);
        onChange?.(n);
      }}
    />
  );
}

describe("TagInput", () => {
  it("adds a tag on Enter and shows the prefix", () => {
    render(<Harness />);
    const input = screen.getByLabelText("Groups");
    fireEvent.change(input, { target: { value: "sales" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("sales")).toBeInTheDocument();
    expect(screen.getByText("wb:")).toBeInTheDocument();
  });

  it("splits on a comma and drops duplicates", () => {
    const onChange = vi.fn();
    render(<Harness initial={["sales"]} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText("Groups"), { target: { value: "sales, ops," } });
    expect(onChange).toHaveBeenLastCalledWith(["sales", "ops"]);
  });

  it("adds the typed text when the field loses focus", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const input = screen.getByLabelText("Groups");
    fireEvent.change(input, { target: { value: "ops" } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenLastCalledWith(["ops"]);
  });

  it("removes a tag with its x and the last one with Backspace", () => {
    const onChange = vi.fn();
    render(<Harness initial={["a", "b"]} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove a" }));
    expect(onChange).toHaveBeenLastCalledWith(["b"]);
    fireEvent.keyDown(screen.getByLabelText("Groups"), { key: "Backspace" });
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});
