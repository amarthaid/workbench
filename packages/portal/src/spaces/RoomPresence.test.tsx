import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { RoomPresence, presenceSummary, loadRoomIdentity, saveRoomIdentity } from "./RoomPresence";
import type { Peer } from "./room-client";

const p = (conn: string, peer: string, name: string | null, owner = false): Peer => ({ conn, peer, name, owner, state: {}, v: 1 });

describe("presenceSummary", () => {
  it("lists each person once across tabs and rooms, marks self and owner, and takes the largest hidden count", () => {
    const byNs = new Map([
      ["*", { peers: [p("c1", "pa", "Ana"), p("c2", "pb", "Ben", true)], count: 1 }],
      ["doc1", { peers: [p("c3", "pb", "Ben", true), p("c4", "pc", "Cat")], count: 2 }],
    ]);
    expect(presenceSummary(byNs, "c1")).toEqual({
      people: [
        { peer: "pa", name: "Ana", owner: false, self: true },
        { peer: "pb", name: "Ben", owner: true, self: false },
        { peer: "pc", name: "Cat", owner: false, self: false },
      ],
      hidden: 2,
    });
  });

  it("is empty with no rooms", () => {
    expect(presenceSummary(new Map(), null)).toEqual({ people: [], hidden: 0 });
  });
});

describe("room identity storage", () => {
  it("remembers the choice per Space and the last name everywhere", () => {
    localStorage.clear();
    expect(loadRoomIdentity("s1")).toEqual({ visible: false, name: null });
    saveRoomIdentity("s1", { visible: true, name: "Ana" });
    expect(loadRoomIdentity("s1")).toEqual({ visible: true, name: "Ana" });
    expect(loadRoomIdentity("s2")).toEqual({ visible: false, name: "Ana" });
  });

  it("ignores a corrupt entry", () => {
    localStorage.setItem("awb_room:s3", "{not json");
    expect(loadRoomIdentity("s3").visible).toBe(false);
  });
});

describe("RoomPresence", () => {
  const summary = { people: [{ peer: "pb", name: "Ben <b>", owner: true, self: false }], hidden: 3 };

  it("shows people as text, says names are chosen by the viewer, and counts the hidden", () => {
    render(<RoomPresence summary={summary} identity={{ visible: false, name: null }} onChange={vi.fn()} />);
    const ben = screen.getByTitle("Ben <b> (name chosen by this viewer), owner");
    expect(ben.textContent).toBe("B");
    expect(screen.getByText("+3 watching")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hidden" })).toBeTruthy();
  });

  it("turning visible asks for a name first, then reports it", () => {
    const onChange = vi.fn();
    render(<RoomPresence summary={summary} identity={{ visible: false, name: "Ana" }} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Hidden" }));
    const input = screen.getByLabelText("Name others see") as HTMLInputElement;
    expect(input.value).toBe("Ana");
    fireEvent.change(input, { target: { value: "  Ana B  " } });
    fireEvent.click(screen.getByRole("button", { name: "Join" }));
    expect(onChange).toHaveBeenCalledWith({ visible: true, name: "Ana B" });
  });

  it("refuses an empty name", () => {
    const onChange = vi.fn();
    render(<RoomPresence summary={summary} identity={{ visible: false, name: null }} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Hidden" }));
    fireEvent.click(screen.getByRole("button", { name: "Join" }));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("when visible, one click hides", () => {
    const onChange = vi.fn();
    render(<RoomPresence summary={summary} identity={{ visible: true, name: "Ana" }} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Visible as Ana" }));
    expect(onChange).toHaveBeenCalledWith({ visible: false, name: "Ana" });
  });
});
