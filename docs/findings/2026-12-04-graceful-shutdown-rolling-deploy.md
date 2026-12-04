# Graceful shutdown for rolling deploys

**Date:** 2026-12-04

## The overlap problem

Per-user headless Chromium profiles live on one shared volume
(`BROWSER_PROFILES_DIR`), one Chromium per user per process, and browser traffic
is routed to the owning process by a consistent hash on `X-Browser-Session`
([pod affinity](2026-09-10-browser-session-pod-affinity.md)). That holds as long
as each user's process is the only one alive.

Moving the deploy from `Recreate` to `RollingUpdate` (`maxSurge: 1`,
`maxUnavailable: 0`) breaks the assumption for a few seconds per rollout: the
hash ring changes as pods come and go, so a user's next request can land on the
new pod while their Chromium is still running in the old one. Two things then
went wrong:

1. **`clearStaleSingletonLocks` treated every lock as stale.** It was written for
   the [crashed pod case](2026-06-09-chromium-singleton-lock-stale.md) and
   deleted `SingletonLock`/`Socket`/`Cookie` before every spawn. On an overlap it
   deleted the lock of a Chromium that was very much alive in the old pod and
   started a second Chromium on the same profile. Two browsers writing one
   profile is how cookie stores and `Preferences` get corrupted.
2. **`SIGTERM` did not stop anything that mattered.** The handler stopped
   PulseAudio, flushed audit, closed the DB and called `process.exit(0)`. HTTP
   kept accepting until the exit, and every user Chromium died with its parent,
   which on Linux means no clean shutdown: the lock stays on the volume. Under
   `CLUSTER_ENABLED` it was worse: Kubernetes signals PID 1 only, the primary had
   no handler and died, and its workers were disconnected and exited on the spot
   (Node's cluster worker calls `process.exit` on IPC disconnect), so none of
   them ran even the partial shutdown. The primary's `exit` listener would also
   have re-forked workers during the stop.

Checked against real Chromium (Playwright's build): after CDP `Browser.close` or
`SIGTERM` the profile has no `SingletonLock`; after `SIGKILL` it does.

## What shutdown does now

`src/shutdown.ts` runs these steps in order, each with its own cap and all under
one deadline, `SHUTDOWN_TIMEOUT_MS` (default 25 s). A step that throws or hangs
is logged and skipped, the rest still run, and the process always exits (0 when
every step finished, 1 otherwise; a hard timer forces exit at the deadline).

1. **HTTP** (up to 40% of the budget, 10 s max). `app.close()` stops listening,
   closes idle keep-alive sockets and answers 503 to anything new on a busy one.
   Long-lived hijacked responses (live-view SSE, browser audio SSE, the audio
   uplink, the cross-worker audio forward) are registered with `trackLongLived`
   and ended at once, because they would hold `server.close()` open for as long
   as the client likes; the client reconnects, to a live pod. Ordinary requests
   get the drain window, then `closeAllConnections()`.
2. **Browsers** (20% of the budget, 5 s max). `closeAllBrowserSessions` refuses
   new spawns (`BROWSER_SHUTTING_DOWN`), waits for spawns already in flight,
   then for every session sends CDP `Browser.close` over the existing browser
   socket (SIGTERM when there is none or it fails), waits for exit and SIGKILLs
   whatever is left. Maps (`warmSessions`, `activeProfiles`), downloads and the
   per-user PulseAudio daemon are released. A browser closed this way removes
   its own lock, so the new pod's wait (below) ends in milliseconds.
3. **PulseAudio, audit flush, DB close**, as before.

Under `CLUSTER_ENABLED` the primary now handles `SIGTERM`/`SIGINT`: it stops
re-forking, forwards the signal to every worker, waits up to
`SHUTDOWN_TIMEOUT_MS + 2 s` and SIGKILLs stragglers. Handlers use `on` plus an
idempotence flag rather than `once`, so a second signal (a terminal Ctrl-C
reaches primary and workers, then the primary forwards it) cannot fall through
to the default handler and kill a worker mid-drain.

## Safer lock clearing

`clearStaleSingletonLocks` now reads the lock's `<hostname>-<pid>` target:

| Lock | Action |
| --- | --- |
| none | return at once (the common path stays instant) |
| this host, pid alive | keep it: a live Chromium here (another worker in this pod) owns the profile; the spawn then fails rather than start a second browser |
| this host, pid gone | clear at once (a SIGKILLed or crashed local browser) |
| another host | poll every 250 ms for up to `BROWSER_LOCK_WAIT_MS` (default 15 s); if it disappears, spawn without deleting anything; if it is still there, clear it as stale so a crashed pod's lock never blocks the profile forever |
| not a symlink, unparsable | clear at once |

"Pid alive" is a signal-0 probe (`EPERM` counts as alive). A recycled pid that is
not Chromium keeps the lock, which is harmless: Chromium's own singleton code
checks the process and takes over a lock whose owner is not a Chromium.

## Readiness

There is no readiness route (only `GET /metrics` and TCP). Draining does not need
one: the server stops listening as soon as shutdown starts, so a TCP probe fails,
and the `preStop` sleep is what takes the pod out of the endpoints before the
signal arrives. `isDraining()` exists for a future readiness route.

## Recommended Kubernetes settings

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
  slack), or the kubelet SIGKILLs the pod mid-drain and the locks stay behind.
- `BROWSER_LOCK_WAIT_MS` should cover how long an old pod can keep a browser
  after the new pod starts routing to itself: roughly the `preStop` sleep plus
  the HTTP drain plus the browser close. 15 s fits the defaults above; with a
  longer `preStop` raise it to match.
- 2+ replicas so `maxUnavailable: 0` has someone to serve while one drains.

## Residuals

- A request already being served by the old pod during its drain window can
  still use its Chromium; the new pod's spawn for the same user waits on the
  lock meanwhile and so takes up to the drain time longer on that one request.
- A pod that is SIGKILLed (node loss, OOM, grace period exceeded) still leaves a
  lock; the new pod waits `BROWSER_LOCK_WAIT_MS` once before clearing it.
- The idle reaper (`closeBrowserSession`) still SIGKILLs. Its lock is on the
  same host with a dead pid, so the next spawn there clears it at once; only a
  spawn from another pod for that user would wait it out.
