# Space file streaming: why readFileSync broke video, and the cache rule

**Date:** 2026-12-03

Space authors want to ship an explainer video inside a Space
(`<video src="explainer.mp4" controls>`). Spaces and jots are static file sites, and
both file routes served every file with `reply.send(fs.readFileSync(path))`. That is
fine for a 20 KB script and wrong for a video, in three ways.

## 1. What readFileSync did to video

- **Memory per viewer.** Every request read the whole file into a Buffer before the
  first byte went out. A 40 MB MP4 opened by ten people at once is 400 MB of heap,
  and a browser that issues several requests for one video (Chrome does, see below)
  multiplies it again. `sendFile` (`packages/server/src/static/send-file.ts`) streams
  from one opened file descriptor instead, so memory per request is a stream buffer.
- **No Range, so no Safari.** The response had no `Accept-Ranges` and ignored `Range`.
  Safari's media stack asks for `bytes=0-1` first and expects a 206. Apple's Safari
  media guide requires servers hosting video for iOS to support byte-range requests,
  and Safari is widely reported to refuse MP4 without them on macOS too. Other browsers fall back to downloading the whole file in order, which
  makes seeking poor: a jump to the end waits for everything before it.
- **no-store on everything.** Spaces sent `Cache-Control: private, no-store` for every
  file. The sig, and so every file URL, changes on each open, so a cache can only
  ever help within one open; but there no-store meant a second play, a reload of the
  frame or a revisited range fetched the video bytes from the server again.

## 2. Measured in a real browser

A 30 second 1280x720 H.264 MP4 (15 MB, `moov` atom at the end, the worst case) was
served through the real `/s/:name/app/*` route inside a parent page that frames it with
`sandbox="allow-scripts allow-forms"`, like the portal, and driven with Playwright.

| | Google Chrome | Playwright WebKit |
|---|---|---|
| `readyState >= 3` | yes | yes |
| `currentTime = 3`, `seeked` fired | yes | yes |
| `currentTime = 25`, `seeked` fired | yes | yes |
| Requests | `bytes=0-` (cancelled), `bytes=14974976-` (the `moov` at the end), `bytes=589824-`, `bytes=10059776-` (the seek), all 206 | `bytes=0-1`, `bytes=0-15003342`, `bytes=14942208-15003342`, `bytes=3997696-14942207`, all 206 |

The same run against the previous route code answered one 200 with the whole file and
`no-store` in both browsers. Over loopback both still played it, so this run does not
reproduce Safari's refusal (Playwright's WebKit is not Safari's media stack); that part
rests on Apple's documented requirement above. What the run does show is the difference
that matters at scale: with ranges, a seek to 25 s fetched from byte 10 MB onward instead
of depending on one in-order download.

## 3. Access is checked before any byte

`sendFile` is only called after the route has done all of its own checks, unchanged:
for a Space the HMAC `sig` (`verifySig`), the Space name and a live `index.html`, for a
jot the manifest and the password cookie. Then `resolveInside` (string arithmetic) and,
new, `realpathInside`: both trees are resolved with `realpath`, so a symlink inside the
tree that points out of it is a 404. Uploads never create symlinks (extraction refuses
them as `UNSUPPORTED_ENTRY`), so this guards against a tree changed on disk, not an
upload. The file is opened once and size, `ETag` and `Last-Modified` come from `fstat`
of that descriptor, so a file replaced between the route's `stat` and the open is still
served consistently. When the client aborts, Fastify destroys the stream and the
descriptor closes with it; a test counts descriptors in `/dev/fd` across an aborted
download and across 304, 416 and HEAD responses.

## 4. The cache rule is tied to the sig lifetime

- **HTML stays `private, no-store`.** It is the document the shell frames and the
  carrier of the CSP. A stored copy would outlive a redeploy or a change to the trusted
  origins list.
- **Media, images, fonts and captions are `private, max-age=3600`, capped at the sig's
  remaining life.** The sig in the path is the access check and lives 12 hours
  (`SIG_TTL_MS`). A cached copy must not outlive the URL that fetched it, so the
  max-age is `min(3600, seconds left on the sig)`, and `no-store` once nothing is left.
  `private` keeps it out of shared caches.
- **Scripts, styles, JSON, maps, wasm and anything else are `private, no-cache`.** The
  portal mints a new sig, and so a new URL, every time the Space is opened, but keeps
  that one URL for the whole open. A first version of this change cached code for an
  hour too, and review caught that a reload inside the frame after a redeploy then got
  the new HTML with the old `app.js`. Code now revalidates on every use; the ETag makes
  that a 304 with no body when nothing changed. A stale video or image is at worst an
  old picture, so those keep the hour.
- **The cache only helps within one open.** Every open is a new URL, so nothing is
  reused across opens: the gain is seeks, replays, frame reloads and the same image
  twice in one session.
- **Jots keep their behaviour.** Jots never sent `Cache-Control` (they are not
  `no-store`), so they still send none. They also get no `Last-Modified`: with no
  explicit freshness, a `Last-Modified` would let browsers, and for a password jot a
  shared cache, start caching heuristically. They get only the weak `ETag`, which adds
  304 revalidation without changing how long anything is kept.

`If-Range` uses the strong comparison the spec requires. The `ETag` is weak, so an
entity-tag `If-Range` never matches and the whole file is sent with 200; the date form
serves the range only while `Last-Modified` is unchanged.

## 5. Separate Space limits

Spaces reused `JOTS_MAX_BYTES` (5 MiB, per file and for the whole decompressed bundle),
which no video fits. They now have `SPACES_MAX_BYTES` (50 MiB) and `SPACES_MAX_FILES`
(1000), applied in the same places: during extraction and again to a patch's merged
tree. `extractTarGzToDir` takes the limits as a parameter instead of reading config, so
each route passes its own. Jots stay at 5 MiB. Video is already compressed, so the
gzip upload does not shrink it: the 50 MiB is spent at the file's full size.

## 6. What review found

- **Cache headers on failures.** The Space route set the cache header before
  `sendFile`, so a file that passed `stat` and `realpath` but could not be opened (mode
  000) went out as a 404 with `max-age=3600`, and a 416 carried `max-age`, `ETag` and
  `Last-Modified`. `sendFile` now sets `Cache-Control`, `ETag` and `Last-Modified` only
  when it answers 200, 206 or 304; the route keeps `no-store` until then.
- **Stale code within one open.** The portal keeps one sig URL while a Space is open, so
  with an hour of `max-age` on scripts a reload inside the frame after a redeploy mixed
  new HTML with old `app.js`. Code and data are now `private, no-cache` (section 4).
- **Extractor crash (older than this change).** An archive with a file entry `a` and
  then `a/b` made `mkdirSync` throw `EEXIST` inside the tar entry callback: an uncaught
  exception that killed the process, with the upload promise never settling. The
  `mkdir` and the write stream open now fail the extraction with `BAD_ARCHIVE`, and a
  directory entry naming an already written file is refused the same way. Both upload
  routes answer 400 and remove their temp directory.
- **Password jots (older).** They sent no `Cache-Control`, and the same URL serves the
  unlock page or the file depending on the cookie. Their responses now carry
  `private, no-cache` and `Vary: Cookie`; public jots are unchanged.

Smaller fixes from the same review: a directory requested without its trailing slash
redirects (301) instead of serving its `index.html` against the wrong base, the Range
unit is matched case-insensitively, the descriptor is closed if anything throws before
the stream owns it, and the routes open the real path they checked (with `O_NOFOLLOW`)
rather than the requested name.
