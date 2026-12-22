// The operations a tab sends in one POST: join, leave, presence, send and
// visibility. Each is checked for size and shape, stamped with the identity in
// the conn record (anything the client puts in `from` is never read), and
// published on the bus. Spec: docs/superpowers/specs/2026-12-22-space-rooms-design.md.
import { roomJoinsTotal } from "../../telemetry/metrics";
import { fromOf, type ConnRecord, type RoomHub } from "./hub";
import {
  MESSAGE_MAX_BYTES,
  PRESENCE_MAX_BYTES,
  RoomError,
  checkDisplayName,
  checkJson,
  checkNamespace,
  dedupeName,
  mergePresence,
  roomKey,
} from "./protocol";

export const MAX_OPS = 32;
export const MAX_BODY_BYTES = 48 * 1024;
export const ROOMS_PER_CONN = 4;
export const CONNS_PER_ROOM = 50;
export const CONNS_PER_PERSON = 5;
export const SENDS_PER_SECOND = 10;

export interface Peer {
  conn: string;
  peer: string;
  name: string | null;
  owner: boolean;
  state: Record<string, unknown>;
  v: number;
}

export type OpResult = ({ ok: true } & Record<string, unknown>) | { ok: false; code: string; message: string; retryAfterMs?: number };

function peerOf(rec: ConnRecord, conn: string, ns: string): Peer {
  return { conn, peer: rec.peer, name: rec.vis ? rec.name : null, owner: rec.owner, state: rec.vis ? (rec.st[ns] ?? {}) : {}, v: rec.v };
}

/** What the presence store keeps per member. `ns` rides along so a prune can announce the leave; hidden members are only counted. */
function memberJson(rec: ConnRecord, conn: string, ns: string): string {
  return rec.vis ? JSON.stringify({ ...peerOf(rec, conn, ns), ns }) : JSON.stringify({ h: 1, peer: rec.peer, ns });
}

interface ParsedMember {
  conn: string;
  hidden: boolean;
  peer: string;
  name: string | null;
  json: Record<string, unknown>;
}

function parseMember(conn: string, json: string): ParsedMember | null {
  try {
    const v = JSON.parse(json) as Record<string, unknown>;
    return { conn, hidden: v.h === 1, peer: typeof v.peer === "string" ? v.peer : "", name: typeof v.name === "string" ? v.name : null, json: v };
  } catch {
    return null;
  }
}

export class OpContext {
  constructor(
    readonly hub: RoomHub,
    readonly rec: ConnRecord,
    readonly conn: string,
    readonly now: number
  ) {}

  private async members(key: string): Promise<ParsedMember[]> {
    const list = await this.hub.bus.members(key, this.now - this.hub.t.staleMs);
    return list.map((m) => parseMember(m.conn, m.json)).filter((m): m is ParsedMember => m !== null && m.conn !== this.conn);
  }

  private async emit(ns: string, t: "presence" | "msg" | "leave", extra: Record<string, unknown> = {}): Promise<number> {
    const key = this.rec.rooms[ns];
    this.rec.seq += 1;
    await this.hub.publish(key, this.conn, { ns, t, from: fromOf(this.rec, this.conn), seq: this.rec.seq, v: this.rec.v, ts: this.now, ...extra });
    return this.rec.seq;
  }

  private joined(op: { ns?: unknown }): { ns: string; key: string } {
    const ns = checkNamespace(op.ns);
    const key = this.rec.rooms[ns];
    if (!key) throw new RoomError("INVALID_DATA", "Join the room first.");
    return { ns, key };
  }

  /** Names other people show in any room this conn is in, for numbering a duplicate. */
  private async takenNames(): Promise<Set<string>> {
    const taken = new Set<string>();
    for (const key of Object.values(this.rec.rooms)) {
      for (const m of await this.members(key)) if (!m.hidden && m.peer !== this.rec.peer && m.name) taken.add(m.name);
    }
    return taken;
  }

  async run(op: unknown): Promise<OpResult> {
    if (!op || typeof op !== "object" || Array.isArray(op)) throw new RoomError("INVALID_DATA", "Each op is an object.");
    const o = op as Record<string, unknown>;
    switch (o.op) {
      case "join":
        return this.join(o);
      case "leave":
        return this.leave(o);
      case "presence":
        return this.presence(o);
      case "send":
        return this.send(o);
      case "visibility":
        return this.visibility(o);
      default:
        throw new RoomError("INVALID_DATA", "op is join, leave, presence, send or visibility.");
    }
  }

