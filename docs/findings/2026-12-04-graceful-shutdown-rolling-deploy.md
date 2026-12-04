# Graceful shutdown, and who owns a profile lock

**Date:** 2026-12-04

## The overlap problem

Per-user headless Chromium profiles live on one shared volume
(`BROWSER_PROFILES_DIR`), one Chromium per user per process, and browser traffic
is routed to the owning process by a consistent hash on `X-Browser-Session`
([pod affinity](2026-09-10-browser-session-pod-affinity.md)). That holds as long
as the hash ring does not move.

It moves whenever a pod is added or removed: on a `RollingUpdate`
(`maxSurge: 1`, `maxUnavailable: 0`) and just as often on an HPA scale event.
After a move, a user's requests can land on pod C while their Chromium is still
running on pod B, and B may be going nowhere (a scale-up does not stop it). Two
things went wrong:

1. **`clearStaleSingletonLocks` treated every lock as stale.** It was written for
   the [crashed pod case](2026-06-09-chromium-singleton-lock-stale.md) and
   deleted `SingletonLock`/`Socket`/`Cookie` before every spawn. On an overlap it
   deleted the lock of a Chromium that was alive on another pod and started a
   second Chromium on the same profile. Two browsers writing one profile is how
   cookie stores and `Preferences` get corrupted.
