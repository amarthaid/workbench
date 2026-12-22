# Space rooms: a cheap relay for live presence

Date: 2026-12-22

Viewers who have the same Space open can share presence (cursor, field being
edited, a draft) and small messages through `workbench.room(namespace)`. Design:
`docs/superpowers/specs/2026-12-22-space-rooms-design.md`. These are the things
that were not obvious while building it.

## The hot path does not touch the database

A cursor can produce ten room POSTs a second per tab. The spaces scope normally
runs `verifySession` and `getUserById` on every request, two queries. The room
POST (route config `roomRelay: true`) only verifies the session token's
signature and expiry (`verifySessionJwt`). That is safe because the POST also
needs a conn, and a conn is minted only by the stream route, which runs the full
check, and lives only while its stream does. The stream rechecks the session,
the user's disabled state and access to the Space every 60 seconds, and closes
with `ACCESS_REVOKED` (dropping the conn, so later POSTs get `410 CONN_GONE`).
The cost: a user disabled mid-session can keep sending for up to a minute.
Share changes, deletes and redeploys do not wait: they publish a kick and open
streams recheck at once.

## Presence is stored on every update, not throttled

The plan wrote the snapshot copy of presence at most once a second. A throttle
drops the last update of a burst, so someone joining later would see an old
draft that never gets corrected. The member is written with every presence
publish; the shell already limits a tab to one POST per 100 ms.

## The hidden count needs its own envelope

Hidden viewers have no presence, so nothing told other viewers that the count
changed: it was right only in a join snapshot. The server now publishes
`{ ns, t: "count", count }` whenever it may change (a hidden join or leave, a
visibility switch, a prune). The snapshot count includes the caller when the
caller is hidden, so both numbers mean the same thing.

## Pruning a crashed pod's members is announced once, by whoever prunes

The spec had each pod send `leave` only to its own streams when it pruned a
stale member, which misses viewers on other pods. The prune is a Lua script that
removes and returns stale members atomically, and the process that removed one
publishes its `leave` on the bus. Each leave is announced exactly once, wherever
the viewers are.

## Bus messages carry the sender ahead of the JSON

A bus message is `"<conn>\n<envelope json>"`. A receiving process skips the
sender's own stream without parsing, and forwards the JSON bytes to its streams
unchanged. A message is parsed once, on the process that took the POST.

## Peer data reached a hostile page as text

The end-to-end run sent `<img src=x onerror="alert(1)">` as a chat line; the
receiving page rendered it with `textContent` and no element was created. The
relay never interprets `state` or `data`; it is the page's job, and the guide
says so.

## Checked end to end

Real Chromium, three viewers on one server with Redis, through the portal shell:
cursor and message round trips, no echo to the sender, a hidden viewer receives,
is counted and cannot send (`NOT_VISIBLE`), the shell strip shows the people and
`+1 watching`, leaving a namespace removes the viewer from the other room and
stops its messages, a burst of 25 sends had 15 refused with `RATE_LIMITED`, and
turning hidden in the shell removes the viewer from everyone's peers.
Then with two real server processes (3001 and 3002) sharing PostgreSQL and
Redis, a viewer on each: presence and messages crossed both ways, and a hidden
viewer on one pod was counted on the other. A tab sent to the background stayed
present with no leave and rejoin for its first minute, closed its stream after
60 s (peers saw it leave at about 70 s, the hidden close plus the 10 s grace),
and on becoming visible rejoined with `gap: true`. Killing the second server
with SIGKILL removed its visible viewer from the first pod's peers after 50 s and
brought the hidden count back to 0: the prune, not a goodbye, did it.
