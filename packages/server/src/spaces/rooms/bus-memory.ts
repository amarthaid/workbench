// The in-process RoomBus: correct only within one process (dev, tests, a
// single replica without CLUSTER_ENABLED). Same contract as the Redis bus,
// including asynchronous delivery, so code that works here does not depend on
// a publish reaching its subscribers synchronously.
import type { RoomBus, RoomMember } from "./bus";

export function createMemoryBus(): RoomBus {
  const subs = new Map<string, Set<(p: string) => void>>();
  const rooms = new Map<string, Map<string, { json: string; score: number }>>();
  const conns = new Map<string, { json: string; expiresAt: number }>();
  const counters = new Map<string, { n: number; expiresAt: number }>();

  const liveConn = (conn: string) => {
    const c = conns.get(conn);
    if (!c) return null;
    if (c.expiresAt <= Date.now()) {
      conns.delete(conn);
      return null;
    }
    return c;
  };

  return {
    kind: "memory",
    available: () => true,
    ready: async () => {},
    async publish(channel, payload) {
      const set = subs.get(channel);
      if (!set) return;
      for (const fn of [...set]) {
        queueMicrotask(() => {
          // A handler that unsubscribed meanwhile gets nothing, as with Redis.
          if (subs.get(channel)?.has(fn)) fn(payload);
        });
      }
    },
    subscribe(channel, onMessage) {
      // A wrapper per call, so the same function subscribed twice is two subscriptions.
      const fn = (p: string) => onMessage(p);
      let set = subs.get(channel);
      if (!set) subs.set(channel, (set = new Set()));
      set.add(fn);
      let on = true;
      return () => {
        if (!on) return;
        on = false;
        const s = subs.get(channel);
        s?.delete(fn);
        if (s && s.size === 0) subs.delete(channel);
      };
    },
    async putMember(room, conn, json, now) {
      let m = rooms.get(room);
      if (!m) rooms.set(room, (m = new Map()));
      m.set(conn, { json, score: now });
    },
    async touchMember(room, conn, now) {
      const e = rooms.get(room)?.get(conn);
      if (e) e.score = now;
    },
    async dropMember(room, conn) {
      const m = rooms.get(room);
      m?.delete(conn);
      if (m && m.size === 0) rooms.delete(room);
    },
    async members(room, since) {
      const out: RoomMember[] = [];
      for (const [conn, e] of rooms.get(room) ?? []) if (e.score >= since) out.push({ conn, json: e.json });
      return out;
    },
    async prune(room, before) {
      const m = rooms.get(room);
      const out: RoomMember[] = [];
      if (!m) return out;
      for (const [conn, e] of m) {
        if (e.score < before) {
          m.delete(conn);
          out.push({ conn, json: e.json });
        }
      }
      if (m.size === 0) rooms.delete(room);
      return out;
    },
    async putConn(conn, json, ttlMs) {
      if (conns.size > 1000) for (const [c, e] of conns) if (e.expiresAt <= Date.now()) conns.delete(c);
      conns.set(conn, { json, expiresAt: Date.now() + ttlMs });
    },
    async touchConn(conn, ttlMs) {
      const c = liveConn(conn);
      if (c) c.expiresAt = Date.now() + ttlMs;
    },
    async getConn(conn) {
      return liveConn(conn)?.json ?? null;
    },
    async dropConn(conn) {
      conns.delete(conn);
    },
    async hit(key, limit, windowMs, now) {
      const window = Math.floor(now / windowMs);
      const k = `${key}:${window}`;
      // Expired windows are swept when the map grows, so it stays small.
      if (counters.size > 1000) for (const [ck, c] of counters) if (c.expiresAt <= now) counters.delete(ck);
      const c = counters.get(k) ?? { n: 0, expiresAt: (window + 2) * windowMs };
      c.n += 1;
      counters.set(k, c);
      const allowed = c.n <= limit;
      return { allowed, retryAfterMs: allowed ? 0 : (window + 1) * windowMs - now };
    },
    async close() {
      subs.clear();
      rooms.clear();
      conns.clear();
      counters.clear();
    },
  };
}
