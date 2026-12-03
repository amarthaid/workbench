# Space routing and links: the route lives in the hash, links need a click in the portal

**Date:** 2026-12-03

Spaces gain screens with shareable addresses (`workbench.route`) and a way to send
the viewer elsewhere (`workbench.openLink`). The Space is still a sandboxed,
opaque-origin frame that talks only over the bridge port (see
[the bridge findings](2026-11-07-spaces-bridge.md)). Four decisions were not obvious.

## 1. The route lives after `#` and is never interpreted

The address is `/s/<name>#/report/42?tab=chart`. The fragment was chosen over a path
(`/s/<name>/report/42`) or a query for three reasons:

- **It never leaves the browser.** A route can carry what the viewer is looking at
  (a record id, a search term). A fragment is not sent to the server, so it is not in
  request logs, proxy logs or the `Referer` of anything the portal loads.
- **It does not touch routing.** `/s/:name` stays the one portal page, and the
  server's `/s/:name/app/<sig>/` file routes are unaffected. A path route would have
  had to be reserved against Space file names and every future `/s/` sub-route.
- **One door.** Opening `/s/<name>#...` is opening `/s/<name>`: sharing, consent and
  tool approvals run exactly as before, and only then is the route handed over.

The portal stores the route and hands it back as text. It never parses it, resolves it
or uses it to choose what to load, so a crafted route can do nothing the Space's own
code would not do with it. The only rules are the ones that keep it harmless as text
in an address and a history entry: at most 1000 characters after a leading `/` is
added, no control characters. The SDK checks them before sending and the shell checks
them again.

The initial route rides on the port handshake (`{ __wb: 1, type: "port", route }`),
not on a request, so `route.current` is already set when the page's first request
resolves. Back, Forward and an edited address come the other way as port events
(`{ __wb: 1, type: "event", name: "route", route }`), the first messages the shell
sends without being asked. They carry no `id`, which is how the SDK tells them from
replies.

`syncHash()` mirrors the Space's own `location.hash`, so hash routers work with one
line. Writing the hash fires `hashchange`, and a browser may store the written value
percent-encoded, so comparing the new hash with the route is not enough to stop an
echo: the SDK remembers the exact hash it wrote and skips that one change. Hash
changes before the bridge connects are ignored, or a router starting at `#/` would
overwrite the shared route before it arrived.

Separate HTML files still do not work as screens: the shell stops a Space whose frame
navigates, and a navigated document never gets the port. The route is the
supported way to have screens.

## 2. A link needs a click in the portal

The Space frame has no `allow-popups` and navigating it stops the Space, so a Space
cannot open anything by itself; `openLink` asks the portal. The portal shows the
destination and waits for the viewer to click, for two reasons:

- **The browser requires a click for a new tab.** `window.open` is allowed only
  during a transient user activation. A click inside the Space frame can activate the
  portal too, but the request crosses the port asynchronously, the activation is
  short-lived and consumed by the first popup, and any click the viewer makes in the
  Space (on a harmless button) would become permission to open a tab the Space chose.
  A click on the portal's own prompt is an activation the portal owns, and it is
  always about the destination it shows.
- **It limits what leaves through URLs.** A Space can read the viewer's data through
  its tools, and a URL is a channel out: `https://allowed.example.com/?d=<data>`. The
  trusted origins list narrows where outside links can go (the **Links** use, and
  https only), and the prompt shows the full destination, so a Space cannot bounce
  people somewhere or carry data out in a URL without the viewer seeing it. Outside
  links open with `noopener` and `noreferrer`, so the site gets no handle on the
  portal window and no portal address (which would include the route).

Workbench links (a path, or the portal's own origin) need no list entry and open in
the same tab by default, so Back returns to the Space. They still cannot skip
anything: another Space opened this way runs its own sharing and consent checks.

The `link` use adds nothing to the Space's CSP, like `embed`: the Space never
navigates to the host, the portal does. `GET /api/spaces/embed-origins` returns it as
`link_origins` from the same instance settings snapshot.

## 3. Pushes are rate limited and coalesced

Every `route.push` becomes a browser history entry in the portal's tab. A Space
pushing in a loop (or on every scroll event) would fill the history and make Back
useless, which also makes it hard to leave the Space. So the shell rate limits pushes
and coalesces bursts into one entry. `push` and `replace` update `route.current` at
once in the SDK and resolve when the shell answers, so a coalesced push is not an
error the page has to handle.

## 4. The SDK stays a plain script

The SDK is served as a static string at `/s/_sdk/workbench.js` with no build step, so
the new parts are written in the same plain browser JavaScript. `route.current` is a
getter on a frozen object rather than a readiness promise: the SDK has no `ready`
promise, and adding one only for the route would give pages two ways to wait for the
bridge.
