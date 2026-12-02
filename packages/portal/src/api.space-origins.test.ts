import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { setAdminSpaceOrigins } from "./api";

const fetchMock = vi.fn();
const LIST = [{ origin: "https://player.example.com", uses: ["embed"] as const, added_by: "admin@example.com", added_at: 1 }];

beforeEach(() => {
  localStorage.setItem("awb_token", "tok-abc");
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe("setAdminSpaceOrigins", () => {
  it("PUTs the list and reads the server's { space_origins } answer", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ space_origins: LIST }) });
    const out = await setAdminSpaceOrigins([{ origin: "https://player.example.com", uses: ["embed"] }]);
    expect(out).toEqual(LIST);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/admin\/space-origins$/);
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body)).toEqual({ origins: [{ origin: "https://player.example.com", uses: ["embed"] }] });
  });

  it("shows the server's readable message, not its error code, on a 400", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: "invalid_origins", message: 'entry 1 "http://x.com": must use https' }),
    });
    await expect(setAdminSpaceOrigins([])).rejects.toThrow('entry 1 "http://x.com": must use https');
  });

  it("falls back to the error code when there is no message", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: "invalid_body" }) });
    await expect(setAdminSpaceOrigins([])).rejects.toThrow("invalid_body");
  });
});
