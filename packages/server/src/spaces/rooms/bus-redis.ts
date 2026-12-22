// The Redis RoomBus. One command connection and one subscriber connection per
// process, whatever the number of rooms and streams. Calls fail fast while
// Redis is down (no offline queue, one retry), so a request answers
// ROOM_UNAVAILABLE instead of hanging; the rest of the Space keeps working.
//
// Layout, all under the instance prefix: channel room:<roomKey>, control
// channel rooms:ctl, ZSET room:<roomKey>:m (conn -> last seen) and HASH
// room:<roomKey>:s (conn -> json), both expiring an hour after the last
// write, conn records conn:<id> (PX ttl), counters rate:<key>:<window>.
import { Redis } from "ioredis";
import type { RoomBus, RoomMember } from "./bus";

const ROOM_TTL_MS = 60 * 60 * 1000;

// Pop the stale members and their json in one step, so two processes pruning
// the same room never both report (and announce) the same leave.
const PRUNE = `
local stale = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', '(' .. ARGV[1])
local out = {}
for _, c in ipairs(stale) do
  if redis.call('ZREM', KEYS[1], c) == 1 then
    local j = redis.call('HGET', KEYS[2], c)
    redis.call('HDEL', KEYS[2], c)
    table.insert(out, c)
    table.insert(out, j or '')
  end
end
return out
`;

export function createRedisBus(url: string, opts: { prefix: string }): RoomBus {
  const prefix = opts.prefix;
  const common = {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    // Subscriptions are restored by hand on every "ready" (below), from the
    // handler map, which is the one source of truth.
    autoResubscribe: false,
    retryStrategy: (times: number) => Math.min(times * 200, 5000),
  };
  const pub = new Redis(url, common);
  const sub = new Redis(url, common);
  const handlers = new Map<string, Set<(p: string) => void>>();
  const pending = new Set<Promise<unknown>>();
  let closed = false;

  // One line per outage, not one per retry.
  let down = false;
  const onError = (e: Error) => {
    if (down || closed) return;
    down = true;
    console.error(`[rooms] redis unavailable: ${e.message}`);
  };
  pub.on("error", onError);
  sub.on("error", onError);
  const onReady = () => {
    if (pub.status === "ready" && sub.status === "ready" && down) {
      down = false;
      console.error("[rooms] redis connected again");
    }
  };
  pub.on("ready", onReady);

  const track = <T>(p: Promise<T>) => {
    const q = p.catch(() => undefined);
    pending.add(q);
    void q.finally(() => pending.delete(q));
  };

  sub.on("ready", () => {
    onReady();
    const channels = [...handlers.keys()].map((c) => prefix + c);
    if (channels.length > 0) track(sub.subscribe(...channels));
  });
  sub.on("message", (channel: string, message: string) => {
    if (!channel.startsWith(prefix)) return;
    const set = handlers.get(channel.slice(prefix.length));
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(message);
      } catch (e) {
        console.error(`[rooms] handler failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  });

  const k = (key: string) => prefix + key;
  const waitReady = (r: Redis, ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (r.status === "ready") return resolve();
      const t = setTimeout(() => {
        r.off("ready", ok);
        reject(new Error("Redis is not ready"));
      }, ms);
      t.unref?.();
      const ok = () => {
        clearTimeout(t);
        resolve();
      };
      r.once("ready", ok);
    });

  return {
    kind: "redis",
    available: () => !closed && pub.status === "ready" && sub.status === "ready",
    async ready() {
      await waitReady(pub, 5000);
      await waitReady(sub, 5000);
      await Promise.all([...pending]);
    },
    async publish(channel, payload) {
      await pub.publish(k(channel), payload);
    },
    subscribe(channel, onMessage) {
      const fn = (p: string) => onMessage(p);
      let set = handlers.get(channel);
      if (!set) {
        handlers.set(channel, (set = new Set()));
        // Not ready yet: the "ready" handler subscribes everything in the map.
        if (sub.status === "ready") track(sub.subscribe(k(channel)));
      }
      set.add(fn);
      let on = true;
      return () => {
        if (!on) return;
        on = false;
        const s = handlers.get(channel);
        if (!s) return;
        s.delete(fn);
        if (s.size === 0) {
          handlers.delete(channel);
          if (sub.status === "ready") track(sub.unsubscribe(k(channel)));
        }
      };
    },
    async putMember(room, conn, json, now) {
      const m = k(`room:${room}:m`);
      const s = k(`room:${room}:s`);
      await pub.multi().hset(s, conn, json).zadd(m, now, conn).pexpire(m, ROOM_TTL_MS).pexpire(s, ROOM_TTL_MS).exec();
    },
    async touchMember(room, conn, now) {
      const m = k(`room:${room}:m`);
      const s = k(`room:${room}:s`);
      await pub.multi().zadd(m, "XX", now, conn).pexpire(m, ROOM_TTL_MS).pexpire(s, ROOM_TTL_MS).exec();
    },
    async dropMember(room, conn) {
      await pub.multi().zrem(k(`room:${room}:m`), conn).hdel(k(`room:${room}:s`), conn).exec();
    },
    async members(room, since) {
      const conns = await pub.zrangebyscore(k(`room:${room}:m`), since, "+inf");
      if (conns.length === 0) return [];
      const jsons = await pub.hmget(k(`room:${room}:s`), ...conns);
      const out: RoomMember[] = [];
      conns.forEach((conn, i) => {
        const json = jsons[i];
        if (typeof json === "string") out.push({ conn, json });
      });
      return out;
    },
    async prune(room, before) {
      const flat = (await pub.eval(PRUNE, 2, k(`room:${room}:m`), k(`room:${room}:s`), String(before))) as string[];
      const out: RoomMember[] = [];
      for (let i = 0; i + 1 < flat.length; i += 2) out.push({ conn: flat[i], json: flat[i + 1] });
      return out;
    },
    async putConn(conn, json, ttlMs) {
      await pub.set(k(`conn:${conn}`), json, "PX", Math.max(1, Math.round(ttlMs)));
    },
    async touchConn(conn, ttlMs) {
      await pub.pexpire(k(`conn:${conn}`), Math.max(1, Math.round(ttlMs)));
    },
    async getConn(conn) {
      return pub.get(k(`conn:${conn}`));
    },
    async dropConn(conn) {
      await pub.del(k(`conn:${conn}`));
    },
    async hit(key, limit, windowMs, now) {
      const window = Math.floor(now / windowMs);
      const rk = k(`rate:${key}:${window}`);
      const res = await pub.multi().incr(rk).pexpire(rk, windowMs * 2).exec();
      const n = Number(res?.[0]?.[1] ?? 0);
      const allowed = n <= limit;
      return { allowed, retryAfterMs: allowed ? 0 : (window + 1) * windowMs - now };
    },
    async close() {
      closed = true;
      handlers.clear();
      pub.disconnect();
      sub.disconnect();
    },
  };
}
