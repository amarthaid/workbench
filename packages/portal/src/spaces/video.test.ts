import { describe, it, expect } from "vitest";
import { toEmbedUrl, isAllowedEmbed } from "./video";

const YT = (id: string, q = "") => ({ url: `https://www.youtube-nocookie.com/embed/${id}${q}`, provider: "youtube" });

describe("toEmbedUrl", () => {
  it.each([
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", YT("dQw4w9WgXcQ")],
    ["https://youtube.com/watch?v=dQw4w9WgXcQ&list=PL1", YT("dQw4w9WgXcQ")],
    ["https://m.youtube.com/watch?v=dQw4w9WgXcQ", YT("dQw4w9WgXcQ")],
    ["https://youtu.be/dQw4w9WgXcQ", YT("dQw4w9WgXcQ")],
    ["https://youtu.be/dQw4w9WgXcQ?t=90", YT("dQw4w9WgXcQ", "?start=90")],
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&start=15", YT("dQw4w9WgXcQ", "?start=15")],
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s", YT("dQw4w9WgXcQ")],
    ["https://www.youtube.com/embed/dQw4w9WgXcQ", YT("dQw4w9WgXcQ")],
    ["https://www.youtube.com/shorts/dQw4w9WgXcQ", YT("dQw4w9WgXcQ")],
    ["https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ", YT("dQw4w9WgXcQ")],
    ["https://vimeo.com/76979871", { url: "https://player.vimeo.com/video/76979871", provider: "vimeo" }],
    ["https://vimeo.com/76979871/abc123def", { url: "https://player.vimeo.com/video/76979871?h=abc123def", provider: "vimeo" }],
    ["https://player.vimeo.com/video/76979871?h=abc123def", { url: "https://player.vimeo.com/video/76979871?h=abc123def", provider: "vimeo" }],
    ["https://player.vimeo.com/video/76979871", { url: "https://player.vimeo.com/video/76979871", provider: "vimeo" }],
    ["https://drive.google.com/file/d/1AbC_dEf-9/view?usp=sharing", { url: "https://drive.google.com/file/d/1AbC_dEf-9/preview", provider: "drive" }],
    ["https://drive.google.com/file/d/1AbC_dEf-9/preview", { url: "https://drive.google.com/file/d/1AbC_dEf-9/preview", provider: "drive" }],
    ["https://www.loom.com/share/abc123def456", { url: "https://www.loom.com/embed/abc123def456", provider: "loom" }],
    ["https://loom.com/embed/abc123def456", { url: "https://www.loom.com/embed/abc123def456", provider: "loom" }],
    ["https://media.example.com/tutorial.mp4", { url: "https://media.example.com/tutorial.mp4", provider: "media.example.com" }],
  ])("maps %s", (input, expected) => {
    expect(toEmbedUrl(input)).toEqual(expected);
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,<script>1</script>",
    "http://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "//www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://user:pw@www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://user@media.example.com/x",
    "https://media.example.com:8443/x",
    "https://media.example.com\u0000.evil.example/x",
    "https://media.example.com/x\ny",
    "https://www.youtube.com/watch?v=short",
    "https://www.youtube.com/watch?v=" + "a".repeat(21),
    "https://www.youtube.com/watch?v=dQw4w9WgXc<",
    "https://www.youtube.com/",
    "https://vimeo.com/notanumber",
    "https://drive.google.com/drive/folders/abc",
    "https://www.loom.com/",
    "",
    "not a url",
  ])("rejects %j", (input) => {
    expect(toEmbedUrl(input)).toBeNull();
  });

  it("treats lookalike hosts as generic, never as the provider", () => {
    expect(toEmbedUrl("https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ")).toEqual({
      url: "https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ",
      provider: "youtube.com.evil.example",
    });
    expect(toEmbedUrl("https://youtu.be.evil.example/dQw4w9WgXcQ")?.provider).toBe("youtu.be.evil.example");
    expect(toEmbedUrl("https://notvimeo.com/76979871")?.provider).toBe("notvimeo.com");
  });
});

describe("isAllowedEmbed", () => {
  const list = ["https://www.youtube-nocookie.com", "https://cdn.example.com/videos/"];
  it.each([
    ["https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ", true],
    ["https://WWW.YouTube-NoCookie.com/embed/dQw4w9WgXcQ", true],
    ["https://cdn.example.com/videos/a.mp4", true],
    ["https://cdn.example.com/other/a.mp4", false],
    ["https://sub.www.youtube-nocookie.com/embed/x", false],
    ["https://youtube-nocookie.com/embed/x", false],
    ["https://www.youtube-nocookie.com.evil.example/embed/x", false],
    ["http://www.youtube-nocookie.com/embed/x", false],
    ["https://www.youtube-nocookie.com:8443/embed/x", false],
    ["https://user@www.youtube-nocookie.com/embed/x", false],
    ["not a url", false],
  ])("%s -> %s", (url, ok) => {
    expect(isAllowedEmbed(url, list)).toBe(ok);
  });
  it("allows nothing from an empty list", () => {
    expect(isAllowedEmbed("https://www.youtube-nocookie.com/embed/x", [])).toBe(false);
  });
  it("ignores malformed entries", () => {
    expect(isAllowedEmbed("https://a.example/x", ["garbage", "http://a.example"])).toBe(false);
  });
});