2. **`SIGTERM` did not stop anything that mattered.** The handler stopped
   PulseAudio, flushed audit, closed the DB and called `process.exit(0)`. HTTP
   kept accepting until the exit, and every user Chromium died with its parent,
   which on Linux means no clean shutdown: the lock stays on the volume. Under
   `CLUSTER_ENABLED` it was worse: Kubernetes signals PID 1 only, the primary had
   no handler and died, and its workers were disconnected and exited on the spot
   (Node's cluster worker calls `process.exit` on IPC disconnect), so none of
   them ran even the partial shutdown. The primary's `exit` listener would also
   have re-forked workers during the stop.

Checked against real Chromium (Playwright's build, `tests/profile-lock.chromium.test.ts`):
after CDP `Browser.close` or `SIGTERM` the profile has no `SingletonLock`; after
`SIGKILL` it does.

## A first fix that used a timer, and why it was wrong

The first version of the fix waited up to `BROWSER_LOCK_WAIT_MS` (15 s) for
another host's lock to go and then deleted it as stale, on the reasoning that an
old pod releases its lock within the `preStop` sleep plus the drain, and that
"15 s fits the defaults". It does not, for two reasons:

- the old pod only starts closing after its `preStop` sleep (10 s) and then
  drains HTTP for up to 10 s before it closes browsers, so its lock can outlive
  15 s with the recommended settings;
- more importantly, a scale event moves the ring without stopping anyone. Pod B
  keeps its Chromium for as long as the user keeps it busy, so any timer, however
  long, ends with deleting a live lock.

The question "is the owner alive" has to be answered by liveness, not by time.

## Host leases

Every server process keeps a lease file on the shared profiles volume:

```
<profiles>/.hosts/<hostname>          one per process
<profiles>/.hosts/<hostname>@<pid>    one per worker under CLUSTER_ENABLED
```

It is rewritten every `BROWSER_HOST_LEASE_TTL_MS / 4` (at most every 5 s), starting
before the first request can spawn anything, and removed on graceful shutdown
after the browsers are closed. A host is alive while any of its lease files has
an mtime inside `BROWSER_HOST_LEASE_TTL_MS` (default 20 s). A missing leases
directory or lease is dead; a `stat` that fails for another reason (`ESTALE`,
`EIO`, `EACCES`) is unknown and counts as alive. `auth/profile-lease.ts` holds
all of it, and the disk reaper skips dot directories so it never sweeps these.
Where the host name is known, `.hosts/<host>` is stat'ed directly; the directory
is listed only when that lease is not fresh, to find `<host>@<pid>` worker leases.

**One clock.** On NFS the file server stamps the mtime of a file a client writes,
so a lease's age is a difference between the server's clock (its mtime) and
whatever "now" the reader uses. Comparing it with the reader's `Date.now()`
mixes two clocks, and node skew larger than the TTL would make a live host look
dead (or a dead one look alive for as long as the skew). The reader instead
rewrites its own probe file, `.hosts/.now-<lease name>`, and takes that file's
mtime as "now" (`volumeNow`): both sides of the comparison are then stamped by
the same server. The rewrite is a close-to-open round trip, so the attribute
read after it is fresh even under attribute caching. If the probe cannot be
written, the reader falls back to `Date.now()`, the old behaviour. Release
markers are aged the same way (below).

**A lease that fails to refresh.** One failed refresh is a warning. Three in a
row log once at error level (naming the lease path) and the streak shows as
`workbench_browser_host_lease_refresh_failures` in `/metrics`; a success resets
both and logs that the lease recovered. The browsers are not closed: a lapsed
lease only means other hosts may clear this host's locks, and stopping service
for a volume hiccup would be worse. Alert on the gauge staying at 3 or more.

**Dead hosts' files.** About once a minute the release watcher removes lease and
probe files whose mtime is more than ten TTLs old on the volume's clock (at most
50 per pass): every pod of a Deployment gets a new name, so without this the
directory only grows. Its own lease and probe are never removed.

## Lock decisions

`clearStaleSingletonLocks` reads the lock's `<hostname>-<pid>` target and
re-evaluates the owner on every poll (the owner can change while we wait):

| Lock | Action |
| --- | --- |
| none | return at once (the common path stays instant) |
| another host, lease dead or missing | the owner is dead: clear at once, no wait |
| another host, lease live (or unreadable) | never delete it: drop a release request, poll every 250 ms up to `BROWSER_LOCK_WAIT_MS` (10 s), then fail with `BROWSER_BUSY_ELSEWHERE` |
| this host, pid gone | clear at once |
| this host, pid is a Chromium this process tracks for the profile | keep |
| this host, live pid that is not a Chromium on this profile | clear: a container restart reuses the hostname and the pid numbers. Checked with `/proc/<pid>/cmdline` containing `--user-data-dir=<this dir>` (`ps` where there is no `/proc`) |
| this host, a Chromium on this profile we do not track, its parent alive | another worker (`CLUSTER_ENABLED`) or another server on this machine: ask it to release, like another host |
| this host, the same, parent gone or reparented to PID 1 | an orphan nobody will close: stop it (SIGTERM, then SIGKILL), clear |
| this host, the process cannot be inspected | keep (and let Chromium's own check decide), the old behaviour |
| a regular file (`readlink` `EINVAL`) or a target with no pid | clear |
| `readlink` fails otherwise (`ESTALE`, `EIO`, `EACCES`) | treat as held: keep polling, then fail retryable, never delete. A lock that stays unreadable for a whole wait is logged once at error level with its path, since it will not heal by itself |

The lock wait also checks whether this process started shutting down, and the
spawn checks it once more right before `exec`, so a request in flight at
`SIGTERM` does not start a Chromium on a draining pod. A shutdown that begins
after `exec` but before DevTools answers also ends that wait at once: the
Chromium just started is closed gracefully (so its lock goes with it) and the
spawn fails with `BROWSER_SHUTTING_DOWN`.

## Release requests

A requester that finds a live owner writes `<profiles>/.release/<profileDirName>`
(`{ host, at }`). Every process polls that directory once a second. For a profile
whose Chromium it owns, it closes that Chromium gracefully (CDP `Browser.close`,
which removes the lock), releases its maps and deletes the marker; the
requester's next poll finds the lock gone and spawns. Measured against real
Chromium, the whole handover takes about a second. Several markers in one pass
are closed concurrently (8 at a time), so one slow browser does not hold up the
rest.

Two exceptions:

- If the browser is in use, the request is not answered and the marker stays:
  the requester times out with the retryable error. In use means any of: a live
  view attached (whether or not frames are moving, since a person may be looking
  at a still page), a `browser_*` tool call in flight for that user, a download
  in progress, a browser audio session, or a reconnect recipe (private tab)
  running. Once it is free, the marker is answered if the requester still waits;
  the portal re-attaches through the new pod after its first refused command.
- If no session owns the profile but its lock names this host with a dead pid
  (a Chromium that crashed or was killed here), the watcher clears that lock: the
  other host sees our live lease and will not.

The requester withdraws its marker when it stops waiting, either way.

**Abandoned markers.** A requester writes its marker once and withdraws it when
it stops waiting, at most `BROWSER_LOCK_WAIT_MS` later, so a marker older than
that plus 5 s belongs to a requester that died. It is deleted unanswered,
whatever the profile's state (owned here, busy, or nobody's): answering it would
close a browser nobody is waiting for. Its age is the marker's mtime against
`volumeNow()`, both on the volume's clock; the `at` in the file is the
requester's own clock and is only informational.

**The cache trim.** A Chromium's exit normally trims its profile caches. That is
skipped when the close answered a release request (the requester is about to
start on that profile) and when a `SingletonLock` that does not name the exiting
Chromium is on the profile at exit (someone else started there): deleting caches
under a running Chromium corrupts them.

## The retryable error

When the owner does not let go within `BROWSER_LOCK_WAIT_MS`, the spawn fails
with `BROWSER_BUSY_ELSEWHERE: ...; try again in a few seconds` and starts nothing.
The default wait is 10 s because a release normally completes in 1-2 s; it is
capped at 25 s, under the 30 s browser forward hop (`FORWARD_TIMEOUT_MS` in
`auth/affinity-forward.ts`), so the client gets the error and not a timeout.

- `browser_*` tools return `{ error: "BROWSER_BUSY_ELSEWHERE", retryable: true, retry_after_ms }`
  (and the same for `BROWSER_SHUTTING_DOWN`) instead of throwing.
- Live view `commands`: `409` with `Retry-After: 2` (`503` for shutting down); the
  portal re-attaches with its usual backoff and, if it is still busy after three
  tries, says the browser is busy on another server.
- `GET /api/auth/:integration`, `POST /api/browser-session/live-url` and the
  connect start answer `409`/`503` with `retryable: true`; the portal retries
  them three times with a growing pause before showing an error.
- `POST /api/connect/redeem` for a browser link opens the view anyway: warming
  was only a head start, and the view retries on its own.

## What shutdown does now

`src/shutdown.ts` runs these steps in order. Each has its own cap, sized from
`SHUTDOWN_TIMEOUT_MS` (default 25 s) so that the caps add up to no more than it
(10.5 + 6 + 1 + 2 + 3.5 + 2 s at the default), and all of them run under that one
deadline. A step that throws or hangs uses only its own slice, so the DB is still
closed when the browser close hangs. The process always exits: 0 when every step
finished, 1 otherwise; a hard timer forces exit at the deadline.

1. **HTTP** (drain up to 10 s). `app.close()` stops listening, closes idle
   keep-alive sockets and answers 503 to anything new on a busy one. Long-lived
   hijacked responses (live-view SSE, browser audio SSE, the audio uplink, the
   cross-worker audio forward) are registered with `trackLongLived` and ended at
   once; one that opens after shutdown began is ended on the spot. The audit copy
   is flushed **at the same time** (2 s), because Docker's default stop timeout
   SIGKILLs at 10 s, before the drain may be over.
2. **Browsers** (5 s for in-flight spawns and the close together, 6 s cap).
   `closeAllBrowserSessions` refuses new spawns (`BROWSER_SHUTTING_DOWN`), gives
   spawns in flight at most half the budget (one that lands later closes itself,
   and a close is chained onto any still pending), then sends every Chromium CDP
   `Browser.close` (SIGTERM when there is no socket or it fails) and SIGKILLs
   what is still running when the budget is nearly spent. The audio release is
   cut at what is left.
3. **Lease**: the host lease is removed, so another host can clear whatever lock
   is left at once.
4. **PulseAudio, the audit flush again, DB close**.

Every other place that stops a Chromium (the idle reaper, a release request, a
failed launch, a network-guard failure) now goes through the same graceful stop,
and a new session for a user waits for that user's close to finish rather than
racing its lock.

Signals: handlers use `on` plus a guard that ignores a repeat within 1 s (a
terminal Ctrl-C reaches primary and workers, then the primary forwards it, so one
key press can arrive twice). A second signal after that exits at once, which is
what a person pressing Ctrl-C twice in dev wants. Under `CLUSTER_ENABLED` the
primary stops re-forking, forwards the signal to every worker, waits up to
`SHUTDOWN_TIMEOUT_MS + 2 s`, SIGKILLs stragglers, and exits 1 when it had to kill
a worker or a worker exited non-zero, like a single process whose shutdown did
not finish.

## The tsx CLI as PID 1

The image ran `CMD ["tsx", "server/index.js"]`. The `tsx` CLI is a wrapper
process: it stays PID 1, relays a `SIGTERM` to the real server, waits 30 ms for
the child to acknowledge, sends it again, waits another 30 ms and then
**SIGKILLs** the child. The acknowledgement runs on the child's event loop, so a
loop busy for longer than that at the moment of the signal ends the server with
no shutdown at all, Chromium included. Reproduced with a script that keeps its
loop busy 100 ms at a time: under the `tsx` CLI a `SIGTERM` to the wrapper ended
it with exit 143 and the script's own handler never ran; under
`node --import tsx` the handler ran and the process exited 0.

The image now runs `CMD ["node", "--import", "tsx", "server/index.js"]`: Node is
PID 1 and receives the signal itself, and tsx is only the loader (plugins are
still `import()`ed as `.ts`). It resolves from `/app/node_modules/tsx`, the root
dependency tree the runtime stage copies from the builder. Since tsx is now
needed at runtime it is a `dependencies` entry of `packages/server` rather than
a devDependency that merely happened to be hoisted, so an install with
`--omit=dev` keeps it. The global `tsx` stays
installed for one-off scripts run in the container. An image that builds on this
one and does not override `CMD` gets the change for free.

## Readiness

There is no readiness route (only `GET /metrics` and TCP). Draining does not need
one: the server stops listening as soon as shutdown starts, so a TCP probe fails,
and the `preStop` sleep is what takes the pod out of the endpoints before the
signal arrives. `isDraining()` exists for a future readiness route.

## Recommended settings

```yaml
strategy:
  type: RollingUpdate
  rollingUpdate: { maxSurge: 1, maxUnavailable: 0 }
template:
  spec:
    terminationGracePeriodSeconds: 40   # > preStop (10) + SHUTDOWN_TIMEOUT_MS (25), with slack
    containers:
      - lifecycle:
          preStop:
            exec: { command: ["sleep", "10"] }
```

- `terminationGracePeriodSeconds` must exceed the `preStop` sleep plus
  `SHUTDOWN_TIMEOUT_MS` (plus 2 s under `CLUSTER_ENABLED` for the primary's
  slack), or the kubelet SIGKILLs the pod mid-drain and its locks stay behind
  until its lease lapses.
- `BROWSER_LOCK_WAIT_MS` no longer has to cover the old pod's lifetime: a dead or
  departed host is detected by its lease, and a live one is asked to let go. Keep
  it short (default 10 s).
- `BROWSER_HOST_LEASE_TTL_MS` (default 20 s) must stay well above the volume's
  attribute cache time. Node clock skew no longer matters: ages are judged on the
  file server's clock.
- 2+ replicas so `maxUnavailable: 0` has someone to serve while one drains.
- **Every route to a pod must hash on one ring.** Browser traffic reaches the
  owning pod by a consistent hash on the user's key. If two balancers each hash
  with their own ring (for example an nginx ingress ring for the portal host and
  an Istio ring for the internal forward URL the server uses between pods), the
  same user maps to different pods depending on the path a request took, and
  the browser ping-pongs: each pod asks the other to release it, closes and
  respawns, over and over. Send the portal host and the internal forward URL
  through the same balancer (one ring, the same pod endpoints) so both agree.

**The first rollout onto this version is unprotected.** Old pods write no lease,
so to a new pod every lock an old pod holds looks like one from a host with no
lease, which is "dead": it is cleared at once and a second Chromium can start on
a profile an old pod still uses, exactly the old behaviour. Old pods also do
not answer release requests. This happens once, for the rollout that introduces
leases; keep it short (or scale to one replica, or roll during a quiet hour),
and every later rollout is covered.

Docker Compose: set `stop_grace_period: 30s` on the service. Docker's default is
10 s, after which it SIGKILLs; the audit copy is flushed early for that case, but
the browsers may not have been closed yet.

## Single container (docker compose)

- `docker compose restart` (or a crash with a restart policy) keeps the
  container's hostname. The old lock names this host with a pid that is gone or
  is now some other process, so it is cleared at once.
- `docker compose up` after a change recreates the container with a new hostname.
  A graceful stop removed the old lease, so the old lock (if any survived) is
  cleared at once. After a SIGKILL the old lease looks alive for up to
  `BROWSER_HOST_LEASE_TTL_MS`: spawns for its users answer `BROWSER_BUSY_ELSEWHERE`
  until it lapses, which the portal and agents retry. `stop_grace_period` avoids
  that.
- Local `npm run dev` is one process on one host: every lock names this host, so
  only the same-host rules apply.

## Residuals

- **NFS attribute caching.** Clients cache file attributes for a few seconds by
  default (`acregmin` 3 s), so a lease's mtime and a lock's disappearance can be
  seen up to that late. The lease TTL is far longer than that, so a live host is
  never read as dead; a handover can take a few seconds more than the release
  itself.
- **A SIGKILLed host's lease** stays fresh for up to `BROWSER_HOST_LEASE_TTL_MS`.
  Its users get the retryable error until then (node loss, OOM, a grace period
  that ran out).
- **Ring rebinding.** Every scale event moves some users to another pod, and each
  move costs that user a browser close on the old pod and a cold spawn on the new
  one (tabs, scroll position and in-memory page state are lost; the profile, and
  so the logins, are kept). A user watching the live view on the old pod is not
  moved until the view re-attaches.
- **Clock skew** between nodes is out of the comparison (ages use the file
  server's clock). If the probe file cannot be written, the reader falls back to
  its own clock, and skew larger than the TTL could then make a live host look
  dead; keep nodes on NTP anyway.
- **A consumed connect link.** A cookie connect link whose redeem hits a busy
  browser is already spent; the person starts the connect again from the app
  page.
- **Zombies.** Node as PID 1 does not reap orphans reparented to it. Chromium
  reaps its own children, so this has not been seen; `docker run --init` (or
  `init: true` in Compose) adds a reaper if it ever is.
