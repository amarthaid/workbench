# Custom app image blocks never reached the caller

A custom MCP app that returns an image (a phone screenshot from a device
control server, for example) showed up as the literal text `<image omitted>`.
The caller got a 326x720 size note and no pixels.

## Cause

`callRemoteTool` (`custom-apps/client.ts`) replaced every image block's `data`
with `<image omitted>`, and its comment said the `_mcpImage` renderer would
surface the picture. Nothing ever set `_mcpImage`, so the bytes were thrown
away at the client and the renderer had nothing to find. Built-in plugins such
as `browser` returned the sentinel themselves, which is why only custom apps
were affected.

## Fix

- The client keeps the `<image omitted>` marker in `content` (so the text path
  never carries base64) and also returns the bytes as `_mcpImages`.
- `collectImages` in `mcp/server.ts` now walks any nesting and reads both
  `_mcpImage` and `_mcpImages`. Before, it followed only `result` and
  `results[]`, so a `return` template that projected a step result
  (`{ shot: "{{step:a}}" }`) pushed the base64 into the text renderer.
- Text and sibling results are no longer dropped when an image is present. The
  result is rendered with image payloads and markers stripped, and parts that
  held only images prune away, so a browser screenshot still yields one image
  block and no text.

## Things worth knowing

- The vault scrub runs over the whole result as text. A short secret used in
  the same call can match inside the base64 and corrupt the picture, so
  `_mcpImages` is detached before the scrub and reattached after.
- The remote server is untrusted: at most 4 images per result, 8M base64
  characters each, and the mime type must match `image/*`. Anything else is
  replaced by a refusal marker in `content`.
- Audit payload capture already collapses long base64 runs to
  `[binary N bytes]`, so images do not bloat the audit table or Kafka copy.
- `/rest/custom:<id>` serialises `_mcpImages` as JSON, the same as
  `_mcpImage` does for browser screenshots. Not changed here.
- Spaces cannot reach custom apps, so images never flow there.

Verified with unit tests and the full server suite. A live call through a
running server was not part of this change.
