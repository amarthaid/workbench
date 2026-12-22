// The per-process side of Space rooms: the open SSE streams, which room
// channels this process listens to, and the timers that keep both honest.
// Spec: docs/superpowers/specs/2026-12-22-space-rooms-design.md.
//
// What lives here is deliberately small. Room content (presence snapshots,
// conn records, counters) lives in the bus store; this holds only one object
// per open stream, one refcounted subscription per room with a local stream
// in it, and one grace timer per stream that dropped recently. A message from
// the bus is forwarded as the bytes it arrived as: the sender's conn travels
// in front of the envelope (`<conn>\n<json>`), so skipping the sender needs no
// JSON parse on the receiving side.
import type { ServerResponse } from "node:http";
import { getRoomBus, roomsUsable, type RoomBus } from "./bus";

export const CTL_CHANNEL = "rooms:ctl";

export interface HubTimings {
  /** How long a dropped stream's conn stays resumable. */
  graceMs: number;
  /** One timer per hub drives pings, refreshes, rechecks and pruning. */
  tickMs: number;
  /** A member not refreshed for this long is gone (its process died). */
  staleMs: number;
  pingMs: number;
  touchMs: number;
  pruneMs: number;
  recheckMs: number;
  connTtlMs: number;
  /** Outbound bytes waiting before the stream is closed as SLOW. */
  maxBufferBytes: number;
  /** How long bytes may sit unsent before the stream is closed as SLOW. */
  stallMs: number;
}

export const DEFAULT_TIMINGS: HubTimings = {
  graceMs: 10_000,
  tickMs: 5_000,
  staleMs: 45_000,
  pingMs: 15_000,
  touchMs: 10_000,
  pruneMs: 15_000,
  recheckMs: 60_000,
  connTtlMs: 30_000,
  maxBufferBytes: 32 * 1024,
  stallMs: 10_000,
};

/** The identity a conn carries in every envelope. Stamped by the server, never taken from the client. */
export interface ConnRecord {
  u: string; // user id
  s: string; // Space name
  g: number; // Space created_at: the generation
  peer: string;
  owner: boolean;
  vis: boolean;
  bn: string | null; // the display name the viewer chose
  name: string | null; // the name shown (numbered when taken), null while hidden
  v: number; // presence version
  seq: number; // envelope sequence
  sid: string; // the stream that holds the conn now
  rooms: Record<string, string>; // ns -> room key
  st: Record<string, Record<string, unknown>>; // ns -> presence state
  ac: number; // when access was last checked for a POST away from the stream
}

export type CloseReason = "ACCESS_REVOKED" | "ROOM_UNAVAILABLE" | "SLOW" | "REPLACED";
/** What happens to the conn after its stream ends: kept for the grace period, dropped now, or left to the stream that replaced it. */
type EndMode = "grace" | "drop" | "none";

/** Access recheck: true keeps the stream, false closes it ACCESS_REVOKED; a throw (database down) keeps it until the next try. */
export type Recheck = () => Promise<boolean>;

export interface StreamInit {
  conn: string;
  sid: string;
  userId: string;
  spaceName: string;
  res: ServerResponse;
  /** Room keys the conn is already in (a resume): listened to at once, before the client rejoins. */
  rooms: string[];
  recheck: Recheck;
}

