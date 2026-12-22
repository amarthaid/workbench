import { describe, it, expect } from "vitest";
import { WEBRTC_GUARD, withWebRtcGuard } from "../../src/spaces/webrtc-guard";

const G = `<script>${WEBRTC_GUARD}</script>`;
const inject = (s: string) => withWebRtcGuard(Buffer.from(s, "utf8")).toString("utf8");

describe("withWebRtcGuard", () => {
  it("puts the guard first when there is no doctype", () => {
    expect(inject("<p>space</p>")).toBe(`${G}<p>space</p>`);
    expect(inject("")).toBe(G);
  });

  it("keeps a leading doctype first, so the page stays in standards mode", () => {
    expect(inject("<!DOCTYPE html><html><head></head></html>")).toBe(`<!DOCTYPE html>${G}<html><head></head></html>`);
    expect(inject("<!doctype html >\n<html>")).toBe(`<!doctype html >${G}\n<html>`);
  });

  it("skips a BOM, whitespace and comments before the doctype", () => {
    expect(inject("\uFEFF  <!-- built --><!DOCTYPE html><p>x</p>")).toBe(`\uFEFF  <!-- built --><!DOCTYPE html>${G}<p>x</p>`);
  });

  it("goes first when a comment is not followed by a doctype", () => {
    expect(inject("<!-- c --><script>evil()</script>")).toBe(`${G}<!-- c --><script>evil()</script>`);
  });

  it("goes first when a script comes before the doctype", () => {
    expect(inject("<script>grab()</script><!DOCTYPE html>")).toBe(`${G}<script>grab()</script><!DOCTYPE html>`);
  });

  it("does not trust an unterminated comment or doctype", () => {
    expect(inject("<!-- never closed <script>x</script>")).toBe(`${G}<!-- never closed <script>x</script>`);
    expect(inject("<!DOCTYPE html")).toBe(`${G}<!DOCTYPE html`);
  });

  it("the guard replaces both constructors with ones that throw, and cannot be undone", () => {
    const win: Record<string, unknown> = { RTCPeerConnection: function real() {}, webkitRTCPeerConnection: function real() {} };
    new Function("window", WEBRTC_GUARD)(win);
    for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection"]) {
      const C = win[name] as new () => unknown;
      expect(() => new C()).toThrow(/WebRTC is not available/);
      const d = Object.getOwnPropertyDescriptor(win, name);
      expect(d?.configurable).toBe(false);
      expect(d?.writable).toBe(false);
    }
  });
});
