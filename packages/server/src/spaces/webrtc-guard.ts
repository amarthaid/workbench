// Space pages must not open WebRTC connections. `connect-src` does not govern
// RTCPeerConnection, and Chromium ignores the CSP `webrtc` directive
// ("Unrecognized Content-Security-Policy directive"), so a page could gather
// ICE candidates against any STUN/TURN host it names, or hand-write an answer
// for an attacker's endpoint and open a data channel: a silent two-way exit
// past the bridge and the link allowlist. See
// docs/findings/2026-12-22-space-webrtc-exfiltration.md.
//
// The guard replaces the constructors with ones that throw, as non-writable,
// non-configurable properties, so later script cannot put them back. It only
// works if it runs before any author script, so the server puts it at the
// start of every HTML document it serves from a Space (after a leading
// doctype, so the page keeps standards mode). An about:blank child frame does
// not give the constructor back: in the sandboxed, opaque-origin page the
// child is cross-origin and its window is not readable.

export const WEBRTC_GUARD =
  '(function(){var n=["RTCPeerConnection","webkitRTCPeerConnection"];' +
  'function b(){throw new TypeError("WebRTC is not available in Spaces")}' +
  "for(var i=0;i<n.length;i++){try{Object.defineProperty(window,n[i],{value:b,writable:false,configurable:false,enumerable:false})}catch(e){}}})();";

const TAG = Buffer.from(`<script>${WEBRTC_GUARD}</script>`, "utf8");

/**
 * Where the guard goes: after a doctype that is the first real token (a BOM,
 * whitespace and complete comments may precede it), else at byte 0. Anything
 * else first (a script, an unterminated comment) means the guard goes first:
 * the page was not in standards mode by that doctype anyway.
 */
function insertAt(html: string): number {
  // `html` is the latin1 view of the bytes, so an index is a byte offset and
  // the UTF-8 BOM is three characters.
  let i = html.startsWith("\u00ef\u00bb\u00bf") ? 3 : 0;
  for (;;) {
    while (i < html.length && /\s/.test(html[i])) i++;
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      if (end === -1) return 0;
      i = end + 3;
      continue;
    }
    break;
  }
  if (html.slice(i, i + 9).toLowerCase() === "<!doctype") {
    const end = html.indexOf(">", i + 9);
    return end === -1 ? 0 : end + 1;
  }
  return 0;
}

/** The HTML with the guard injected. Byte-exact apart from the inserted tag. */
export function withWebRtcGuard(html: Buffer): Buffer {
  // Only the head of the document can hold the doctype; 64 KiB is plenty for
  // a BOM, whitespace and comments.
  const head = html.subarray(0, 65536).toString("latin1");
  const at = insertAt(head);
  return Buffer.concat([html.subarray(0, at), TAG, html.subarray(at)]);
}
