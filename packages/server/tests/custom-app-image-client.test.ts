import { describe, it, expect, vi } from "vitest";

const callTool = vi.fn();
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    connect = vi.fn(async () => undefined);
    callTool = callTool;
    close = vi.fn(async () => undefined);
  },
}));

import { callRemoteTool } from "../src/custom-apps/client";

describe("callRemoteTool images", () => {
  it("carries valid images as _mcpImages and refuses bad mime, over-count", async () => {
    callTool.mockResolvedValue({
      content: [
        { type: "image", mimeType: "image/jpeg", data: "AAA" },
        { type: "image", mimeType: "text/html", data: "BBB" },
        { type: "text", text: "hi" },
        ...[1, 2, 3, 4].map(() => ({ type: "image", mimeType: "image/png", data: "C" })),
      ],
    });
    const out: any = await callRemoteTool("u1", "https://mcp.example.com", {}, "shot", {});
    expect(out._mcpImages).toHaveLength(4);
    expect(out._mcpImages[0]).toEqual({ data: "AAA", mimeType: "image/jpeg" });
    expect(out._mcpImages.every((i: any) => i.mimeType.startsWith("image/"))).toBe(true);
    expect(JSON.stringify(out.content)).not.toContain('"AAA"');
    expect(out.content[1].data).toContain("refused");
    expect(out.content[2]).toEqual({ type: "text", text: "hi" });
  });

  it("returns no _mcpImages when there are none", async () => {
    callTool.mockResolvedValue({ content: [{ type: "text", text: "x" }] });
    const out: any = await callRemoteTool("u2", "https://mcp.example.com", {}, "t", {});
    expect(out).not.toHaveProperty("_mcpImages");
  });
});
