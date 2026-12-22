// The bus that carries Space rooms between processes, and the small store
// beside it (presence snapshots, conn records, a send counter). Redis in
// production (REDIS_URL); an in-process bus for a single process, dev and
// tests. Nothing here is durable: a room is best effort and ephemeral.
// Why Redis and not PostgreSQL LISTEN/NOTIFY: cursor traffic is high
// frequency, and NOTIFY takes a global lock at commit on the primary and pins
// a pool connection per process. See
// docs/superpowers/specs/2026-12-22-space-rooms-design.md.
import crypto from "node:crypto";
import { config } from "../../config";
import { createMemoryBus } from "./bus-memory";
import { createRedisBus } from "./bus-redis";

export interface RoomMember {
  conn: string;
  json: string;
}

export interface RoomBus {
  readonly kind: "memory" | "redis";
  /** False while Redis is disconnected: callers answer ROOM_UNAVAILABLE. */
  available(): boolean;
  /** Resolves once connected and every subscription so far is in place. */
  ready(): Promise<void>;
  publish(channel: string, payload: string): Promise<void>;
  /** Refcounted per channel: the last handler off unsubscribes. Returns the off function (idempotent). */
  subscribe(channel: string, onMessage: (payload: string) => void): () => void;

  // Presence snapshot per room key: member = conn, score = last seen.
  putMember(room: string, conn: string, json: string, now: number): Promise<void>;
  /** Refresh the last-seen time of a member that is still there; never adds one. */
  touchMember(room: string, conn: string, now: number): Promise<void>;
  dropMember(room: string, conn: string): Promise<void>;
  members(room: string, since: number): Promise<RoomMember[]>;
  /** Remove members not seen since `before`. Atomic: when several processes prune at once, each member is returned to one of them. */
  prune(room: string, before: number): Promise<RoomMember[]>;

  // Conn records: who owns a conn, its visibility and rooms. TTL in ms.
  putConn(conn: string, json: string, ttlMs: number): Promise<void>;
  touchConn(conn: string, ttlMs: number): Promise<void>;
  getConn(conn: string): Promise<string | null>;
  dropConn(conn: string): Promise<void>;

  /** Fixed-window counter shared by every process. */
  hit(key: string, limit: number, windowMs: number, now: number): Promise<{ allowed: boolean; retryAfterMs: number }>;
  close(): Promise<void>;
}

/** `wb:<instance>:`, so two deployments can share one Redis. The instance is derived from SESSION_SECRET, which replicas share. */
export function instancePrefix(): string {
  return `wb:${crypto.createHash("sha256").update(config.SESSION_SECRET).digest("hex").slice(0, 8)}:`;
}

let bus: RoomBus | null = null;

export function getRoomBus(): RoomBus {
  if (!bus) bus = config.REDIS_URL ? createRedisBus(config.REDIS_URL, { prefix: instancePrefix() }) : createMemoryBus();
  return bus;
}

/** Test seam: install a bus (or null to build the default again on next use). */
export function _setRoomBusForTest(b: RoomBus | null): void {
  bus = b;
}

/** Close the process bus, if one was made. Shutdown step. */
export async function closeRoomBus(): Promise<void> {
  const b = bus;
  bus = null;
  if (b) await b.close();
}

export type Usable = { ok: true } | { ok: false; reason: string };

/**
 * roomsUsable, but a bus that is still connecting gets up to `waitMs` to come
 * up. The Redis client is created by the first room request of a process, so
 * without this that request always found it connecting and answered 503.
 */
export async function roomsUsableNow(b?: RoomBus, waitMs = 2500): Promise<Usable> {
  const first = roomsUsable(b);
  if (first.ok || !config.ROOMS_ENABLED || (config.CLUSTER_ENABLED && !config.REDIS_URL)) return first;
  const bus = b ?? getRoomBus();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    bus.ready().catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
  return roomsUsable(bus);
}

/** Whether rooms can run in this process right now. Never creates a Redis connection when rooms are off. */
export function roomsUsable(b?: RoomBus): Usable {
  if (!config.ROOMS_ENABLED) return { ok: false, reason: "Rooms are turned off on this server." };
  // An in-process bus would silently split a room across workers.
  if (config.CLUSTER_ENABLED && !config.REDIS_URL) return { ok: false, reason: "Rooms need REDIS_URL when CLUSTER_ENABLED is on." };
  if (!(b ?? getRoomBus()).available()) return { ok: false, reason: "Rooms are unavailable right now." };
  return { ok: true };
}
