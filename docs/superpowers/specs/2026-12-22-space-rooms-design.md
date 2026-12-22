# Space rooms: live presence and messages between viewers

Status: design agreed, not built. Date: 2026-12-22.

## Goal

People who have the same Space open at the same time can see each other: who is here,
where their cursor is, which field they are editing, what they are typing, and short
chat lines. It is a sense of working together in the front end, not a data path.
Everything is ephemeral and best effort. A Space must keep working when rooms do not.

The server is only a relay. It must stay cheap: no database on the hot path, no
per-room state in Node, small bounded memory per stream, and caps that drop data
instead of queueing it.

Out of scope for v1: storage or history, true co-editing of one text by several
people (CRDT), targeted sends, server-checked namespaces.

## Decisions

| Question | Decision | Why |
|---|---|---|
| Transport | Server relay through the portal shell, not WebRTC | The Space page has `connect-src 'none'`. WebRTC still needs signaling, needs TURN behind NAT, is an N² mesh, shows peers each other's IPs, and lets a page reach any STUN/TURN host (an exit the trust model does not vet). |
| Page to server | Page talks over the existing MessagePort; the shell holds one SSE stream and sends batched POSTs | Same pattern as the CDP live view. The page never touches the network or the session. |
| Bus between pods | Redis pub/sub only (`REDIS_URL`). No PostgreSQL `LISTEN/NOTIFY` | Cursor traffic is high frequency; NOTIFY takes a global commit lock on the primary database and pins a pool connection per process. |
| Without Redis | In-process bus for dev and tests only. With `CLUSTER_ENABLED` and no `REDIS_URL`, rooms answer `ROOM_UNAVAILABLE` | An in-process bus silently splits a room across workers. |
| Who is seen | Hidden by default; a viewer turns on Visible in the portal chrome and picks a display name | Live presence on an org-wide Space would otherwise say who is viewing, which contradicts the "a small count says who" rule of the gallery. |
| Namespaces | Author-defined: `workbench.room(ns)`; no argument is the whole Space | A Space that shows Google Drive document X should not mix viewers of document Z. |
| Drafts | Draft text in presence plus a soft lock (one editor per field) | Last-write-wins presence already gives late joiners the current draft. Several people typing in one text needs a CRDT, reliable delivery and a sync step: a later design. |

## Architecture

```
Space page --port--> shell --POST /api/spaces/:id/room (batch)--> web pod A --PUBLISH--> Redis
    ^                  |                                                                    |
    +--port event------+<--SSE /api/spaces/:id/room/events-- web pod B <--SUBSCRIBE----------+
```

- The page calls `workbench.room(...)` over the port. The shell opens the stream on the
  first `room()` call and closes it when the frame unmounts or navigates (second `load`).
- A POST may land on any pod. The pod checks the size and shape of each op, stamps
  `from`, `seq` and `ts`, and publishes the envelope string. Receiving pods forward the
  bytes to their local streams for that room without parsing again.
- Each pod holds one Redis subscriber connection, refcounted per room channel, and a
  map `room -> Set<stream>`. No room content lives in Node.
- Presence for snapshots lives in Redis: one ZSET (or HASH plus ZSET) per room,
  member = conn, score = last seen, value = latest state. Written at most about once a
  second per conn; live updates go through pub/sub.
- Liveness comes from the stream, not from a client heartbeat (background tabs throttle
  timers to about once a minute). The pod holding a stream refreshes its conns. Every pod
  with local subscribers prunes stale ZSET members of its rooms and sends `leave` to its
  own streams, which covers a crashed pod without a cross-pod event.
- Keys: `wb:<instance>:room:<spaceId>:<sha256(ns)>`. The Space id, not the name, because
  names are reused after delete; the instance prefix in case Redis is shared; the hash so
  any namespace string is safe and document ids stay out of keys and logs.

## Protocol

**Room.** `workbench.room(ns?)`. `ns` is any string of 1 to 256 characters; no argument
is the whole-Space room. One SSE stream per tab carries every joined room; each envelope
carries `ns`. At most 4 rooms per tab (`ROOM_LIMIT`).

**Connection.** Each portal tab gets a server-issued `conn`. Two tabs of one person are
two conns with the same `peer`. A conn is a handle, not a credential: every POST checks
that the conn belongs to the session user and is live.

**Presence.** `setPresence(patch)` takes any plain JSON object; the Space decides what it
means. Shallow merge on top-level keys, `null` deletes a key, `setPresence(null)` clears.
Nested objects are replaced whole. At most 1 KB serialized, depth 8. Each update carries a
per-conn version; receivers keep the highest, so a late snapshot cannot resurrect a conn
that already left.

