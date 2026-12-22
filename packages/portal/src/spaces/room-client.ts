// The shell side of Space rooms: one SSE stream per tab carrying every room the
// page joined, and batched POSTs for what the page sends. Framework-free, with
// injectable timers, animation frames, visibility and randomness, so it is
// tested with a fake clock. Wire protocol: "Wire protocol" in
// docs/superpowers/plans/2026-12-22-space-rooms.md.
//
// The server is a relay that must stay cheap, so the client carries the
// discipline: no stream until the first join, at most one POST per 100 ms with
// one in flight, presence coalesced to one merged op per namespace, no presence
// from a hidden tab and no stream after 60 s hidden, jittered reconnects.
//
// Everything from other viewers is untrusted. This file never interprets
// `state` or `data`: it only reads the server-stamped envelope fields it needs
// to keep versions, and passes the rest through as JSON.

import { SpaceApiError } from "../spaces-api";

/** One viewer in a room, as the page sees it (the SDK adds `self`). */
export interface Peer {
  conn: string;
  peer: string;
  name: string | null;
  owner: boolean;
  state: Record<string, unknown>;
  v: number;
}

/** Who sent a message: stamped by the server, never taken from the page. */
export interface RoomFrom {
  conn: string;
  peer: string;
  name: string | null;
  owner: boolean;
}

export type RoomOp =
  | { op: "join"; ns: string }
  | { op: "leave"; ns: string }
  | { op: "presence"; ns: string; patch: Record<string, unknown> | null }
  | { op: "send"; ns: string; data: unknown }
  | { op: "visibility"; visible: boolean; name?: string };

export type RoomOpResult =
  | ({ ok: true } & Record<string, unknown>)
  | { ok: false; code: string; message: string; retryAfterMs?: number };

export type RoomStatus = { state: "connecting" | "open" | "closed"; reason?: string; gap?: boolean };

/** What the bridge posts to the page as { __wb: 1, type: "event", name: "room", ns, ...event }. */
export type RoomPortEvent =
  | { kind: "presence"; peers: Peer[]; count: number }
  | { kind: "message"; from: RoomFrom; data: unknown; seq: number; ts: number }
  | ({ kind: "status" } & RoomStatus);

export interface RoomJoinResult {
  /** The server's own peer record for this tab, plus whether it is visible. */
  self: Peer & { visible: boolean };
  /** Everyone visible in the room, this tab first when it is visible. */
  peers: Peer[];
  /** Hidden viewers in the room, as of the join. */
  count: number;
}

export interface RoomClientOptions {
  spaceName: string;
  /** GET .../room/events?<query>. Resolves with the response; rejects on a network failure. */
  fetchStream(query: string, signal: AbortSignal): Promise<Response>;
  /** POST .../room. Rejects with a SpaceApiError when the whole request is refused. */
  postOps(conn: string, ops: RoomOp[]): Promise<RoomOpResult[]>;
  /** The viewer's choice, read each time a stream opens (the shell keeps it in localStorage). */
  identity(): { visible: boolean; name: string | null };
  /** Forward to the page. */
  onEvent(ns: string, event: RoomPortEvent): void;
  /** The shell's own presence strip: called with the same list the page gets. */
  onPeers?(ns: string, peers: Peer[], count: number): void;
  /** Rooms stopped for good (ACCESS_REVOKED, ROOM_NOT_DECLARED, ...): the shell shows a line. */
  onClosed?(reason: string): void;
  now?(): number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  raf?(cb: () => void): void;
  visibility?(): "visible" | "hidden";
  random?(): number;
}

export interface RoomClient {
  join(ns: string): Promise<RoomJoinResult>;
  leave(ns: string): Promise<void>;
  setPresence(ns: string, patch: Record<string, unknown> | null): Promise<void>;
  send(ns: string, data: unknown): Promise<void>;
  /** Resolves with the name the server settled on (duplicates get " (2)"), null when hidden. */
  setVisibility(visible: boolean, name: string | null): Promise<{ name: string | null }>;
  /** Call on document visibilitychange. */
  visibilityChanged(): void;
  dispose(): void;
  /** This tab's conn while a stream is open, else null. */
  currentConn(): string | null;
}

