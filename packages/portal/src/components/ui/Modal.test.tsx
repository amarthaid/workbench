import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Modal } from "./Modal";

describe("Modal", () => {
  it("renders nothing when closed", () => {
    render(<Modal open={false} onClose={vi.fn()}>Body</Modal>);
    expect(screen.queryByText("Body")).not.toBeInTheDocument();
  });

  it("renders title, body, and footer when open", () => {
    render(
      <Modal open onClose={vi.fn()} title="Connect" footer={<button>Go</button>}>
        Body text
      </Modal>
    );
    expect(screen.getByText("Connect")).toBeInTheDocument();
    expect(screen.getByText("Body text")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Go" })).toBeInTheDocument();
  });

  it("calls onClose on Escape", () => {
    const onClose = vi.fn();
    render(<Modal open onClose={onClose}>Body</Modal>);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("traps Tab inside the panel: Tab on the last control wraps to the first, Shift+Tab on the first to the last", () => {
    render(
      <>
        <button>Outside</button>
        <Modal open onClose={vi.fn()} title="Trap" footer={<button>Save</button>}>
          <input aria-label="Name" />
          <button disabled>Off</button>
        </Modal>
      </>
    );
    const close = screen.getByRole("button", { name: "Close" });
    const save = screen.getByRole("button", { name: "Save" });
    save.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(save);
    // Focus that escaped the panel is pulled back in on the next Tab.
    screen.getByRole("button", { name: "Outside" }).focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(close);
  });

  it("leaves Tab alone in the middle of the panel", () => {
    render(
      <Modal open onClose={vi.fn()} title="Trap" footer={<button>Save</button>}>
        <input aria-label="Name" />
      </Modal>
    );
    const input = screen.getByLabelText("Name");
    input.focus();
    const ev = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    document.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
  });

  it("only the top modal traps Tab when two are open", () => {
    render(
      <>
        <Modal open onClose={vi.fn()} title="Under" footer={<button>Under save</button>}>
          <span />
        </Modal>
        <Modal open onClose={vi.fn()} title="Over" footer={<button>Over save</button>}>
          <input aria-label="Over name" />
        </Modal>
      </>
    );
    // Mid-panel in the top dialog: the one underneath must not pull focus to itself.
    const input = screen.getByLabelText("Over name");
    input.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(input);
  });

  it("calls onClose on backdrop click but not on content click", () => {
    const onClose = vi.fn();
    render(<Modal open onClose={onClose}>Body text</Modal>);
    fireEvent.click(screen.getByText("Body text"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("presentation"));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps focus where the user put it when the parent re-renders with a new onClose", () => {
    // The vault "Add secret" form lost focus after every keystroke: the page
    // re-rendered on each change, handed Modal a freshly created onClose, and
    // the open-effect re-ran and re-focused the panel. A re-render is not an
    // open.
    function Harness({ tick }: { tick: number }) {
      return (
        <Modal open onClose={() => undefined} title={`t${tick}`}>
          <input aria-label="Name" />
        </Modal>
      );
    }
    const { rerender } = render(<Harness tick={0} />);
    const input = screen.getByLabelText("Name");
    input.focus();
    expect(document.activeElement).toBe(input);
    rerender(<Harness tick={1} />);
    expect(document.activeElement).toBe(input);
  });

  it("uses the latest onClose without re-running the open effect", () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(<Modal open onClose={first}>Body</Modal>);
    rerender(<Modal open onClose={second}>Body</Modal>);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
  });

  it("moves focus into the content panel on open", () => {
    render(<Modal open onClose={vi.fn()}>Body</Modal>);
    expect(document.activeElement).toHaveClass("ui-modal");
  });

  it("returns focus to the trigger on close", () => {
    // Matters for a dialog the page outlives — a delete confirmation that is
    // cancelled must not strand a keyboard user on document.body.
    function Harness({ open }: { open: boolean }) {
      return (
        <>
          <button type="button">Delete</button>
          <Modal open={open} onClose={vi.fn()}>Body</Modal>
        </>
      );
    }
    const { rerender } = render(<Harness open={false} />);
    const trigger = screen.getByRole("button", { name: "Delete" });
    trigger.focus();

    rerender(<Harness open />);
    expect(document.activeElement).toHaveClass("ui-modal");

    rerender(<Harness open={false} />);
    expect(document.activeElement).toBe(trigger);
  });

  it("does not throw when the trigger is gone by close time", () => {
    function Harness({ open }: { open: boolean }) {
      return (
        <>
          {open && <button type="button">Transient</button>}
          <Modal open={open} onClose={vi.fn()}>Body</Modal>
        </>
      );
    }
    const { rerender } = render(<Harness open />);
    expect(() => rerender(<Harness open={false} />)).not.toThrow();
  });

  it("names the dialog by its title", () => {
    render(<Modal open onClose={vi.fn()} title="Connect">Body</Modal>);
    expect(screen.getByRole("dialog", { name: "Connect" })).toBeInTheDocument();
  });

  it("names a hero dialog with ariaLabel, and an ariaLabel wins when there is no title", () => {
    render(
      <Modal open onClose={vi.fn()} hero={<h2>Release desk</h2>} ariaLabel="Release desk">
        Body
      </Modal>
    );
    expect(screen.getByRole("dialog", { name: "Release desk" })).toBeInTheDocument();
  });

  it("gives two titled dialogs different title ids", () => {
    render(
      <>
        <Modal open onClose={vi.fn()} title="One">a</Modal>
        <Modal open onClose={vi.fn()} title="Two">b</Modal>
      </>
    );
    expect(screen.getByRole("dialog", { name: "One" })).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Two" })).toBeInTheDocument();
  });
});