**Messages.** `send(data)` takes any JSON value up to 4 KB, depth 8, and goes to everyone
else in the room (not echoed). At-most-once, ordered per sender by `seq`, no global order,
no history. The shell keeps one POST in flight per tab so `seq` order holds across pods.

**Join.** Subscribe first and buffer, read the presence snapshot, then replay the buffer,
discarding entries older than the snapshot's versions.

**Reconnect.** A tab keeps its conn for 10 s after the stream drops. On resume it gets a
full snapshot, the SDK resends its last presence, and `onStatus` reports `gap: true` if
anything may have been missed. Reconnects use jittered backoff, because a rolling deploy
closes every stream on a pod at once.

**Identity.** Peers see `{ conn, peer, name, owner, self, state }`:

- `peer` is an opaque id per user per Space (`HMAC(SESSION_SECRET, userId, spaceId)`),
  stable within a Space so a page can merge two tabs into one avatar, different across
  Spaces, never the email.
- `name` is the display name the viewer chose: 1 to 32 printable characters, no control
  or bidi characters, remembered per Space and prefilled from the last one used.
  Duplicate visible names get ` (2)` from the server.
- `owner` is a server-stamped badge for the Space owner.
- Identity always sits outside `state` and `data`, so a page cannot forge it.

## Visibility

- **Hidden** (default): receives presence and messages, is counted in `room.count`, has
  no name, cursor or state. Cannot `send` or `setPresence` (`NOT_VISIBLE`). Opening a
  stream always registers the conn, so nobody listens uncounted.
- **Visible**: turned on in the portal chrome only, never by the page, with a "Join as"
  name prompt. The chrome shows "You are visible as <name>" and a switch back to hidden.
- Visibility is per Space and applies to every namespace in it.
- The portal draws its own presence strip from the same data, marking names as chosen by
  the viewer, so the page is not the only thing showing who is here.

## SDK

```js
const room = workbench.room(ns);   // ns optional
room.self                          // { conn, peer, name, visible }
room.count                         // hidden viewers in this room
room.onPresence(cb)                // cb(peers[])
room.onMessage(cb)                 // cb({ from, data, seq, ts })
room.onStatus(cb)                  // cb({ state: "connecting" | "open" | "closed", reason?, gap? })
room.setPresence(patch)            // merge, null deletes a key, 1 KB
room.send(data)                    // Promise, JSON, 4 KB
room.leave()
```

Example, a Space showing one Drive document with a soft-locked draft:

```js
let room = workbench.room("gdoc:" + fileId);
room.onPresence((peers) => drawCursorsAndLocks(peers));      // lock fields others edit
input.addEventListener("focus", () => room.setPresence({ field: "title" }));
input.addEventListener("input", () => room.setPresence({ draft: input.value.slice(0, 900) }));
input.addEventListener("blur", async () => {
  await workbench.action("save_title", { fileId, title: input.value });  // persistence stays an action
  room.setPresence({ field: null, draft: null });
  room.send({ type: "saved", field: "title" });                          // others reload
});

// switching documents
room.leave();
room = workbench.room("gdoc:" + otherId);
```

The envelope keeps a slot for a future `to` (targeted send); v1 does not expose it.

### Errors

| Code | When |
|---|---|
| `ROOM_NOT_DECLARED` | The Space did not declare `room` in `deploy_space` |
| `ROOM_UNAVAILABLE` | Redis down, `CLUSTER_ENABLED` without `REDIS_URL`, the admin switch is off, or the pod is at `ROOM_MAX_STREAMS` |
| `ROOM_LIMIT` | A fifth room in one tab |
| `ROOM_FULL` | 50 conns in the room, or 5 for one person |
| `NOT_VISIBLE` | Hidden viewer tried to send or set presence |
| `TOO_LARGE`, `INVALID_DATA` | Over size, not JSON, too deep, or not a plain object for presence |
| `RATE_LIMITED` | Over 10 sends a second per conn (counted in Redis), with `retryAfterMs` |
| `ACCESS_REVOKED` | Access removed; the stream closes and `onStatus` reports `closed` |

## Keeping the server light

- **Best effort.** Under pressure rooms drop, never queue: a slow stream drops its oldest
  messages with a gap marker and keeps only the latest presence per conn; a stream stalled
  about 10 s, or past a 32 KB outbound buffer, is closed. A pod at `ROOM_MAX_STREAMS`
  (default 2000) refuses new streams.
- **No database on the hot path.** Access is checked when the stream opens, cached per
  conn and rechecked every 60 s. Share changes, Space delete and user disable publish a
  kick through Redis so streams close at once. No audit rows, only a join counter metric.