export const ROOM_FLUSH_MS = 100;
export const ROOM_MAX_OPS = 32;
export const ROOM_MAX_ROOMS = 4;
export const ROOM_MAX_NS = 256;
/** Sends waiting for a POST beyond this are refused: best effort, never a backlog. */
export const ROOM_MAX_QUEUED_SENDS = 32;
export const ROOM_HIDDEN_CLOSE_MS = 60_000;
/** The server keeps a conn this long after its stream drops. */
export const ROOM_RESUME_MS = 10_000;
export const ROOM_BACKOFF_MIN_MS = 500;
export const ROOM_BACKOFF_MAX_MS = 15_000;
/** Envelopes held while a join is in flight, and leave markers kept per room. */
const MAX_BUFFER = 256;
const MAX_TOMBS = 256;

/** Closes that end rooms for this tab: retrying cannot help. */
const FINAL_CODES = new Set(["ACCESS_REVOKED", "ROOM_NOT_DECLARED", "CONSENT_REQUIRED", "NOT_FOUND", "UNAUTHENTICATED"]);

const CONTROL = /[\u0000-\u001f\u007f]/;

/** One SSE frame (the text between blank lines). Comments and frames without an event name are null. */
export function parseSse(frame: string): { event: string; data: string } | null {
  let event = "";
  const data: string[] = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith(":") || line === "") continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  if (!event) return null;
  return { event, data: data.join("\n") };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function roomError(code: string, message: string, status = 0, retryAfterMs?: number): SpaceApiError {
  return new SpaceApiError(status, { code, message, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
}

function makePeer(from: Record<string, unknown>, state: unknown, v: unknown): Peer {
  return {
    conn: from.conn as string,
    peer: typeof from.peer === "string" ? from.peer : "",
    name: typeof from.name === "string" ? from.name : null,
    owner: from.owner === true,
    state: isObject(state) ? state : {},
    v: typeof v === "number" && Number.isFinite(v) ? v : 0,
  };
}

type Settle = (result: RoomOpResult) => void;
interface QueueItem {
  op: RoomOp;
  settle: Settle;
  /** Called instead of settle when the request never reached the server. */
  fail(err: unknown): void;
  entry?: Room;
}

interface Room {
  ns: string;
  /** queued: the join waits in the queue; joining: in the POST in flight; joined: answered. */
  state: "queued" | "joining" | "joined";
  joinedOnce: boolean;
  joinToken: number;
  promise: Promise<RoomJoinResult>;
  resolve(r: RoomJoinResult): void;
  reject(e: unknown): void;
  self: Peer | null;
  peers: Map<string, Peer>;
  /** conn -> version of its leave, so a late presence cannot bring it back. */
  tombs: Map<string, number>;
  count: number;
  buffer: Array<Record<string, unknown>>;
  rafPending: boolean;
  /** This tab's presence: what the page asked for, and what the server has. */
  desired: Record<string, unknown>;
  sent: Record<string, unknown>;
  dirty: boolean;
  forceFull: boolean;
  presenceInFlight: boolean;
  waiters: Array<{ resolve(): void; reject(e: unknown): void }>;
}

export function createRoomClient(opts: RoomClientOptions): RoomClient {
  const now = opts.now ?? (() => Date.now());
  const setTimer = opts.setTimer ?? setTimeout;
  const clearTimer = opts.clearTimer ?? clearTimeout;
  const random = opts.random ?? Math.random;
  const visibility = opts.visibility ?? (() => (typeof document !== "undefined" && document.hidden ? "hidden" : "visible"));
  const raf =
    opts.raf ??
    ((cb: () => void) => {
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => cb());
      else setTimer(cb, 16);
    });

  const held = new Map<string, Room>();
  let fifo: QueueItem[] = [];

  let disposed = false;
  let finalReason: string | null = null;

  // Stream state. `generation` invalidates every callback of an older stream.
  let streamState: "idle" | "connecting" | "open" = "idle";
  let generation = 0;
  let abort: AbortController | null = null;
  let conn: string | null = null;
  let lastConn: string | null = null;
  let droppedAt: number | null = null;
  let everOpen = false;
  /** Bumped when the server forgets this tab's state (a new conn): stale presence results are ignored. */
  let epoch = 0;
  let visible: boolean | null = null;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  let pausedHidden = false;

  // POST state.
  let inflight = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPostAt = -Infinity;
  let postRetryAt = -Infinity;

  const hidden = () => visibility() === "hidden";

  function emitStatus(ns: string, status: RoomStatus) {
    opts.onEvent(ns, { kind: "status", ...status });
  }

  function peerList(room: Room): Peer[] {
    const out: Peer[] = [];
    if (visible && room.self) out.push({ ...room.self, state: { ...room.desired } });
    for (const p of room.peers.values()) out.push(p);
    return out;
  }

  function schedulePresence(room: Room) {
    if (room.rafPending) return;
    room.rafPending = true;
    // Peers may move many times a frame; the page only needs the last list.
    raf(() => {
      room.rafPending = false;
      if (disposed || held.get(room.ns) !== room) return;
      const peers = peerList(room);
      opts.onEvent(room.ns, { kind: "presence", peers, count: room.count });
      opts.onPeers?.(room.ns, peers, room.count);
    });
  }

  // ---- stream ----

  function buildQuery(): string {
    const parts: string[] = [];
    if (lastConn && droppedAt !== null && now() - droppedAt <= ROOM_RESUME_MS) parts.push(`conn=${encodeURIComponent(lastConn)}`);
    const id = opts.identity();
    if (id.visible && id.name) parts.push("visible=1", `display=${encodeURIComponent(id.name)}`);
    else parts.push("visible=0");
    return parts.join("&");
  }

  function ensureStream() {
    if (disposed || finalReason || streamState !== "idle" || reconnectTimer || pausedHidden) return;
    void connect();
  }

  async function connect() {
    const gen = ++generation;
    const ctrl = new AbortController();
    abort = ctrl;
    streamState = "connecting";
    if (hidden() && !hiddenTimer) hiddenTimer = setTimer(onHiddenTooLong, ROOM_HIDDEN_CLOSE_MS);
    let res: Response;
    try {
      res = await opts.fetchStream(buildQuery(), ctrl.signal);
    } catch {
      if (gen === generation) dropped();
      return;
    }
    if (gen !== generation) return;
    if (!res.ok || !res.body) {
      const body = (await res.json().catch(() => ({}))) as { code?: unknown; message?: unknown };
      if (gen !== generation) return;
      const code =
        typeof body?.code === "string"
          ? body.code
          : res.status === 401
            ? "UNAUTHENTICATED"
            : res.status === 404
              ? "NOT_FOUND"
              : "ROOM_UNAVAILABLE";
      // A refusal on connect that a retry cannot change ends rooms for this tab.
      if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 409 || FINAL_CODES.has(code)) {
        finalClose(code, typeof body?.message === "string" ? body.message : code);
      } else {
        dropped();
      }
      return;
    }
    const reader = res.body.getReader();
    ctrl.signal.addEventListener("abort", () => void reader.cancel().catch(() => {}));
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (gen !== generation) return;
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        // Frames end with a blank line; a partial tail waits for the rest.
        let split = buffer.indexOf("\n\n");
        while (split !== -1) {
          const frame = parseSse(buffer.slice(0, split));
          buffer = buffer.slice(split + 2);
          if (frame) onFrame(frame.event, frame.data);
          if (gen !== generation) return;
          split = buffer.indexOf("\n\n");
        }
      }
    } catch {
      if (gen !== generation) return;
    }
    dropped();
  }

  function onFrame(event: string, data: string) {
    if (event === "room") return onEnvelope(data);
    let body: unknown;
    try {
      body = JSON.parse(data);
    } catch {
      body = null;
    }
    if (event === "ready") return onReady(body);
    if (event === "closed") {
      const reason = isObject(body) && typeof body.reason === "string" ? body.reason : "ROOM_UNAVAILABLE";
      if (FINAL_CODES.has(reason)) return finalClose(reason, reason);
      // REPLACED: another stream holds this conn now, so resuming it would
      // fight over it. Anything else (SLOW, ROOM_UNAVAILABLE): resume.
      if (reason === "REPLACED") lastConn = null;
      restartStream();
    }
  }

  function onReady(body: unknown) {
    if (!isObject(body) || typeof body.conn !== "string") return restartStream();
    const resumed = body.resumed === true && body.conn === lastConn;
    conn = body.conn;
    lastConn = conn;
    visible = body.visible === true;
    streamState = "open";
    attempt = 0;
    droppedAt = null;
    const reconnect = everOpen;
    everOpen = true;
    if (!resumed) epoch += 1;
    if (reconnect) {
      // The server does not remember rooms across streams: join them again,
      // ahead of anything queued, and send this tab's presence again so the
      // snapshot others read is current.
      const rejoin: QueueItem[] = [];
      for (const room of held.values()) {
        if (!resumed) room.sent = {};
        room.forceFull = true;
        if (room.state !== "queued") {
          room.state = "queued";
          room.joinToken += 1;
          rejoin.push(joinItem(room));
        }
      }
      fifo = [...rejoin, ...fifo];
    }
    scheduleFlush();
  }

  function dropped() {
    const wasOpen = streamState === "open";
    streamState = "idle";
    abort = null;
    if (wasOpen) {
      droppedAt = now();
      conn = null;
      for (const room of held.values()) emitStatus(room.ns, { state: "connecting" });
    }
    scheduleReconnect();
  }

  /** End the current stream on purpose and go through the reconnect path. */
  function restartStream() {
    generation += 1;
    abort?.abort();
    dropped();
  }

  function scheduleReconnect() {
    if (disposed || finalReason || pausedHidden || reconnectTimer) return;
    // Nothing joined: stay closed until the page joins again.
    if (held.size === 0) return;
    attempt += 1;
    const base = Math.min(ROOM_BACKOFF_MAX_MS, ROOM_BACKOFF_MIN_MS * 2 ** (attempt - 1));
    // A rolling deploy drops every stream of a pod at once: jitter spreads the return.
    const delay = base * (0.5 + random() * 0.5);
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      ensureStream();
    }, delay);
  }

  function onHiddenTooLong() {
    hiddenTimer = null;
    if (disposed || finalReason || !hidden()) return;
    // A background tab holds no stream: it comes back when the tab is visible.
    pausedHidden = true;
    if (reconnectTimer) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
    if (streamState !== "idle") {
      const wasOpen = streamState === "open";
      generation += 1;
      abort?.abort();
      abort = null;
      streamState = "idle";
      if (wasOpen) {
        droppedAt = now();
        conn = null;
      }
    }
    for (const room of held.values()) emitStatus(room.ns, { state: "connecting", reason: "TAB_HIDDEN" });
  }

  // ---- incoming ----

  function onEnvelope(data: string) {
    let env: unknown;
    try {
      env = JSON.parse(data);
    } catch {
      return;
    }
    if (!isObject(env) || typeof env.ns !== "string") return;
    const room = held.get(env.ns);
    if (!room || room.state === "queued") return;
    // The server's count of hidden viewers, sent whenever it may have changed.
    // It has no sender; the join snapshot sets it first, and a count that
    // arrives while joining is newer than that snapshot or equal to it.
    if (env.t === "count") {
      if (typeof env.count === "number" && Number.isFinite(env.count) && env.count >= 0 && env.count !== room.count) {
        room.count = env.count;
        if (room.state !== "joining") schedulePresence(room);
      }
      return;
    }
    const from = env.from;
    if (!isObject(from) || typeof from.conn !== "string") return;
    if (from.conn === conn) return;
    if (env.t === "msg") {
      opts.onEvent(room.ns, {
        kind: "message",
        from: {
          conn: from.conn,
          peer: typeof from.peer === "string" ? from.peer : "",
          name: typeof from.name === "string" ? from.name : null,
          owner: from.owner === true,
        },
        data: env.data,
        seq: typeof env.seq === "number" ? env.seq : 0,
        ts: typeof env.ts === "number" ? env.ts : 0,
      });
      return;
    }
    if (env.t !== "presence" && env.t !== "leave") return;
    if (room.state === "joining") {
      // Subscribed before the snapshot is read: hold these and replay the
      // newer ones on top of it.
      room.buffer.push(env);
      if (room.buffer.length > MAX_BUFFER) room.buffer.shift();
      return;
    }
    if (applyEnvelope(room, env)) schedulePresence(room);
  }

  /** Version rules: keep the highest per conn; a leave removes unless a higher version comes later. */
  function applyEnvelope(room: Room, env: Record<string, unknown>): boolean {
    const from = env.from as Record<string, unknown>;
    const c = from.conn as string;
    const v = typeof env.v === "number" && Number.isFinite(env.v) ? env.v : 0;
    const cur = room.peers.get(c);
    const tomb = room.tombs.get(c);
    if (env.t === "presence") {
      if (cur && v <= cur.v) return false;
      if (tomb !== undefined && v <= tomb) return false;
      room.tombs.delete(c);
      room.peers.set(c, makePeer(from, env.state, v));
      return true;
    }
    if (cur && v < cur.v) return false;
    room.peers.delete(c);
    room.tombs.set(c, Math.max(v, tomb ?? -Infinity));
    if (room.tombs.size > MAX_TOMBS) room.tombs.delete(room.tombs.keys().next().value as string);
    return cur !== undefined;
  }

  // ---- outgoing ----

  function joinItem(room: Room): QueueItem {
    const token = room.joinToken;
    return {
      op: { op: "join", ns: room.ns },
      entry: room,
      settle: (r) => onJoinResult(room, token, r),
      // The join is retried on the next stream; nothing to settle now.
      fail: () => {
        if (room.joinToken === token && held.get(room.ns) === room) room.state = "queued";
      },
    };
  }

  function onJoinResult(room: Room, token: number, r: RoomOpResult) {
    if (room.joinToken !== token || held.get(room.ns) !== room) return;
    if (!r.ok) {
      if (FINAL_CODES.has(r.code)) return finalClose(r.code, r.message);
      held.delete(room.ns);
      room.reject(roomError(r.code, r.message, 200, r.retryAfterMs));
      emitStatus(room.ns, { state: "closed", reason: r.code });
      for (const w of room.waiters.splice(0)) w.resolve();
      return;
    }
    room.state = "joined";
    const self = isObject(r.self) && typeof r.self.conn === "string" ? makePeer(r.self, r.self.state, r.self.v) : null;
    room.self = self;
    room.count = typeof r.count === "number" ? r.count : 0;
    // The snapshot replaces what this tab knew: peers that left while it was
    // away are gone from it.
    room.peers = new Map();
    room.tombs = new Map();
    if (Array.isArray(r.peers)) {
      for (const p of r.peers) {
        if (isObject(p) && typeof p.conn === "string" && p.conn !== conn) room.peers.set(p.conn, makePeer(p, p.state, p.v));
      }
    }
    for (const env of room.buffer.splice(0)) applyEnvelope(room, env);
    const peers = peerList(room);
    if (!room.joinedOnce) {
      room.joinedOnce = true;
      emitStatus(room.ns, { state: "open" });
      opts.onPeers?.(room.ns, peers, room.count);
      room.resolve({
        self: { ...(self ?? makePeer({ conn: conn ?? "" }, {}, 0)), visible: visible === true },
        peers,
        count: room.count,
      });
    } else {
      // Something may have been missed while the stream was down.
      emitStatus(room.ns, { state: "open", gap: true });
      schedulePresence(room);
    }
  }

  function presenceItem(room: Room): QueueItem | null {
    const target = room.desired;
    const patch: Record<string, unknown> = {};
    for (const k of Object.keys(room.sent)) if (!(k in target)) patch[k] = null;
    for (const k of Object.keys(target)) {
      if (room.forceFull || !sameJson(target[k], room.sent[k])) patch[k] = target[k];
    }
    const waiters = room.waiters.splice(0);
    room.dirty = false;
    room.forceFull = false;
    if (Object.keys(patch).length === 0) {
      for (const w of waiters) w.resolve();
      return null;
    }
    const snapshot = structuredClone(target);
    const at = epoch;
    room.presenceInFlight = true;
    return {
      op: { op: "presence", ns: room.ns, patch },
      settle: (r) => {
        room.presenceInFlight = false;
        if (r.ok) {
          if (at === epoch) room.sent = snapshot;
          for (const w of waiters) w.resolve();
          return;
        }
        const err = roomError(r.code, r.message, 200, r.retryAfterMs);
        for (const w of waiters) w.reject(err);
        // Refused (too large, invalid): go back to what the server has, unless
        // the page has already set something newer, which gets its own try.
        // NOT_VISIBLE keeps it: it is sent once the viewer turns visible.
        if (r.code !== "NOT_VISIBLE" && !room.dirty) room.desired = structuredClone(room.sent);
      },
      fail: (err) => {
        room.presenceInFlight = false;
        for (const w of waiters) w.reject(err);
        // Never reached the server: send the same state again later.
        room.dirty = true;
      },
    };
  }

  function scheduleFlush() {
    if (disposed || finalReason || inflight || flushTimer) return;
    const delay = Math.max(0, lastPostAt + ROOM_FLUSH_MS - now(), postRetryAt - now());
    flushTimer = setTimer(flush, delay);
  }

  function flush() {
    flushTimer = null;
    if (disposed || finalReason || inflight || streamState !== "open" || !conn) return;
    const items: QueueItem[] = [];
    while (fifo.length > 0 && items.length < ROOM_MAX_OPS) {
      const item = fifo.shift()!;
      if (item.op.op === "join" && item.entry) item.entry.state = "joining";
      items.push(item);
    }
    // Presence from a hidden tab or a hidden viewer stays local until it can be seen.
    if (!hidden() && visible) {
      for (const room of held.values()) {
        if (items.length >= ROOM_MAX_OPS) break;
        if (!(room.dirty || room.forceFull) || room.state === "queued") continue;
        const item = presenceItem(room);
        if (item) items.push(item);
      }
    }
    if (items.length === 0) return;
    inflight = true;
    lastPostAt = now();
    const ops = items.map((i) => i.op);
    opts.postOps(conn, ops).then(
      (results) => {
        if (disposed) return;
        inflight = false;
        items.forEach((item, i) => {
          const r = results[i];
          if (finalReason) item.settle({ ok: false, code: finalReason, message: finalReason });
          else item.settle(isObject(r) && typeof r.ok === "boolean" ? (r as RoomOpResult) : { ok: false, code: "UPSTREAM_ERROR", message: "No result for this op" });
        });
        if (fifo.length > 0 || [...held.values()].some((r) => r.dirty || r.forceFull)) scheduleFlush();
      },
      (err: unknown) => {
        if (disposed) return;
        inflight = false;
        onPostError(err, items);
      }
    );
  }

  function onPostError(err: unknown, items: QueueItem[]) {
    const e = err instanceof SpaceApiError ? err : roomError("UPSTREAM_ERROR", "Network request failed");
    if (e.status === 401 || e.status === 403 || e.status === 404 || FINAL_CODES.has(e.code)) {
      finalClose(e.code, e.message);
      for (const item of items) item.fail(e);
      return;
    }
    for (const item of items) item.fail(e);
    if (e.code === "CONN_GONE" || e.status === 410) {
      // The server forgot this conn: start over with a new one.
      lastConn = null;
      restartStream();
      return;
    }
    // Possibly delivered (a network failure after the server acted), so sends
    // are not repeated; joins and presence are, after a pause.
    postRetryAt = now() + ROOM_BACKOFF_MIN_MS * 2;
    const rejoin = [...held.values()]
      .filter((room) => room.state === "queued" && !fifo.some((i) => i.entry === room && i.op.op === "join"))
      .map(joinItem);
    fifo = [...rejoin, ...fifo];
    scheduleFlush();
  }

  function finalClose(code: string, message: string) {
    if (finalReason || disposed) return;
    finalReason = code;
    generation += 1;
    abort?.abort();
    abort = null;
    streamState = "idle";
    clearTimers();
    const err = roomError(code, message);
    for (const item of fifo.splice(0)) item.fail(err);
    for (const room of held.values()) {
      room.reject(err);
      for (const w of room.waiters.splice(0)) w.reject(err);
      emitStatus(room.ns, { state: "closed", reason: code });
    }
    held.clear();
    opts.onClosed?.(code);
  }

  function clearTimers() {
    for (const t of [flushTimer, reconnectTimer, hiddenTimer]) if (t) clearTimer(t);
    flushTimer = reconnectTimer = hiddenTimer = null;
  }

  // ---- API ----

  function gone(): Promise<never> | null {
    if (finalReason) return Promise.reject(roomError(finalReason, finalReason));
    if (disposed) return Promise.reject(roomError("ROOM_UNAVAILABLE", "The Space was closed"));
    return null;
  }

  function heldRoom(ns: string): Room | Promise<never> {
    const room = held.get(ns);
    return room ?? Promise.reject(roomError("INVALID_ARGS", "Join the room before using it"));
  }

  function join(ns: string): Promise<RoomJoinResult> {
    const stop = gone();
    if (stop) return stop;
    if (typeof ns !== "string" || ns.length < 1 || ns.length > ROOM_MAX_NS || CONTROL.test(ns)) {
      return Promise.reject(roomError("INVALID_ARGS", `A namespace is 1 to ${ROOM_MAX_NS} characters with no control characters`));
    }
    const existing = held.get(ns);
    if (existing) return existing.promise;
    if (held.size >= ROOM_MAX_ROOMS) {
      return Promise.reject(roomError("ROOM_LIMIT", `At most ${ROOM_MAX_ROOMS} rooms per tab`));
    }
    let resolve!: (r: RoomJoinResult) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<RoomJoinResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // The caller may never look; a refused join must not be an unhandled rejection.
    promise.catch(() => {});
    const room: Room = {
      ns,
      state: "queued",
      joinedOnce: false,
      joinToken: 0,
      promise,
      resolve,
      reject,
      self: null,
      peers: new Map(),
      tombs: new Map(),
      count: 0,
      buffer: [],
      rafPending: false,
      desired: {},
      sent: {},
      dirty: false,
      forceFull: false,
      presenceInFlight: false,
      waiters: [],
    };
    held.set(ns, room);
    fifo.push(joinItem(room));
    if (streamState !== "open") emitStatus(ns, { state: "connecting" });
    ensureStream();
    scheduleFlush();
    return promise;
  }

  function leave(ns: string): Promise<void> {
    if (disposed || finalReason) return Promise.resolve();
    const room = held.get(ns);
    if (!room) return Promise.resolve();
    held.delete(ns);
    for (const w of room.waiters.splice(0)) w.resolve();
    room.reject(roomError("ROOM_LEFT", "The room was left before it was joined"));
    const queuedJoin = fifo.findIndex((i) => i.entry === room && i.op.op === "join");
    if (queuedJoin !== -1) {
      fifo.splice(queuedJoin, 1);
      // Never reached the server: nothing to leave.
      if (!room.joinedOnce) return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      // Best effort: a leave that fails is cleaned up by the server's grace.
      fifo.push({ op: { op: "leave", ns }, settle: () => resolve(), fail: () => resolve() });
      scheduleFlush();
    });
  }

  function setPresence(ns: string, patch: Record<string, unknown> | null): Promise<void> {
    const stop = gone();
    if (stop) return stop;
    const room = heldRoom(ns);
    if (room instanceof Promise) return room;
    if (patch !== null && !isObject(patch)) return Promise.reject(roomError("INVALID_DATA", "Presence is a plain object or null"));
    const next: Record<string, unknown> = patch === null ? {} : { ...room.desired };
    if (patch !== null) {
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete next[k];
        else next[k] = v;
      }
    }
    room.desired = next;
    if (visible === false) {
      return Promise.reject(roomError("NOT_VISIBLE", "Turn on Visible in the portal to share presence"));
    }
    if (hidden()) {
      // Not sent while the tab is hidden; the latest state goes out when it is visible again.
      room.dirty = true;
      return Promise.resolve();
    }
    const unchanged =
      !room.forceFull &&
      !room.presenceInFlight &&
      Object.keys(next).length === Object.keys(room.sent).length &&
      Object.keys(next).every((k) => sameJson(next[k], room.sent[k]));
    if (unchanged) {
      room.dirty = false;
      for (const w of room.waiters.splice(0)) w.resolve();
      return Promise.resolve();
    }
    room.dirty = true;
    return new Promise<void>((resolve, reject) => {
      room.waiters.push({ resolve, reject });
      scheduleFlush();
    });
  }

  function send(ns: string, data: unknown): Promise<void> {
    const stop = gone();
    if (stop) return stop;
    const room = heldRoom(ns);
    if (room instanceof Promise) return room;
    if (data === undefined) return Promise.reject(roomError("INVALID_DATA", "A message is a JSON value"));
    if (visible === false) return Promise.reject(roomError("NOT_VISIBLE", "Turn on Visible in the portal to send messages"));
    if (fifo.filter((i) => i.op.op === "send").length >= ROOM_MAX_QUEUED_SENDS) {
      return Promise.reject(roomError("RATE_LIMITED", "Too many messages waiting to be sent", 0, ROOM_FLUSH_MS));
    }
    return new Promise<void>((resolve, reject) => {
      fifo.push({
        op: { op: "send", ns, data },
        settle: (r) => (r.ok ? resolve() : reject(roomError(r.code, r.message, 200, r.retryAfterMs))),
        fail: reject,
      });
      scheduleFlush();
    });
  }

  function setVisibility(nextVisible: boolean, name: string | null): Promise<{ name: string | null }> {
    const stop = gone();
    if (stop) return stop;
    // No stream yet: identity() is read when it opens, so there is nothing to tell the server.
    if (streamState === "idle") return Promise.resolve({ name: nextVisible ? name : null });
    const op: RoomOp = { op: "visibility", visible: nextVisible, ...(nextVisible && name ? { name } : {}) };
    return new Promise((resolve, reject) => {
      fifo.push({
        op,
        settle: (r) => {
          if (!r.ok) return reject(roomError(r.code, r.message, 200, r.retryAfterMs));
          const settled = typeof r.name === "string" ? r.name : null;
          visible = nextVisible;
          for (const room of held.values()) {
            if (room.self) room.self = { ...room.self, name: nextVisible ? settled : null };
            // Turning visible publishes an empty state: send this tab's again.
            if (nextVisible) room.forceFull = true;
            schedulePresence(room);
          }
          resolve({ name: settled });
          scheduleFlush();
        },
        fail: reject,
      });
      scheduleFlush();
    });
  }

  function visibilityChanged() {
    if (disposed || finalReason) return;
    if (hidden()) {
      if (!hiddenTimer && held.size > 0) hiddenTimer = setTimer(onHiddenTooLong, ROOM_HIDDEN_CLOSE_MS);
      return;
    }
    if (hiddenTimer) {
      clearTimer(hiddenTimer);
      hiddenTimer = null;
    }
    if (pausedHidden) {
      pausedHidden = false;
      attempt = 0;
      ensureStream();
    }
    scheduleFlush();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    generation += 1;
    abort?.abort();
    abort = null;
    streamState = "idle";
    clearTimers();
    fifo = [];
    held.clear();
  }

  // The shell marks its own entry in the presence strip with this.
  const currentConn = () => conn;

  return { join, leave, setPresence, send, setVisibility, visibilityChanged, dispose, currentConn };
}