export class RoomStream {
  readonly rooms = new Set<string>();
  lastWrite: number;
  lastCheck: number;
  lastTouch: number;
  stuckSince: number | null = null;
  closed = false;
  checking = false;
  endMode: EndMode = "grace";
  private destroyTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly init: StreamInit,
    private readonly t: HubTimings,
    now: number
  ) {
    this.lastWrite = now;
    this.lastCheck = now;
    this.lastTouch = now;
  }

  get conn(): string {
    return this.init.conn;
  }
  get sid(): string {
    return this.init.sid;
  }

  /** Write one SSE frame. Over the buffer cap the stream is closed SLOW instead: rooms drop, they never queue. */
  write(event: string, data: string): boolean {
    if (this.closed) return false;
    const res = this.init.res;
    if (res.writableLength > this.t.maxBufferBytes) {
      this.close("SLOW");
      return false;
    }
    try {
      res.write(`event: ${event}\ndata: ${data}\n\n`);
      this.lastWrite = Date.now();
      return true;
    } catch {
      this.close(undefined);
      return false;
    }
  }

  ping(now: number): void {
    if (this.closed) return;
    try {
      this.init.res.write(": ping\n\n");
      this.lastWrite = now;
    } catch {
      this.close(undefined);
    }
  }

  /** End the stream, telling the client why when there is a reason. The hub cleans up on the response's close event. */
  close(reason: CloseReason | undefined, mode?: EndMode): void {
    if (this.closed) return;
    this.closed = true;
    if (mode) this.endMode = mode;
    else if (reason === "ACCESS_REVOKED") this.endMode = "drop";
    else if (reason === "REPLACED") this.endMode = "none";
    const res = this.init.res;
    try {
      if (reason) res.write(`event: closed\ndata: ${JSON.stringify({ reason })}\n\n`);
      res.end();
    } catch {
      /* gone */
    }
    // A client that stopped reading never lets end() finish: do not keep its
    // socket and buffer around for the TCP timeout.
    if (!res.writableFinished) {
      this.destroyTimer = setTimeout(() => {
        try {
          res.destroy();
        } catch {
          /* gone */
        }
      }, 5_000);
      this.destroyTimer.unref?.();
      res.once("close", () => {
        if (this.destroyTimer) clearTimeout(this.destroyTimer);
        this.destroyTimer = null;
      });
    }
  }
}

/** The envelope's `from`: who sent it, as the server knows them. */
export function fromOf(rec: ConnRecord, conn: string): { conn: string; peer: string; name: string | null; owner: boolean } {
  return { conn, peer: rec.peer, name: rec.vis ? rec.name : null, owner: rec.owner };
}

