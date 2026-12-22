import { useState, type FormEvent } from "react";
import type { Peer } from "./room-client";

// The portal's own view of who is in a Space's rooms, drawn in the shell bar
// from the same data the page gets. It is here so the page is not the only
// thing showing who is present, and so the Visible switch is something the
// page cannot flip. Names are chosen by each viewer, so they are always shown
// as text and labelled as chosen. See docs/superpowers/specs/2026-12-22-space-rooms-design.md.

export interface RoomIdentity {
  visible: boolean;
  name: string | null;
}

export interface PresencePerson {
  peer: string;
  name: string | null;
  owner: boolean;
  self: boolean;
}

export interface PresenceSummary {
  people: PresencePerson[];
  hidden: number;
}

/** One entry per person across tabs and namespaces; hidden is the largest room count (rooms overlap). */
export function presenceSummary(byNs: Map<string, { peers: Peer[]; count: number }>, ownConn: string | null): PresenceSummary {
  const people = new Map<string, PresencePerson>();
  let hidden = 0;
  for (const { peers, count } of byNs.values()) {
    hidden = Math.max(hidden, count);
    for (const p of peers) {
      const prev = people.get(p.peer);
      const self = p.conn === ownConn || prev?.self === true;
      people.set(p.peer, { peer: p.peer, name: p.name ?? prev?.name ?? null, owner: p.owner || prev?.owner === true, self });
    }
  }
  return { people: [...people.values()], hidden };
}

const KEY = (space: string) => `awb_room:${space}`;
const LAST_NAME = "awb_room_name";
export const ROOM_NAME_MAX = 32;

/** The viewer's choice for this Space, remembered in this browser only. Hidden unless they chose otherwise. */
export function loadRoomIdentity(space: string): RoomIdentity {
  let last: string | null = null;
  try {
    last = localStorage.getItem(LAST_NAME);
    const raw = localStorage.getItem(KEY(space));
    if (raw) {
      const v = JSON.parse(raw) as unknown;
      if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        return { visible: o.visible === true, name: typeof o.name === "string" ? o.name : last };
      }
    }
  } catch {
    // Storage off or a corrupt entry: hidden, which is the safe default.
  }
  return { visible: false, name: last };
}

export function saveRoomIdentity(space: string, id: RoomIdentity): void {
  try {
    localStorage.setItem(KEY(space), JSON.stringify(id));
    if (id.name) localStorage.setItem(LAST_NAME, id.name);
  } catch {
    // Not remembered; the choice still applies to this open.
  }
}

function label(p: PresencePerson): string {
  const name = p.name ?? "Someone";
  return `${name}${p.self ? " (you)" : " (name chosen by this viewer)"}${p.owner ? ", owner" : ""}`;
}

export function RoomPresence(props: {
  summary: PresenceSummary;
  identity: RoomIdentity;
  onChange(next: RoomIdentity): void;
  unavailable?: string | null;
}) {
  const { summary, identity, onChange } = props;
  const [asking, setAsking] = useState(false);
  const [draft, setDraft] = useState(identity.name ?? "");

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const name = draft.trim().slice(0, ROOM_NAME_MAX);
    if (!name) return;
    setAsking(false);
    onChange({ visible: true, name });
  };

  if (props.unavailable) {
    return <span className="room-presence-off" title={props.unavailable}>Live presence off</span>;
  }

  return (
    <div className="room-presence">
      <div className="room-presence-people" aria-label="People here now">
        {summary.people.map((p) => (
          <span key={p.peer} className={`room-avatar${p.self ? " room-avatar-self" : ""}${p.owner ? " room-avatar-owner" : ""}`} title={label(p)}>
            {(p.name ?? "?").trim().charAt(0).toUpperCase() || "?"}
          </span>
        ))}
        {summary.hidden > 0 && <span className="room-presence-hidden">+{summary.hidden} watching</span>}
      </div>
      {asking ? (
        <form className="room-presence-form" onSubmit={submit}>
          <input
            aria-label="Name others see"
            value={draft}
            maxLength={ROOM_NAME_MAX}
            onChange={(e) => setDraft(e.target.value)}
            autoFocus
          />
          <button type="submit" className="room-presence-btn">Join</button>
          <button type="button" className="room-presence-btn" onClick={() => setAsking(false)}>Cancel</button>
        </form>
      ) : (
        <button
          type="button"
          className={`room-presence-btn${identity.visible ? " room-presence-on" : ""}`}
          aria-pressed={identity.visible}
          title={identity.visible ? "Others here see your name, cursor and what this Space shares. Click to hide." : "Others here only count you. Click to show your name."}
          onClick={() => {
            if (identity.visible) onChange({ visible: false, name: identity.name });
            else {
              setDraft(identity.name ?? "");
              setAsking(true);
            }
          }}
        >
          {identity.visible ? `Visible as ${identity.name ?? ""}` : "Hidden"}
        </button>
      )}
    </div>
  );
}
