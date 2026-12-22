# Space rooms Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (or subagent-driven-development) to implement this plan task-by-task.

**Goal:** Let viewers who have the same Space (and namespace) open see each other's presence and exchange small messages, through a light best-effort relay, and block WebRTC in Spaces first.

**Architecture:** The Space page talks to the portal shell over the existing MessagePort (`workbench.room(ns)`). A framework-free `RoomClient` in the portal holds one SSE stream per tab and sends batched POSTs (one in flight, at most one per 100 ms). Server routes in the spaces API scope stamp identity and publish envelopes on a `RoomBus` (Redis pub/sub in production, in-process for dev/tests); each pod forwards bus messages to its local streams. Presence snapshots and conn records live in the bus store (Redis), never in Node beyond a per-stream object.

**Tech Stack:** Fastify 5, PostgreSQL (one new column), ioredis, vitest, React portal, plain-JS SDK string.

**Spec:** `docs/superpowers/specs/2026-12-22-space-rooms-design.md`

**Test setup (local):** PostgreSQL 16 at `127.0.0.1:5432` (`docker run -d --name wb-test-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=workbench_test -p 127.0.0.1:5432:5432 postgres:16`), Redis at `127.0.0.1:6379` (`redis-server`). Server tests: `cd packages/server && NODE_ENV=test npx vitest run <files>`. Portal tests: `cd packages/portal && npx vitest run <files>`.

**Deviations from the spec, decided while planning:**
- The admin "off switch" is an env var (`ROOMS_ENABLED`, default true), not an instance setting with UI. Same effect, no admin UI work.
- Rooms are keyed by Space name plus `createdAt` (the generation), because Spaces have no id column. A re-created Space with a reused name gets new keys.
- The chosen display name and visibility are remembered in the portal's `localStorage` per Space, not on the server (no storage).

---

## Wire protocol (both sides build to this)

### HTTP (spaces API scope, portal session only)

`GET /api/spaces/:name/room/events?conn=<id>&visible=0|1&display=<name>`
- Opens the tab's stream. `conn` present = resume within grace (server keeps it if the record exists and belongs to the user), else a new conn is minted.
- Refusals before streaming, JSON `{code,message}`: 404 `NOT_FOUND`, 403 `CONSENT_REQUIRED`, 409 `ROOM_NOT_DECLARED`, 503 `ROOM_UNAVAILABLE`.
- Stream: `text/event-stream`, `: ping` every 15 s. Events:
  - `event: ready` `data: {"conn","peer","resumed":bool,"name":string|null,"visible":bool}`
  - `event: room` `data: <envelope JSON>` (see below)
  - `event: closed` `data: {"reason":"ACCESS_REVOKED"|"ROOM_UNAVAILABLE"|"SLOW"|"REPLACED"}` then the stream ends.

`POST /api/spaces/:name/room` body `{ "conn": string, "ops": Op[] }` (at most 32 ops, body at most 48 KB)
- `Op` is one of:
  - `{ "op": "join", "ns": string }` -> result `{ ok: true, self: Peer, peers: Peer[], count: number }` (snapshot)
  - `{ "op": "leave", "ns": string }` -> `{ ok: true }`
  - `{ "op": "presence", "ns": string, "patch": object | null }` -> `{ ok: true }`
  - `{ "op": "send", "ns": string, "data": any }` -> `{ ok: true, seq: number }`
  - `{ "op": "visibility", "visible": boolean, "name"?: string }` -> `{ ok: true, name: string | null }`
