import { describe, it, expect, vi } from "vitest";
import { listAttachments, getAttachment } from "../../plugins/asana/tools/index";

// Synthetic data only.
function recordingCtx(reply: unknown) {
  const urls: string[] = [];
  const http = vi.fn(async (url: string) => {
    urls.push(url);
    return { status: 200, json: async () => reply };
  });
  return { ctx: { http } as any, urls };
}

const param = (url: string, name: string) => new URL(url).searchParams.get(name);

describe("asana_list_attachments", () => {
  const upstream = {
    data: [
      {
        gid: "9001",
        name: "spec.pdf",
        resource_type: "attachment",
        resource_subtype: "asana",
        size: 2048,
        created_at: "2026-11-01T10:00:00.000Z",
        download_url: "https://example.com/dl/abc",
        permanent_url: "https://example.com/perm/abc",
        host: "asana",
      },
    ],
    next_page: { offset: "off-2", path: "/x", uri: "https://example.com/x" },
  };

  it("queries by parent with a limit and slim opt_fields", async () => {
    const { ctx, urls } = recordingCtx(upstream);
    await listAttachments.handler(ctx, { parentGid: "123", limit: 25 });
    expect(urls[0].startsWith("https://app.asana.com/api/1.0/attachments?")).toBe(true);
    expect(param(urls[0], "parent")).toBe("123");
    expect(param(urls[0], "limit")).toBe("25");
    expect(param(urls[0], "opt_fields")).toContain("download_url");
    expect(param(urls[0], "offset")).toBeNull();
  });

  it("shapes rows and passes next_offset", async () => {
    const { ctx } = recordingCtx(upstream);
    const out: any = await listAttachments.handler(ctx, { parentGid: "123", limit: 25, offset: "off-1" });
    expect(out).toEqual({
      attachments: [
        {
          gid: "9001",
          name: "spec.pdf",
          resource_subtype: "asana",
          size: 2048,
          created_at: "2026-11-01T10:00:00.000Z",
          download_url: "https://example.com/dl/abc",
          permanent_url: "https://example.com/perm/abc",
          host: "asana",
        },
      ],
      next_offset: "off-2",
    });
  });

  it("omits download urls that are absent (external attachments) and handles empty lists", async () => {
    const { ctx } = recordingCtx({ data: [{ gid: "1", name: "link", resource_subtype: "external", host: "box" }] });
    const out: any = await listAttachments.handler(ctx, { parentGid: "123", limit: 25 });
    expect(out.attachments[0]).not.toHaveProperty("download_url");
    expect(out.attachments[0].host).toBe("box");
    const empty = recordingCtx({ data: [] });
    expect(await listAttachments.handler(empty.ctx, { parentGid: "123", limit: 25 })).toEqual({ attachments: [] });
  });

  it("returns the body untouched on an API error", async () => {
    const { ctx } = recordingCtx({ errors: [{ message: "nope" }] });
    const out: any = await listAttachments.handler(ctx, { parentGid: "x", limit: 25 });
    expect(out.errors[0].message).toBe("nope");
  });

  it("is a read tool", () => {
    expect(listAttachments.effect).toBe("read");
    expect(listAttachments.name).toBe("asana_list_attachments");
  });
});

describe("asana_get_attachment", () => {
  it("encodes the gid and shapes the attachment", async () => {
    const { ctx, urls } = recordingCtx({
      data: {
        gid: "9001",
        name: "spec.pdf",
        resource_subtype: "asana",
        size: 2048,
        created_at: "2026-11-01T10:00:00.000Z",
        download_url: "https://example.com/dl/abc",
        permanent_url: "https://example.com/perm/abc",
        host: "asana",
        content_type: "application/pdf",
        created_by: { gid: "5", name: "Test User", resource_type: "user" },
        parent: { gid: "123", name: "Launch", resource_type: "task" },
        view_url: "https://example.com/view",
      },
    });
    const out: any = await getAttachment.handler(ctx, { attachmentGid: "90/01" });
    expect(urls[0].startsWith("https://app.asana.com/api/1.0/attachments/90%2F01?")).toBe(true);
    expect(param(urls[0], "opt_fields")).toContain("content_type");
    expect(out).toEqual({
      gid: "9001",
      name: "spec.pdf",
      resource_subtype: "asana",
      size: 2048,
      content_type: "application/pdf",
      created_at: "2026-11-01T10:00:00.000Z",
      created_by: "Test User",
      parent: { gid: "123", name: "Launch" },
      download_url: "https://example.com/dl/abc",
      permanent_url: "https://example.com/perm/abc",
      host: "asana",
    });
  });

  it("throws on an Asana error", async () => {
    const { ctx } = recordingCtx({ errors: [{ message: "attachment: Unknown object: 1" }] });
    await expect(getAttachment.handler(ctx, { attachmentGid: "1" })).rejects.toThrow("Unknown object");
  });

  it("warns in its description that download_url is short-lived", () => {
    expect(getAttachment.description).toMatch(/short-lived|expires/i);
    expect(getAttachment.effect).toBe("read");
  });
});
