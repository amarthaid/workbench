# Space trusted origins: instance-wide, never connect-src, embeds played by the portal

**Date:** 2026-12-03

Spaces run under a fixed CSP (see [the bridge findings](2026-11-07-spaces-bridge.md)).
Admins can now allow hosts through the `space_origins` instance setting. Five
decisions were not obvious.

## 1. Instance-wide, not per Space

Trust is decided once, by an admin. A Space owner should not have to judge whether a
host is safe, and a viewer should not carry a risk the owner chose. If a listed host
is compromised, one removal drops it from every Space within
`INSTANCE_SETTINGS_POLL_SECONDS`. A per-Space grant would also have become part of the
Space's identity (consent, tool hash), and adding a host would have asked every
viewer to approve again for something that is not a property of the Space.

## 2. `connect-src` is never configurable

A host in `connect-src` lets a Space send a viewer's data anywhere the author likes
and sidesteps the bridge, where every call is permissioned, rate limited and audited.
The same reasoning keeps `form-action`, `base-uri`, `default-src`, `frame-ancestors`
and `sandbox` fixed. The uses map to the portal's video player (embed, see 5), `img-src`, `media-src`
and `font-src` (media), and `style-src` and `script-src` (code). Code is the dangerous
one: a listed host runs script in every Space that can reach the bridge, so the admin
UI warns, and path prefixes (`https://cdn.example.com/lib@1.2.3/`) let it be pinned.

CSP path rules: a path ending in `/` is a prefix, anything else matches one file. A
bare `/` matches only the host's root document, so it is dropped on normalisation
rather than stored as a grant that does nothing.

## 3. The entry goes into a response header

An entry is spliced into a `Content-Security-Policy` header value, so a space, `;`,
`,`, a quote or a control character in it could add a directive or split the header.
The validator is a whitelist (`A-Za-z0-9 . _ ~ : / @ % + -`) checked before any
parsing, not a blacklist of known-bad characters. Specific messages are layered on
top for wildcards, query, fragment, credentials, IPs and `localhost`. Non-ASCII hosts
are entered as punycode. The same validator runs when the stored value is loaded, so
a row edited by hand in the database cannot inject either: an unsafe entry is
dropped, the rest are kept.

## 4. Read from the snapshot on each response

`spaceCsp()` is called on every Space response, so it reads the in-memory instance
settings snapshot, never the database. The admin write reloads the writer's snapshot
at once; other workers pick it up on their next poll. Space files are
`private, no-store`, so a removal applies on the next load. A Space that is already
open keeps what it loaded.

## 5. Embeds are not CSP: the portal plays them

The first design mapped the `embed` use to `frame-src`. It does not work. A Space
document is sandboxed without `allow-same-origin`, and every frame nested in it
inherits those sandbox flags. Measured with a real YouTube player: with
`allow-scripts allow-forms` the player never initialised, and it only did with
`allow-same-origin`, which a Space must never have (it would give the page its
real origin and break the isolation the bridge depends on). CSP was not the
blocker, so widening `frame-src` cannot help.

So `frame-src` is always `'none'`, and the `embed` use means something else: a Space
calls `workbench.video.open(url)`, the bridge forwards `video.open`, and the portal
shows the video in its own overlay, outside the sandbox, only for origins on the list
with the `embed` use (`GET /api/spaces/embed-origins`, from the same snapshot). The
viewer's browser contacts the host only after they press Play. A refused host rejects
with `EMBED_NOT_ALLOWED`.

The `link` use, added with Space routing, follows the same pattern: it adds nothing
to the CSP, the portal reads it as `link_origins` from the same endpoint and opens
the link itself after the viewer confirms. See
[routing and links](2026-12-03-space-routing-and-links.md).