- Response 200 `{ results: Array<{ ok: true, ... } | { ok: false, code, message, retryAfterMs? }> }`, one per op, in order. Whole-request refusals: 401, 404, 403 `CONSENT_REQUIRED`, 409 `ROOM_NOT_DECLARED`, 410 `CONN_GONE` (unknown conn or another user's), 503 `ROOM_UNAVAILABLE`.

### Envelope (`event: room` data, also what the bus carries)

```json
{ "ns": "gdoc:1AbC", "t": "presence" | "msg" | "leave",
  "from": { "conn": "c_...", "peer": "p_...", "name": "Ana", "owner": false },
  "seq": 12, "v": 7, "ts": 1766390000000,
  "state": { },            // t=presence: the full merged state after the patch
  "data": { }              // t=msg
}
```

- `v` is the sender conn's presence version (monotonic); receivers keep the highest per conn and ignore lower, and a `leave` with version v removes the conn unless a higher v arrives later.
- Messages are not echoed to the sender's own conn (the hub skips the conn that sent them).

### Peer (snapshot entries and `onPresence`)

`{ conn, peer, name, owner, state, v }` (the SDK adds `self: boolean`).

### Port (page <-> shell), added to the existing protocol

Requests (`{__wb:1,id,type,payload}`): `room.join {ns}` -> `{ self, peers, count }`; `room.leave {ns}`; `room.presence {ns, patch}`; `room.send {ns, data}`.
Events (`{__wb:1,type:"event",name:"room",ns,kind,...}`): `kind:"presence"` with `peers` (full list, coalesced per animation frame) and `count`; `kind:"message"` with `from, data, seq, ts`; `kind:"status"` with `state`, `reason?`, `gap?`.

### Limits

| Limit | Value | Code |
|---|---|---|
| namespace | 1..256 chars, no control chars; `""` not allowed, the whole-Space room is `"*"` internally (SDK maps `room()` to `"*"`) | `INVALID_DATA` |
| presence state after merge | 1024 bytes JSON, depth 8, plain object | `TOO_LARGE` / `INVALID_DATA` |
| message data | 4096 bytes JSON, depth 8 | `TOO_LARGE` / `INVALID_DATA` |
| display name | 1..32 chars, printable, no bidi/control, trimmed | `INVALID_DATA` |
| rooms per conn | 4 | `ROOM_LIMIT` |
| conns per room | 50; per person per room 5 | `ROOM_FULL` |
| sends | 10 per second per conn (bus counter) | `RATE_LIMITED` + `retryAfterMs` |
| streams per process | `ROOM_MAX_STREAMS` (2000) | `ROOM_UNAVAILABLE` |
| stream buffer | 32 KB outbound, or not drained for 10 s | close `SLOW` |
| conn grace | 10 s after the stream drops | |
| access recheck | every 60 s per stream, plus a kick on share change, delete, update | close `ACCESS_REVOKED` |

---

### Task 1: Block WebRTC in Spaces (ships independently)

**Files:**
- Modify: `packages/server/src/spaces/routes.ts` (spaceCsp)
- Modify: `packages/server/tests/spaces/routes.test.ts:28`, `packages/server/tests/space-origins.test.ts:58`
- Create: `docs/findings/2026-12-22-space-webrtc-exfiltration.md`

**Step 1:** Update the expected CSP strings in both tests to include `webrtc 'block'` right after `connect-src 'none'`. Run them: FAIL.
**Step 2:** Add `"webrtc 'block'",` after `"connect-src 'none'",` in `spaceCsp()`. Run: PASS.
**Step 3: Real-browser check.** Script in the scratchpad with Playwright Chromium (`NODE_PATH=<repo>/node_modules`): serve a page with the full Space CSP header (sandbox included) that runs `new RTCPeerConnection()`, `createDataChannel`, `createOffer`, `setLocalDescription` with a STUN server, and records `icecandidate` events and errors; run once with and once without `webrtc 'block'`. Record what Chromium and WebKit do. If a browser ignores the directive, add the SDK defence in depth (Task 1b) and say so in the finding.
**Step 1b (only if needed):** in `sdk.ts`, before defining `workbench`, shadow `RTCPeerConnection`/`webkitRTCPeerConnection` with a throwing constructor on `window` (configurable false). Note in the finding that page script that runs before the SDK can still keep a reference, so this is not a boundary.
**Step 4:** Write the finding. Commit: `fix(spaces): block WebRTC in Space pages`.

### Task 2: Config and the Redis dependency

**Files:** `packages/server/package.json`, `packages/server/src/config.ts`, `.env.example`

Add `ioredis` (dependency). Config (zod, same style as neighbours):
- `REDIS_URL: z.string().optional()`
- `ROOMS_ENABLED: boolean-ish, default true` (reuse the boolean coercion pattern the file already uses for `CLUSTER_ENABLED`)
- `ROOM_MAX_STREAMS: z.coerce.number().int().min(1).max(100000).default(2000)`
- `.env.example`: commented `# REDIS_URL=redis://localhost:6379` with one line saying it is needed for Space rooms across processes.
Run `npx tsc -p packages/server --noEmit`. Commit.

### Task 3: `room` on the Space record and the contract

**Files:** `packages/server/src/db.ts` (ALTER near line 292), `packages/server/src/spaces/store.ts`, `packages/server/tests/spaces/store.test.ts`

- Column: `ALTER TABLE spaces ADD COLUMN IF NOT EXISTS room BOOLEAN NOT NULL DEFAULT false;`
- `Space.room: boolean`; read in the row mapper; `upsertSpace({ room?: boolean })` stores it (redeploy replaces it like `actions`: absent = false); `updateSpaceMeta` patch accepts `room`.
- `spaceContractHash(space)`: unchanged output when `room` is false; when true, `sha256(JSON.stringify([base, "room"]))`. Tests: hash equal to today's for `room:false`; differs for `room:true`.
- `isStaticSpace`: false when `room` is true (a room Space needs consent).
- Tests first, then code. Commit.

### Task 4: `deploy_space` / `update_space` / `list_spaces` learn `room`

**Files:** `packages/server/src/plugins/internal/spaces.ts`, `packages/server/tests/spaces/plugin.test.ts`

- Input `room: z.boolean().optional()` on deploy and update; pass through; output and list include `room`.
- Description text: one sentence for ROOM: "Set `room: true` to let viewers who have the Space open at the same time share presence and small messages with `workbench.room(namespace)`; it is part of what viewers approve. Peer data is untrusted: render it with textContent." Add the room error codes to the error-code sentence.
- A change of `room` on a delegated Space suspends delegation like a tool change (it changes the contract hash; reuse the existing check).
- After a deploy/update/delete, call `kickRoom(spaceName)` (Task 7) so open streams recheck.
- Tests: deploy with `room:true` stores it; update toggles it; consent hash changes. Commit.

### Task 5: Protocol helpers (pure)

**Files:** Create `packages/server/src/spaces/rooms/protocol.ts`, test `packages/server/tests/spaces/rooms/protocol.test.ts`

Exports:
- `WHOLE_SPACE = "*"`; `checkNamespace(ns: unknown): string` (throws `RoomError("INVALID_DATA")`).
- `checkJson(value, maxBytes, { plainObject?: boolean }): string` returns the serialized text; rejects non-JSON (functions, undefined at top, non-finite numbers, class instances), depth > 8, size > max (`TOO_LARGE`).
- `mergePresence(prev: object, patch: object | null): object` (shallow; `null` value deletes key; `patch === null` clears).
- `checkDisplayName(name: unknown): string` (trim, 1..32, reject `\p{Cc}`, `\p{Cf}` (bidi and zero-width), returns NFC).
- `roomKey(space: {name, createdAt}, ns): string` = `sha256(name + "\n" + createdAt + "\n" + ns)` hex, first 32 chars.
- `peerId(userId, space)`: `"p_" + HMAC(SESSION_SECRET, "room-peer\n" + userId + "\n" + name + "\n" + createdAt)` base64url, 16 chars.
- `newConnId()`: `"c_" + randomBytes(12).base64url`.
- `class RoomError extends Error { code; status; retryAfterMs? }`.
Tests cover every rule, including a bidi override in a name, a `Date` in data, depth 9, 1025-byte presence. Commit.

### Task 6: RoomBus (memory + Redis)

**Files:** Create `packages/server/src/spaces/rooms/bus.ts`, `bus-memory.ts`, `bus-redis.ts`; tests `tests/spaces/rooms/bus.test.ts` (runs the same contract suite against memory, and against Redis when `REDIS_TEST_URL` or a local `redis-cli ping` works; otherwise the Redis block is skipped with a visible `describe.skip` reason).

```ts
export interface RoomBus {
  readonly kind: "memory" | "redis";
  available(): boolean;                                   // false while Redis is disconnected
  publish(channel: string, payload: string): Promise<void>;
  subscribe(channel: string, onMessage: (payload: string) => void): () => void; // refcounted per channel
  // presence store, per room key
  putMember(room: string, conn: string, json: string, now: number): Promise<void>;
  dropMember(room: string, conn: string): Promise<void>;
  members(room: string, since: number): Promise<Array<{ conn: string; json: string }>>;
  prune(room: string, before: number): Promise<string[]>; // removed conns
  // conn records (who owns a conn, visibility, rooms), TTL in ms
  putConn(conn: string, json: string, ttlMs: number): Promise<void>;
  getConn(conn: string): Promise<string | null>;
  dropConn(conn: string): Promise<void>;
  // fixed-window counter: returns { allowed, retryAfterMs }
  hit(key: string, limit: number, windowMs: number, now: number): Promise<{ allowed: boolean; retryAfterMs: number }>;
  close(): Promise<void>;
}
export function getRoomBus(): RoomBus; // memory when REDIS_URL is unset; null-safe singleton
export function roomsUsable(): { ok: true } | { ok: false; reason: string }; // ROOMS_ENABLED, CLUSTER_ENABLED without REDIS_URL, bus.available()
```

Redis layout, all under `wb:<inst>:` where `inst` = first 8 hex of `sha256(SESSION_SECRET)`: channel `room:<roomKey>`, control channel `rooms:ctl`, ZSET `room:<roomKey>:m` (score = last seen) plus HASH `room:<roomKey>:s` (conn -> json), both with a 1 h EXPIRE refreshed on write, conn record `conn:<id>` (PX ttl), counter `rate:<key>:<window>` (INCR + PEXPIRE). One publisher connection and one subscriber connection per process (`ioredis` with `lazyConnect: false`, `maxRetriesPerRequest: 1`, `enableOfflineQueue: false` so calls fail fast while Redis is down). Commit.

### Task 7: RoomHub (per process) and the routes

**Files:** Create `packages/server/src/spaces/rooms/hub.ts`, `packages/server/src/spaces/rooms/routes.ts`; modify `packages/server/src/spaces/api.ts` (register inside the session scope, reusing `viewerOf`, `openable`, `checkConsent`, `policyRows`); tests `tests/spaces/rooms/routes.test.ts`.

Hub state per process: `streams: Map<conn, Stream>`; `roomSubs: Map<roomKey, { unsub, conns: Set<conn> }>`. `Stream = { conn, userId, space: {name, createdAt, ownerId}, peer, name|null, visible, owner, rooms: Map<ns, roomKey>, v: number, seq: number, write(event, data): boolean, close(reason), lastAccessCheck }`.

Behaviour:
- **open (GET):** check `roomsUsable()`, `openable`, `space.room` (409), consent (403), stream count < `ROOM_MAX_STREAMS` (503). Resume: if `conn` query names a conn record owned by this user for this Space, reuse id, rooms are rejoined by the client (the hub does not remember them). Write `ready`. Store conn record (`putConn`, ttl 30 s) and refresh it every 10 s while the stream lives. Ping every 15 s. On close: keep the conn record for the 10 s grace (re-put with ttl 10 s), then for each room `dropMember` and publish `leave` (skip if a resumed stream took the conn over). `trackLongLived(res)`.
- **Write path:** `write` serializes `event: X\ndata: <json>\n\n`; if `res.writableLength > 32768` close with `SLOW` (the client reconnects with resume and gets a gap).
- **POST:** load conn record (`getConn`), 410 if missing or another user/Space. Access: if the stream for this conn is local, use its `lastAccessCheck`; otherwise re-run `openable` + consent at most once per 60 s per conn (keep `accessCheckedAt` in the conn record). Process ops in order:
  - `join`: limit 4 rooms (`ROOM_LIMIT`); members count < 50 and own conns < 5 (`ROOM_FULL`); add ns to record; if the stream is local subscribe the room channel (refcounted) — if the stream lives on another pod, publish a ctl message `{type:"join", conn, ns, roomKey}` so that pod subscribes; return the snapshot from `members(room, now - 45_000)` with the caller excluded, plus `count` (hidden members).
  - `presence`: requires visible (`NOT_VISIBLE`); merge with stored state, check 1 KB; `v++`; `putMember` at most once per second per conn (keep the last write time in the record), publish envelope `t:"presence"`.
  - `send`: requires visible; `checkJson(data, 4096)`; `hit("send:"+conn, 10, 1000)`; publish `t:"msg"` with `seq`.
  - `leave`: `dropMember`, publish `t:"leave"`, unsubscribe if local and no other local conn uses it.
  - `visibility`: set visible/name (`checkDisplayName`, de-duplicate visible names in each joined room by appending ` (2)`, ` (3)`); going hidden publishes `leave` in each room and stores a hidden member (`{hidden:true}`) so it stays counted; going visible publishes `presence` with an empty state.
- **Members:** hidden conns are stored as members with `{"h":1}` and are only counted. Snapshot `peers` lists visible ones; `count` = hidden ones.
- **Bus delivery:** for a room message, write to every local stream subscribed to that room except `from.conn` for `msg` (presence and leave go to all others too, never to the sender).
- **Prune timer (every 15 s, unref):** for each subscribed room, `prune(room, now - 45_000)` and deliver a `leave` locally for each removed conn. Each stream refreshes its own members' scores in the same tick (`putMember` with the stored json) so live conns never age out.
- **Control channel `rooms:ctl`:** `{type:"kick", space}` -> every local stream of that Space rechecks access now; `{type:"join"|"leave", conn, ns, roomKey}` -> subscribe/unsubscribe for that local stream. `kickRoom(spaceName)` publishes the kick.
- **Access recheck timer (every 60 s per stream):** re-run `openable` + consent + `space.room` + `space.createdAt` unchanged; on failure close with `ACCESS_REVOKED`. Disabled users: `getUserById` is already part of the scope hook, rerun `verifySession` is not possible on a stream, so the recheck also reads the user's disabled/pending status (`isUserBlocked` or the helper the scope hook uses).
- **Bus down:** `roomsUsable()` false -> GET 503, POST 503; open streams get `closed {reason:"ROOM_UNAVAILABLE"}` when the bus reports disconnect.

Tests (memory bus, `app.inject` for POST, a real `listen(0)` + `fetch` for the SSE stream):
1. GET without `room:true` -> 409; without consent -> 403; viewer without access -> 404.
2. Two viewers: A joins `doc1`, B joins `doc1`; A sets presence; B's stream gets `t:"presence"` with `from.name`, and the `from` cannot be forged (an op carrying `from` is ignored).
3. Namespace isolation: C in `doc2` gets nothing from `doc1`.
4. Hidden by default: presence from a hidden conn -> `NOT_VISIBLE`; hidden conn appears in `count` not `peers`.
5. Limits: 4 rooms, 1 KB presence, 4 KB data, 10 sends/s -> `RATE_LIMITED`, bad name.
6. Conn of another user -> 410.
7. Access revoked: remove the share, publish kick -> stream gets `closed ACCESS_REVOKED`.
8. Resume: drop stream, reopen with `?conn=` within 10 s -> `resumed:true`, peers saw no `leave`; after the grace they do.
9. Two hubs on one Redis (only when Redis is reachable): two Fastify apps sharing Redis, viewer on each, cross-pod presence and message delivery, prune removes a member whose pod "crashed" (stop refreshing).
Commit after each green group.

### Task 8: SDK `workbench.room`

**Files:** `packages/server/src/spaces/sdk.ts`, `packages/server/tests/spaces/sdk.test.ts`

Add inside the IIFE:
```js
var rooms = new Map(); // ns -> room object
function room(ns) { /* ns undefined -> "*"; validate string 1..256, no control chars -> throws WorkbenchError INVALID_ARGS synchronously */
  // returns the existing object for the same ns (one join per ns)
  // room = { ns, self, count, peers, onPresence(cb)->off, onMessage(cb)->off, onStatus(cb)->off,
  //          setPresence(patch) -> Promise, send(data) -> Promise, leave() -> Promise, ready: Promise }
  // join is requested immediately: request("room.join", {ns}); on result set self/peers/count, fire presence listeners
}
```
- `setPresence(patch)`: `patch` must be `null` or a plain object; copied with `snapshot`. `send(data)`: copied with `snapshot`.
- Port events: `msg.name === "room"` routes by `msg.ns` to the room object: `kind:"presence"` replaces `peers` (adds `self: p.conn === self.conn`), sets `count`, calls listeners; `kind:"message"` calls listeners with `{from,data,seq,ts}`; `kind:"status"` calls status listeners.
- Listener errors are reported like route listeners (reportError), never thrown out of the port handler.
- `leave()` removes from the map and requests `room.leave`.
- Export on `workbench` as `room`.
Tests in the existing jsdom/vm harness of `sdk.test.ts`: validation, request shapes on the port, event routing to the right ns, `self` flag, leave. Commit.

### Task 9: Portal `RoomClient`

**Files:** Create `packages/portal/src/spaces/room-client.ts`, test `packages/portal/src/spaces/room-client.test.ts`; modify `packages/portal/src/spaces-api.ts` (`postRoomOps`, `openRoomStream` helpers returning a `Response`).

```ts
export interface RoomClientOptions {
  spaceName: string;
  fetchStream(query: string, signal: AbortSignal): Promise<Response>;   // GET .../room/events?...
  postOps(conn: string, ops: RoomOp[]): Promise<RoomOpResult[]>;          // throws SpaceApiError on whole-request failure
  identity(): { visible: boolean; name: string | null };                  // from localStorage via the shell
  onEvent(ns: string, event: RoomPortEvent): void;                         // the bridge forwards to the port
  onPeers?(ns: string, peers: Peer[], count: number): void;                // the shell's own presence strip ("*" and the namespaces)
  onClosed?(reason: string): void;                                         // ACCESS_REVOKED, ROOM_NOT_DECLARED ... -> shell shows a line
  now?(): number; setTimer?: typeof setTimeout; clearTimer?: typeof clearTimeout;
  raf?(cb: () => void): void; visibility?(): "visible" | "hidden"; random?(): number;
}
export interface RoomClient {
  join(ns: string): Promise<{ self: Peer; peers: Peer[]; count: number }>;
  leave(ns: string): Promise<void>;
  setPresence(ns: string, patch: object | null): Promise<void>;
  send(ns: string, data: unknown): Promise<void>;
  setVisibility(visible: boolean, name: string | null): Promise<void>;
  visibilityChanged(): void;   // document visibilitychange
  dispose(): void;
}
```
Behaviour:
- Lazy: no stream until the first `join`. Connect: `fetchStream`, parse SSE frames (copy the frame parser used by `CdpScreencast.tsx` into a small exported `parseSse` here), wait for `ready`, remember `conn`, then replay joins for every ns the page holds and resend each ns's last presence; emit `status open` (with `gap:true` after a resume).
- Ops queue: `presence` ops coalesce per ns (latest patch merged client-side into one op); `send` ops keep order. A flush runs at most every 100 ms, with one POST in flight; each op's promise settles from its result (`{ok:false}` rejects with a `SpaceApiError`-like `{code,message}`).
- Incoming `event: room`: keep a `peers` map per ns (`conn -> peer`, keep highest `v`, `leave` removes when `v >= stored`); presence events are coalesced and delivered once per animation frame per ns as `kind:"presence"` with the full list; messages go out at once as `kind:"message"`.
- Hidden tab: while `visibility() === "hidden"`, presence ops are dropped (not queued); after 60 s hidden, abort the stream; when visible again, reconnect with resume.
- Reconnect: on stream end or network error, retry with jittered backoff (500 ms doubling to 15 s, `random()` jitter), passing `?conn=` while within 10 s of the drop; `closed` with `ACCESS_REVOKED`, `ROOM_NOT_DECLARED`, or a 403/404/409 on connect is final: emit `status closed` to every ns and call `onClosed`.
- `dispose()`: abort the stream, clear timers, drop queued ops.
Tests with fake timers, a fake `fetchStream` that returns a `ReadableStream` the test writes SSE into, and a fake `postOps`: batching (two presence calls in 100 ms -> one op), one POST in flight, join replay after reconnect with `?conn=`, `gap` flag, peers versioning, hidden tab drop and close, final closes. Commit.

### Task 10: Bridge wiring

**Files:** `packages/portal/src/spaces/bridge.ts`, `packages/portal/src/spaces/bridge.test.ts`

- `BridgeOptions.room?: () => RoomClient | null` (null when the Space has no room or rooms are unavailable -> requests fail with `ROOM_NOT_DECLARED` or `ROOM_UNAVAILABLE`).
- `SpaceBridge.roomEvent(ns, event)` posts `{__wb:1,type:"event",name:"room",ns,...event}` to the port (only while not disposed).
- `dispatch` cases: `room.join`, `room.leave`, `room.presence`, `room.send`; validate `ns` string 1..256 and payload shapes; `room.presence`/`room.send` payload must be JSON-cloneable (already true off the port).
- `dispose()` also calls the room client's `dispose` (the bridge does not own it; the shell does: the shell disposes both).
Tests: each request type reaches a fake RoomClient with the right args; errors map to replies; `roomEvent` after dispose posts nothing. Commit.

### Task 11: Shell UI (presence strip, Visible switch, name)

**Files:** `packages/portal/src/pages/SpaceShell.tsx`, create `packages/portal/src/spaces/RoomPresence.tsx`, add `room?: boolean` to `SpaceDetail` in `packages/portal/src/spaces-api.ts` and return `room` from `GET /api/spaces/:name` in `packages/server/src/spaces/api.ts`.

- When `space.room` is true, the shell creates a `RoomClient` (one per shell mount) and passes `room: () => client` to the bridge; on `onEvent` it calls `bridgeRef.current?.roomEvent`.
- `RoomPresence` (in the Space header bar): avatars of visible peers across the Space's rooms the page has joined (deduplicated by `peer`), `+N watching`, and a toggle button: "Hidden" / "Visible as <name>". Turning visible the first time opens a small inline form for the display name (prefilled from `localStorage["awb_room_name"]`, 1..32 chars), Save sets `localStorage["awb_room:<space>"] = {visible:true,name}` and calls `setVisibility`. Each avatar has `title="<name> (name chosen by this viewer)"`; the owner gets "owner".
- Follow the portal UI conventions in `docs/findings/2026-11-28-ui-consistency.md` (tokens, no emoji).
- Unit test the pure part (dedupe and labels) in `RoomPresence.test.tsx` if the portal has React test setup; otherwise test a pure helper `presenceSummary(peersByNs)`.
Commit.

### Task 12: Docs

**Files:** `docs/site/_content/guides/spaces.md` (a "Live presence and messages" section + SDK signatures + errors + the untrusted-data and namespace warnings), `docs/site/_content/integrations/spaces.md` (short section, link), `docs/site/_content/deploy/docker.md` and `deploy/install.md` or `reference/environment.md` (`REDIS_URL`, `ROOMS_ENABLED`, `ROOM_MAX_STREAMS`), `docker-compose.yml` (optional `redis` service, commented or behind a profile), `docs/findings/2026-12-22-space-rooms.md` (what was non-obvious), `CLAUDE.md` findings index (two lines). Build docs: `node docs/site/build.mjs` must pass. Commit.

### Task 13: Verification

1. `cd packages/server && NODE_ENV=test npx vitest run` (full suite) with Redis up: all pass, room Redis tests not skipped.
2. `cd packages/portal && npx vitest run` full: pass.
3. `npm run build` at the root: pass. `cd packages/server && npm run typecheck:tests`: pass.
4. Real browsers: a script starts the server (`DATABASE_URL` to the test container, `REDIS_URL`, a seeded user and session token, a deployed `room:true` Space whose page uses `workbench.room("doc1")`), starts the portal dev server, opens two Chromium contexts with sessions for two users, and checks: cursor presence round trip, chat message round trip, hostile string stays text, namespace isolation (`doc2`), hidden viewer counted. If the portal login cannot be scripted, drive the shell through its session token in `localStorage["awb_token"]`.
5. ACCEPTANCE: all green, and the spec's limits hold in tests. Record results in the final message.