  private async join(op: Record<string, unknown>): Promise<OpResult> {
    const ns = checkNamespace(op.ns);
    const already = Object.hasOwn(this.rec.rooms, ns);
    if (!already && Object.keys(this.rec.rooms).length >= ROOMS_PER_CONN) {
      throw new RoomError("ROOM_LIMIT", `A tab can be in at most ${ROOMS_PER_CONN} rooms.`);
    }
    const key = already ? this.rec.rooms[ns] : roomKey({ name: this.rec.s, createdAt: this.rec.g }, ns);
    // Listen before reading the snapshot, so nothing published in between is missed.
    this.hub.attach(this.conn, key);
    let others: ParsedMember[];
    try {
      others = await this.members(key);
      if (!already) {
        if (others.length >= CONNS_PER_ROOM) throw new RoomError("ROOM_FULL", `A room holds at most ${CONNS_PER_ROOM} tabs.`);
        if (others.filter((m) => m.peer === this.rec.peer).length >= CONNS_PER_PERSON) {
          throw new RoomError("ROOM_FULL", `One person can be in a room from at most ${CONNS_PER_PERSON} tabs.`);
        }
      }
    } catch (e) {
      if (!already) this.hub.detach(this.conn, key);
      throw e;
    }
    this.rec.rooms[ns] = key;
    if (!already) roomJoinsTotal.inc();
    if (this.rec.vis) {
      // The chosen name may already be shown by someone else in this room.
      const takenHere = new Set(others.filter((m) => !m.hidden && m.peer !== this.rec.peer && m.name).map((m) => m.name as string));
      const renamed = this.rec.name !== null && takenHere.has(this.rec.name) && this.rec.bn !== null;
      if (renamed) this.rec.name = dedupeName(this.rec.bn as string, await this.takenNames());
      this.rec.v += 1;
      await this.hub.bus.putMember(key, this.conn, memberJson(this.rec, this.conn, ns), this.now);
      await this.emit(ns, "presence", { state: this.rec.st[ns] ?? {} });
      if (renamed) {
        for (const other of Object.keys(this.rec.rooms)) {
          if (other === ns) continue;
          await this.hub.bus.putMember(this.rec.rooms[other], this.conn, memberJson(this.rec, this.conn, other), this.now);
          await this.emit(other, "presence", { state: this.rec.st[other] ?? {} });
        }
      }
    } else {
      await this.hub.bus.putMember(key, this.conn, memberJson(this.rec, this.conn, ns), this.now);
      if (!already) await this.hub.publishCount(key, ns);
    }
    const peers: Peer[] = [];
    // Hidden members of the room, the caller included when hidden: the same
    // number a t:"count" envelope carries.
    let count = this.rec.vis ? 0 : 1;
    for (const m of others) {
      if (m.hidden) {
        count += 1;
        continue;
      }
      const j = m.json;
      peers.push({
        conn: m.conn,
        peer: m.peer,
        name: m.name,
        owner: j.owner === true,
        state: j.state && typeof j.state === "object" && !Array.isArray(j.state) ? (j.state as Record<string, unknown>) : {},
        v: typeof j.v === "number" ? j.v : 0,
      });
    }
    return { ok: true, self: peerOf(this.rec, this.conn, ns), peers, count };
  }

  private async leave(op: Record<string, unknown>): Promise<OpResult> {
    const ns = checkNamespace(op.ns);
    const key = this.rec.rooms[ns];
    if (!key) return { ok: true };
    await this.hub.bus.dropMember(key, this.conn);
    if (this.rec.vis) {
      this.rec.v += 1;
      await this.emit(ns, "leave");
    } else {
      await this.hub.publishCount(key, ns);
    }
    delete this.rec.rooms[ns];
    delete this.rec.st[ns];
    this.hub.detach(this.conn, key);
    return { ok: true };
  }

