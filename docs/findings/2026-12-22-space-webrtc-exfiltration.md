# Space pages could open WebRTC connections

Date: 2026-12-22

## What was wrong

The trust model of Spaces is that data leaves a Space page only through the
bridge or a URL to a host the admin vetted. The page runs with
`connect-src 'none'`, but `connect-src` does not govern `RTCPeerConnection`.
Nothing else blocked it, so a page could:

- gather ICE candidates against any STUN or TURN host it names (a STUN binding
  request is network egress, and the host name leaks through DNS);
- write an answer SDP for an endpoint it controls and open a data channel: a
  silent, two-way channel past the bridge, the link allowlist and the audit log.

Checked in Playwright Chromium with the Space CSP (sandbox included): the page
created a peer connection and gathered 4 candidates, including the
STUN-reflexive one.

## Why the CSP directive is not the fix

CSP Level 3 defines `webrtc 'block'`. Chromium does not implement it: it logs
`Unrecognized Content-Security-Policy directive 'webrtc'` and the same page still
gathered all 4 candidates. It is not added to `spaceCsp()`, because every Space
load would print that warning for nothing. WebKit was not available to test.

## The fix

`src/spaces/webrtc-guard.ts`: the server puts a small inline script at the start
of every HTML document it serves from a Space. It replaces
`RTCPeerConnection` and `webkitRTCPeerConnection` on `window` with constructors
that throw `WebRTC is not available in Spaces`, as non-writable,
non-configurable properties.

- It has to run before any author script, which is why the server injects it
  and the SDK does not: a page script that runs before the SDK could keep a
  reference. It goes after a leading doctype (a BOM, whitespace and complete
  comments may come first), else at byte 0, so a page keeps standards mode.
- HTML responses are now sent whole (200, no Range, no ETag). HTML was already
  `private, no-store`, so nothing used those, and they would have described the
  file rather than the bytes sent.

Checked in Chromium with the real CSP: both constructors throw, `delete` does not
restore them, and an `about:blank` child frame does not hand back a fresh
constructor (in the sandboxed, opaque-origin page the child is cross-origin, so
its window is unreadable). A self-navigation of the framed page to a `data:` or
`blob:` document, which would arrive without the guard, was not committed by
Chromium: the frame stayed on the Space URL.

## What is left

- Workers have no `RTCPeerConnection` in Chromium, and blob workers are blocked
  by `script-src`.
- A page can still navigate its own frame to an outside http(s) URL; that leak
  is the one described in the spaces bridge finding and is unchanged.
- If a browser adds another WebRTC entry point, the guard list needs it.
