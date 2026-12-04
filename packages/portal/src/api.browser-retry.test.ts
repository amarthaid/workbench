import { describe, it, expect, vi } from "vitest";
import { fetchRetryingBrowserStart } from "./api";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

describe("fetchRetryingBrowserStart", () => {
  it("retries a browser that is busy on another server, with a growing pause", async () => {
    const answers = [
      json(409, { error: "BROWSER_BUSY_ELSEWHERE", retryable: true }, { "Retry-After": "2" }),
      json(503, { error: "BROWSER_SHUTTING_DOWN", retryable: true }, { "Retry-After": "1" }),
      json(200, { type: "cookie" }),
    ];
    const doFetch = vi.fn(async () => answers.shift()!);
    const sleep = vi.fn(async () => undefined);
    const res = await fetchRetryingBrowserStart(doFetch, { sleep });
    expect(res.status).toBe(200);
    expect(doFetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[2000], [2000]]);
  });

  it("gives up after the last attempt and hands back the error response", async () => {
    const doFetch = vi.fn(async () => json(409, { error: "BROWSER_BUSY_ELSEWHERE", retryable: true }));
    const res = await fetchRetryingBrowserStart(doFetch, { attempts: 3, sleep: async () => undefined });
    expect(res.status).toBe(409);
    expect(doFetch).toHaveBeenCalledTimes(3);
    await expect(res.json()).resolves.toMatchObject({ error: "BROWSER_BUSY_ELSEWHERE" });
  });

  it("does not retry any other 409", async () => {
    const doFetch = vi.fn(async () => json(409, { error: "INSTANCE_ALREADY_CONNECTED" }));
    const res = await fetchRetryingBrowserStart(doFetch, { sleep: async () => undefined });
    expect(res.status).toBe(409);
    expect(doFetch).toHaveBeenCalledOnce();
  });
});