  private async presence(op: Record<string, unknown>): Promise<OpResult> {
    const { ns, key } = this.joined(op);
    if (!this.rec.vis) throw new RoomError("NOT_VISIBLE", "Turn on Visible in the portal to share presence.");
    const patch = op.patch === undefined ? undefined : op.patch;
    if (patch === undefined) throw new RoomError("INVALID_DATA", "patch is an object or null.");
    if (patch !== null) checkJson(patch, MAX_BODY_BYTES, { plainObject: true });
    const merged = mergePresence(this.rec.st[ns] ?? {}, patch as Record<string, unknown> | null);
    checkJson(merged, PRESENCE_MAX_BYTES, { plainObject: true });
    this.rec.st[ns] = merged;
    this.rec.v += 1;
    // Written on every update, in the same request as the publish: a snapshot
    // read by a late joiner is never older than the last update it missed.
    await this.hub.bus.putMember(key, this.conn, memberJson(this.rec, this.conn, ns), this.now);
    await this.emit(ns, "presence", { state: merged });
    return { ok: true };
  }

  private async send(op: Record<string, unknown>): Promise<OpResult> {
    const { ns } = this.joined(op);
    if (!this.rec.vis) throw new RoomError("NOT_VISIBLE", "Turn on Visible in the portal to send messages.");
    if (op.data === undefined) throw new RoomError("INVALID_DATA", "data is any JSON value.");
    checkJson(op.data, MESSAGE_MAX_BYTES);
    // Counted in the bus, so a tab cannot get more by spreading POSTs over processes.
    const rate = await this.hub.bus.hit(`send:${this.conn}`, SENDS_PER_SECOND, 1000, this.now);
    if (!rate.allowed) throw new RoomError("RATE_LIMITED", `At most ${SENDS_PER_SECOND} messages a second.`, 429, rate.retryAfterMs);
    const seq = await this.emit(ns, "msg", { data: op.data });
    return { ok: true, seq };
  }

  private async visibility(op: Record<string, unknown>): Promise<OpResult> {
    if (typeof op.visible !== "boolean") throw new RoomError("INVALID_DATA", "visible is true or false.");
    let base: string | null = null;
    if (op.visible) {
      base = op.name !== undefined && op.name !== null ? checkDisplayName(op.name) : this.rec.bn;
      if (!base) throw new RoomError("INVALID_DATA", "Choose a display name to be visible.");
    }
    await this.setVisibility(op.visible, base);
    return { ok: true, name: this.rec.vis ? this.rec.name : null };
  }

  /**
   * Hidden -> visible announces the conn (empty state) in every room it is in;
   * visible -> hidden announces a leave there and keeps it as a counted,
   * nameless member. A new name while visible re-announces it.
   */
  async setVisibility(visible: boolean, base: string | null): Promise<void> {
    if (!visible) {
      if (!this.rec.vis) return;
      this.rec.v += 1;
      for (const ns of Object.keys(this.rec.rooms)) await this.emit(ns, "leave");
      this.rec.vis = false;
      this.rec.name = null;
      this.rec.st = {};
      for (const [ns, key] of Object.entries(this.rec.rooms)) {
        await this.hub.bus.putMember(key, this.conn, memberJson(this.rec, this.conn, ns), this.now);
        await this.hub.publishCount(key, ns);
      }
      return;
    }
    if (this.rec.vis && base === this.rec.bn) return;
    const wasHidden = !this.rec.vis;
    const taken = await this.takenNames();
    this.rec.bn = base;
    this.rec.name = dedupeName(base as string, taken);
    this.rec.vis = true;
    this.rec.v += 1;
    for (const [ns, key] of Object.entries(this.rec.rooms)) {
      await this.hub.bus.putMember(key, this.conn, memberJson(this.rec, this.conn, ns), this.now);
      await this.emit(ns, "presence", { state: this.rec.st[ns] ?? {} });
      if (wasHidden) await this.hub.publishCount(key, ns);
    }
  }
}

/** Run `ops` in order; one result each. A failed op does not stop the ones after it. */
export async function runOps(ctx: OpContext, ops: unknown[]): Promise<OpResult[]> {
  const results: OpResult[] = [];
  for (const op of ops) {
    try {
      results.push(await ctx.run(op));
    } catch (e) {
      if (e instanceof RoomError) {
        results.push({ ok: false, code: e.code, message: e.message, ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}) });
      } else {
        // The bus failed mid-request (Redis went away): this op is lost, as rooms are best effort.
        results.push({ ok: false, code: "ROOM_UNAVAILABLE", message: "Rooms are unavailable right now." });
      }
    }
  }
  return results;
}
