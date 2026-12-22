import { Redis } from "ioredis";

/**
 * The Redis the room tests run against: REDIS_TEST_URL when set (CI sets it,
 * and an unreachable one fails the run instead of skipping), else a local
 * redis://127.0.0.1:6379 when one answers PING, else null (the Redis blocks
 * are skipped, and say so in their name).
 */
export async function redisTestUrl(): Promise<string | null> {
  const explicit = process.env.REDIS_TEST_URL;
  const url = explicit ?? "redis://127.0.0.1:6379";
  const r = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null, connectTimeout: 500 });
  r.on("error", () => {});
  try {
    await r.connect();
    await r.ping();
    return url;
  } catch (e) {
    if (explicit) throw new Error(`REDIS_TEST_URL=${explicit} is set but Redis did not answer: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  } finally {
    r.disconnect();
  }
}

/** Delete every key under `prefix`, so a test run leaves nothing behind. */
export async function deletePrefix(url: string, prefix: string): Promise<void> {
  const r = new Redis(url, { maxRetriesPerRequest: 1 });
  r.on("error", () => {});
  try {
    let cursor = "0";
    do {
      const [next, keys] = await r.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 500);
      cursor = next;
      if (keys.length > 0) await r.del(...keys);
    } while (cursor !== "0");
  } finally {
    r.disconnect();
  }
}

export async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}