- **The shell throttles.** At most one POST per 100 ms per tab, presence coalesced to the
  latest value: no more than 10 requests a second per active tab, none while idle.
  Cursors are sent at about 10 Hz and the receiver interpolates. The shell posts presence
  to the page at most once per animation frame.
- **Hidden tabs go quiet.** While `document.hidden` the shell sends no presence; after
  60 s hidden it closes the stream and resumes it when the tab is visible again.
- **Small memory.** A stream is a socket plus one small object with a capped buffer; about
  1000 streams cost a few MB. Each message is parsed once on the receiving pod of the POST
  and never again.
- **Off switch.** An admin instance setting turns rooms off everywhere
  (`ROOM_UNAVAILABLE`); Spaces keep working.
- **SSE hygiene.** Comment ping every 15 s (Cloudflare closes idle requests at about
  100 s), `X-Accel-Buffering: no`, no compression. Ingress should serve HTTP/2, because
  HTTP/1.1 allows only 6 connections per origin.

## Security and trust model

Rooms are the first channel from one viewer's page to another viewer's page
(`workbench.store` is per viewer). That shapes these rules:

1. **Peer data is untrusted.** Any viewer can POST crafted data. The Space CSP allows
   `'unsafe-inline' 'unsafe-eval'`, so a page that renders a chat line with `innerHTML`
   runs the sender's script in the receiver's frame, with the receiver's tool access.
   Payloads are JSON only with a depth cap, the docs say to render with `textContent`,
   and Ask first in the portal remains the backstop.
2. **Declared, not silent.** A Space must declare `room` in `deploy_space`. It is part of
   the contract hash and the consent text, so turning it on re-asks, and viewers know the
   page can talk to other viewers (and to the owner sitting in the room).
3. **Portal session only.** No API key, OAuth bearer, MCP tool or agent can join or send.
4. **Namespaces are labels, not access control.** Anyone who can open the Space can join a
   namespace whose name they know. A page must only put content in presence or messages
   that everyone who can open the Space may see. Server-checked namespaces are a later
   option.
5. **Chosen names can impersonate.** Names are marked as chosen by the viewer in the
   portal strip, duplicates are numbered, the owner badge is server-stamped, and links in
   room data only open through `openLink` and its allowlist.
6. **Delegated Spaces.** No new server-side hole, but a page that puts `$viewer`-scoped
   data (row ids, drafts) in presence shares it with other viewers. That is the author's
   responsibility and the docs say so.
7. **Long-lived streams.** The periodic recheck covers the session, disabled and pending
   users and Space access, not only sharing.

### Ships first, separately: block WebRTC in Spaces

Nothing in the server or portal blocks `RTCPeerConnection`, and `connect-src` does not
cover it. A Space page can hand-write SDP to an attacker's ICE endpoint and open a
silent, two-way channel, bypassing the bridge and the link allowlist, and STUN/TURN host
names leak through DNS. Fix: add `webrtc 'block'` to `spaceCsp()` and verify in real
Chrome and WebKit (support outside Chromium is uncertain). Deleting `RTCPeerConnection` in
the SDK is defence in depth only. Also check whether the portal itself sends a CSP; a
portal `frame-src` may close the self-navigation leak too.

## Testing

- **Unit:** envelope stamping (a client cannot set `from`), size, depth and plain-object
  checks, namespace hashing, presence merge and versions, rate counter, gap marker on
  overflow.
- **Integration:** two Fastify instances on one Redis, a viewer on each: cross-pod
  delivery, namespace isolation, crashed-pod pruning, resume inside the grace window,
  access revocation kick, hidden and visible rules, `ROOM_UNAVAILABLE` when Redis is down
  while the Space still serves.
- **Bridge:** extend `packages/portal/src/spaces/bridge.test.ts` with a fake port:
  batching, one POST in flight, rAF coalescing, close on navigation, hidden-tab pause.
- **Real browsers:** two Chromium contexts on one Space: cursor round trip, a hostile chat
  string stays text, a background tab does not flap.

## Rollout

- Redis becomes an optional service in compose and an optional `REDIS_URL` in the docs.
- Ships as a release candidate first (touches auth, the Docker image and a new proxy-like
  stream), with the WebRTC block in an earlier release.
- A finding is written when it lands, per the repo convention.

## Later

- True co-editing (Yjs or similar): needs reliable delivery, a joiner sync step through
  targeted `send(to)`, and payloads above 4 KB.
- Server-checked namespaces bound to a successful read of the resource.
- The worker process (see `docs/findings/2026-12-10-worker-and-scheduler.md`) has no part
  in rooms; rooms stay in the web pods because they hold the streams.