export class RoomHub {
  readonly streams = new Map<string, RoomStream>();
  readonly roomSubs = new Map<string, { off: () => void; conns: Set<string> }>();
  readonly graces = new Map<string, NodeJS.Timeout>();
  readonly t: HubTimings;
  private ctlOff: (() => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private lastPrune = 0;

  constructor(
    readonly bus: RoomBus,
    timings: Partial<HubTimings> = {}
  ) {
    this.t = { ...DEFAULT_TIMINGS, ...timings };
  }

  /** Register an open stream. A stream already holding the conn here is replaced. */
  open(init: StreamInit): RoomStream {
    const now = Date.now();
    const prev = this.streams.get(init.conn);
    if (prev) {
      prev.close("REPLACED");
      this.detachStream(prev);
    }
    const grace = this.graces.get(init.conn);
    if (grace) {
      clearTimeout(grace);
      this.graces.delete(init.conn);
    }
    const stream = new RoomStream(init, this.t, now);
    this.streams.set(init.conn, stream);
    if (this.streams.size === 1) this.start();
    for (const key of init.rooms) this.subscribeLocal(stream, key);
    init.res.once("close", () => this.onStreamClosed(stream));
    return stream;
  }

  /** The room keys a conn is listening to here; used when another process joins it to a room. */
  attach(conn: string, key: string): void {
    const s = this.streams.get(conn);
    if (s) this.subscribeLocal(s, key);
    else void this.publishCtl({ type: "join", conn, key });
  }

  detach(conn: string, key: string): void {
    const s = this.streams.get(conn);
    if (s) this.unsubscribeLocal(s, key);
    else void this.publishCtl({ type: "leave", conn, key });
  }

  /** Close another process's stream for this conn: a resume landed here. */
  replaced(conn: string, sid: string): void {
    void this.publishCtl({ type: "replace", conn, sid });
  }

  /** Publish an envelope to a room, with the sender in front so receivers can skip it without parsing. */
  async publish(key: string, fromConn: string, envelope: object): Promise<void> {
    await this.bus.publish(`room:${key}`, `${fromConn}\n${JSON.stringify(envelope)}`);
  }

  /**
   * Announce how many hidden members the room has now, to everyone in it, the
   * conn that caused the change included (an empty sender matches no conn).
   * Hidden viewers are never named, so this count is the only live signal of
   * them. Called only when it can change (a hidden join, leave, switch,
   * prune or drop), which is rare, so one members read each time is fine.
   */
  async publishCount(key: string, ns: string): Promise<void> {
    const now = Date.now();
    const members = await this.bus.members(key, now - this.t.staleMs);
    let count = 0;
    for (const m of members) if (m.json.startsWith('{"h":1')) count += 1;
    await this.bus.publish(`room:${key}`, `\n${JSON.stringify({ ns, t: "count", count, ts: now })}`);
  }

  /** Every open stream of `spaceName`, on every process, rechecks access now. */
  kick(spaceName: string): void {
    if (roomsUsable(this.bus).ok) {
      this.publishCtl({ type: "kick", space: spaceName }).catch(() => this.kickLocal(spaceName));
    } else {
      this.kickLocal(spaceName);
    }
  }

  /** Close every local stream (shutdown, tests). */
  closeAll(reason?: CloseReason): void {
    for (const s of [...this.streams.values()]) s.close(reason);
  }

  // ---- internals -----------------------------------------------------------

  private async publishCtl(msg: Record<string, unknown>): Promise<void> {
    await this.bus.publish(CTL_CHANNEL, JSON.stringify(msg));
  }

  private start(): void {
    this.ctlOff = this.bus.subscribe(CTL_CHANNEL, (p) => this.onCtl(p));
    this.timer = setInterval(() => void this.tick(), this.t.tickMs);
    this.timer.unref?.();
  }

  private stop(): void {
    this.ctlOff?.();
    this.ctlOff = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private subscribeLocal(stream: RoomStream, key: string): void {
    if (stream.closed || stream.rooms.has(key)) return;
    let entry = this.roomSubs.get(key);
    if (!entry) {
      const off = this.bus.subscribe(`room:${key}`, (p) => this.deliver(key, p));
      entry = { off, conns: new Set() };
      this.roomSubs.set(key, entry);
    }
    entry.conns.add(stream.conn);
    stream.rooms.add(key);
  }

  private unsubscribeLocal(stream: RoomStream, key: string): void {
    stream.rooms.delete(key);
    const entry = this.roomSubs.get(key);
    if (!entry) return;
    entry.conns.delete(stream.conn);
    if (entry.conns.size === 0) {
      entry.off();
      this.roomSubs.delete(key);
    }
  }

  private deliver(key: string, payload: string): void {
    const cut = payload.indexOf("\n");
    if (cut < 0) return;
    const from = payload.slice(0, cut);
    const json = payload.slice(cut + 1);
    const entry = this.roomSubs.get(key);
    if (!entry) return;
    for (const conn of entry.conns) {
      // Never echoed to the conn that sent it; the sender's other tabs do get it.
      if (conn === from) continue;
      this.streams.get(conn)?.write("room", json);
    }
  }

  private onCtl(payload: string): void {
    let msg: { type?: unknown; conn?: unknown; key?: unknown; sid?: unknown; space?: unknown };
    try {
      msg = JSON.parse(payload);
    } catch {
      return;
    }
    if (msg.type === "kick" && typeof msg.space === "string") return this.kickLocal(msg.space);
    if (typeof msg.conn !== "string") return;
    const s = this.streams.get(msg.conn);
    if (!s) return;
    if (msg.type === "join" && typeof msg.key === "string") this.subscribeLocal(s, msg.key);
    else if (msg.type === "leave" && typeof msg.key === "string") this.unsubscribeLocal(s, msg.key);
    else if (msg.type === "replace" && typeof msg.sid === "string" && msg.sid !== s.sid) s.close("REPLACED");
  }

  private kickLocal(spaceName: string): void {
    for (const s of this.streams.values()) {
      if (s.init.spaceName === spaceName) void this.recheck(s);
    }
  }

  private async recheck(s: RoomStream): Promise<void> {
    if (s.checking || s.closed) return;
    s.checking = true;
    try {
      const ok = await s.init.recheck();
      s.lastCheck = Date.now();
      if (!ok) s.close("ACCESS_REVOKED");
    } catch (e) {
      // A database error is not a revocation: keep the stream, try again next tick.
      console.error(`[rooms] access recheck failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      s.checking = false;
    }
  }

  private detachStream(s: RoomStream): void {
    if (this.streams.get(s.conn) === s) this.streams.delete(s.conn);
    for (const key of [...s.rooms]) this.unsubscribeLocal(s, key);
    if (this.streams.size === 0) this.stop();
  }

  private onStreamClosed(s: RoomStream): void {
    s.closed = true;
    const wasCurrent = this.streams.get(s.conn) === s;
    this.detachStream(s);
    if (!wasCurrent) return;
    if (s.endMode === "drop") {
      void dropConnEverywhere(this, s.conn, s.sid);
    } else if (s.endMode === "grace") {
      // Kept for the grace period so a reconnecting tab resumes without its
      // peers seeing it leave; the record outlives the timer slightly so the
      // timer can still read whose it is.
      this.bus.touchConn(s.conn, this.t.graceMs + 5_000).catch(() => undefined);
      const timer = setTimeout(() => {
        this.graces.delete(s.conn);
        void dropConnEverywhere(this, s.conn, s.sid);
      }, this.t.graceMs);
      timer.unref?.();
      this.graces.set(s.conn, timer);
    }
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = Date.now();
      if (!roomsUsable(this.bus).ok) {
        this.closeAll("ROOM_UNAVAILABLE");
        return;
      }
      const touches: Promise<unknown>[] = [];
      for (const s of [...this.streams.values()]) {
        if (s.closed) continue;
        const res = s.init.res;
        if (res.writableLength > 0) {
          s.stuckSince ??= now;
          if (now - s.stuckSince >= this.t.stallMs) {
            s.close("SLOW");
            continue;
          }
        } else {
          s.stuckSince = null;
        }
        if (now - s.lastWrite >= this.t.pingMs) s.ping(now);
        if (now - s.lastTouch >= this.t.touchMs) {
          s.lastTouch = now;
          touches.push(this.bus.touchConn(s.conn, this.t.connTtlMs));
          for (const key of s.rooms) touches.push(this.bus.touchMember(key, s.conn, now));
        }
        if (now - s.lastCheck >= this.t.recheckMs) void this.recheck(s);
      }
      await Promise.allSettled(touches);
      if (now - this.lastPrune >= this.t.pruneMs) {
        this.lastPrune = now;
        await this.prune(now);
      }
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Members whose process stopped refreshing them (a crash) are removed, and
   * whichever process removed one announces its leave to the whole room. The
   * prune is atomic in the bus, so each leave is announced once.
   */
  private async prune(now: number): Promise<void> {
    for (const key of [...this.roomSubs.keys()]) {
      let gone;
      try {
        gone = await this.bus.prune(key, now - this.t.staleMs);
      } catch {
        continue;
      }
      let hiddenGone: string | null = null;
      for (const m of gone) {
        let peer: { h?: number; peer?: string; name?: string | null; owner?: boolean; v?: number; ns?: string };
        try {
          peer = JSON.parse(m.json);
        } catch {
          continue;
        }
        if (typeof peer.ns !== "string") continue;
        // A hidden member was never shown: nobody to remove, only the count changes.
        if (peer.h) {
          hiddenGone = peer.ns;
          continue;
        }
        await this.publish(key, m.conn, {
          ns: peer.ns,
          t: "leave",
          from: { conn: m.conn, peer: peer.peer, name: peer.name ?? null, owner: peer.owner === true },
          seq: 0,
          v: peer.v ?? 0,
          ts: now,
        }).catch(() => undefined);
      }
      if (hiddenGone !== null) await this.publishCount(key, hiddenGone).catch(() => undefined);
    }
  }
}

/**
 * The conn is over: leave every room it is in (announced when it was shown)
 * and forget it. Skipped when another stream took the conn over meanwhile
 * (`sid` no longer matches), here or on another process.
 */
export async function dropConnEverywhere(hub: RoomHub, conn: string, sid: string): Promise<void> {
  try {
    const raw = await hub.bus.getConn(conn);
    if (!raw) return;
    const rec = JSON.parse(raw) as ConnRecord;
    if (rec.sid !== sid) return;
    const now = Date.now();
    rec.v += 1;
    for (const [ns, key] of Object.entries(rec.rooms)) {
      await hub.bus.dropMember(key, conn);
      if (rec.vis) {
        rec.seq += 1;
        await hub.publish(key, conn, { ns, t: "leave", from: fromOf(rec, conn), seq: rec.seq, v: rec.v, ts: now });
      } else {
        await hub.publishCount(key, ns);
      }
    }
    await hub.bus.dropConn(conn);
  } catch (e) {
    // Best effort: members not removed here age out through prune.
    console.error(`[rooms] dropping a conn failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

let hub: RoomHub | null = null;

/** This process's hub, made on first use. */
export function getRoomHub(): RoomHub {
  if (!hub) hub = new RoomHub(getRoomBus());
  return hub;
}

/** Test seam. */
export function _setRoomHubForTest(h: RoomHub | null): void {
  hub = h;
}

export function kickSpace(spaceName: string): void {
  getRoomHub().kick(spaceName);
}
