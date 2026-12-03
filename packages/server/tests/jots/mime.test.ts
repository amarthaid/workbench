import { describe, it, expect } from "vitest";
import { contentType } from "../../src/jots/mime";

describe("jots/mime", () => {
  it("maps known extensions", () => {
    expect(contentType("a/index.html")).toBe("text/html; charset=utf-8");
    expect(contentType("app.js")).toBe("text/javascript; charset=utf-8");
    expect(contentType("data.json")).toBe("application/json; charset=utf-8");
    expect(contentType("logo.svg")).toBe("image/svg+xml");
  });
  it("maps media, captions, modern images and fonts", () => {
    const want: Record<string, string> = {
      "explainer.mp4": "video/mp4",
      "clip.M4V": "video/mp4",
      "clip.webm": "video/webm",
      "clip.mov": "video/quicktime",
      "clip.ogv": "video/ogg",
      "voice.mp3": "audio/mpeg",
      "voice.m4a": "audio/mp4",
      "voice.wav": "audio/wav",
      "voice.ogg": "audio/ogg",
      "voice.oga": "audio/ogg",
      "captions.vtt": "text/vtt; charset=utf-8",
      "photo.webp": "image/webp",
      "photo.avif": "image/avif",
      "font.woff2": "font/woff2",
    };
    for (const [file, type] of Object.entries(want)) expect(contentType(file), file).toBe(type);
  });
  it("falls back to octet-stream", () => {
    expect(contentType("file.unknownext")).toBe("application/octet-stream");
  });
});
