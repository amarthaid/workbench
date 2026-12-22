// HTTP for Space rooms, registered inside the spaces API scope (portal session
// only). GET .../room/events is the tab's one SSE stream; POST .../room carries
// a batch of ops. Wire protocol: docs/superpowers/plans/2026-12-22-space-rooms.md.
//
// The cost model: opening a stream checks access with the database once; a
// POST then reads only the conn record from the bus. Access is rechecked every
// 60 s per stream (and at once on a kick); a POST that lands away from its
// stream's process rechecks at most once per 60 s per conn.
import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "../../config";
import { verifySessionJwt } from "../../auth/session";
import { getUserById } from "../../auth/users";
import { isUserDisabled } from "../../auth/user-status";
import { trackLongLived } from "../../shutdown";
import type { Viewer } from "../access";
import type { Space } from "../store";
import { roomsUsableNow } from "./bus";
import { getRoomHub, type ConnRecord, type RoomHub } from "./hub";
import { MAX_BODY_BYTES, MAX_OPS, OpContext, runOps } from "./ops";
import { checkDisplayName, newConnId, peerId } from "./protocol";

export interface RoomRouteDeps {
  viewerOf(request: object): Viewer;
  openable(name: string, viewer: Viewer): Promise<Space | null>;
  consented(space: Space, userId: string): Promise<boolean>;
  hub?: () => RoomHub;
}

type Refusal = { status: number; code: string; message: string };
type Access = { ok: true; space: Space } | ({ ok: false } & Refusal);

const NOT_FOUND: Refusal = { status: 404, code: "NOT_FOUND", message: "This Space does not exist or was not shared with you." };
const NOT_DECLARED: Refusal = { status: 409, code: "ROOM_NOT_DECLARED", message: "This Space did not declare a room." };
const NO_CONSENT: Refusal = { status: 403, code: "CONSENT_REQUIRED", message: "Approve this Space first." };
const GONE: Refusal = { status: 410, code: "CONN_GONE", message: "This room connection has ended. Open the stream again." };

function unavailable(message = "Rooms are unavailable right now."): Refusal {
  return { status: 503, code: "ROOM_UNAVAILABLE", message };
}

function refuse(reply: FastifyReply, r: Refusal) {
  return reply.code(r.status).send({ code: r.code, message: r.message });
}

function bearer(request: FastifyRequest): string {
  const auth = request.headers.authorization;
  return typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : "";
}

function parseRecord(raw: string | null): ConnRecord | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as ConnRecord;
    return r && typeof r === "object" && typeof r.u === "string" ? r : null;
  } catch {
    return null;
  }
}

export function registerRoomRoutes(scope: FastifyInstance, deps: RoomRouteDeps): void {
  const hubOf = deps.hub ?? getRoomHub;

  /**
   * Everything a stream needs to stay open: a valid session for this user
   * (signature and expiry, then disabled or pending), the Space still openable
   * by them, still declaring a room, and consented. Database errors throw.
   */
  async function access(userId: string, name: string, token: string): Promise<Access> {
    let session;
    try {
      session = await verifySessionJwt(token);
    } catch {
      return { ok: false, status: 401, code: "UNAUTHENTICATED", message: "Sign in to the portal to open Spaces." };
    }
    if (session.userId !== userId || (await isUserDisabled(userId))) {
      return { ok: false, status: 401, code: "UNAUTHENTICATED", message: "Sign in to the portal to open Spaces." };
    }
    const user = await getUserById(userId);
    const viewer: Viewer = { userId, email: user?.email ? user.email.toLowerCase() : null };
    const space = await deps.openable(name, viewer);
    if (!space) return { ok: false, ...NOT_FOUND };
    if (!space.room) return { ok: false, ...NOT_DECLARED };
    if (!(await deps.consented(space, userId))) return { ok: false, ...NO_CONSENT };
    return { ok: true, space };
  }

  scope.get<{ Params: { name: string }; Querystring: { conn?: string; visible?: string; display?: string } }>(
    "/:name/room/events",
    async (request, reply) => {
      const hub = hubOf();
      const viewer = deps.viewerOf(request);
      const usable = await roomsUsableNow(hub.bus);
      if (!usable.ok) return refuse(reply, unavailable(usable.reason));
      const space = await deps.openable(request.params.name, viewer);
      if (!space) return refuse(reply, NOT_FOUND);
      if (!space.room) return refuse(reply, NOT_DECLARED);
      if (!(await deps.consented(space, viewer.userId))) return refuse(reply, NO_CONSENT);
      if (hub.streams.size >= config.ROOM_MAX_STREAMS) return refuse(reply, unavailable("This server has too many open rooms. Try again shortly."));

      const q = request.query ?? {};
      // Visible needs a valid name; anything else opens hidden, never refused,
      // so a stale stored name cannot keep a tab out of the room.
      let visible = q.visible === "1";
      let base: string | null = null;
      if (visible) {
        try {
          base = checkDisplayName(q.display);
        } catch {
          visible = false;
        }
      }
      const now = Date.now();
      const sid = crypto.randomBytes(9).toString("base64url");
      const token = bearer(request);

      let conn: string;
      let rec: ConnRecord | null = null;
      let resumed = false;
      try {
        if (typeof q.conn === "string" && q.conn.length > 0 && q.conn.length <= 64) {
          const prev = parseRecord(await hub.bus.getConn(q.conn));
          // A conn is resumed only by its own user on the same Space generation.
          if (prev && prev.u === viewer.userId && prev.s === space.name && prev.g === space.createdAt) {
            rec = prev;
            resumed = true;
          }
        }
        conn = resumed ? (q.conn as string) : newConnId();
        if (!rec) {
          rec = {
            u: viewer.userId,
            s: space.name,
            g: space.createdAt,
            peer: peerId(viewer.userId, space),
            owner: space.ownerId === viewer.userId,
            vis: false,
            bn: null,
            name: null,
            v: 0,
            seq: 0,
            sid,
            rooms: {},
            st: {},
            ac: now,
          };
        }
        rec.sid = sid;
        rec.ac = now;
        await new OpContext(hub, rec, conn, now).setVisibility(visible, base);
        await hub.bus.putConn(conn, JSON.stringify(rec), hub.t.connTtlMs);
        if (resumed) hub.replaced(conn, sid);
      } catch {
        return refuse(reply, unavailable());
      }

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        // no-transform keeps a compressing proxy from buffering the stream;
        // X-Accel-Buffering does the same for nginx.
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      const userId = viewer.userId;
      const spaceName = space.name;
      const createdAt = space.createdAt;
      const stream = hub.open({
        conn,
        sid,
        userId,
        spaceName,
        res,
        rooms: Object.values(rec.rooms),
        recheck: async () => {
          const a = await access(userId, spaceName, token);
          return a.ok && a.space.createdAt === createdAt;
        },
      });
      stream.write("ready", JSON.stringify({ conn, peer: rec.peer, resumed, name: rec.vis ? rec.name : null, visible: rec.vis }));
      // Shutdown ends the stream (the conn stays resumable for the grace
      // period) so the portal reconnects to a live process.
      trackLongLived(res, () => stream.close(undefined));
      request.raw.on("error", () => stream.close(undefined));
      return reply;
    }
  );

  scope.post<{ Params: { name: string }; Body: unknown }>(
    "/:name/room",
    {
      bodyLimit: MAX_BODY_BYTES,
      // The scope's auth checks only the session token's signature here, no
      // database: see the preHandler in spaces/api.ts.
      config: { roomRelay: true },
      errorHandler: (error, _request, reply) => {
        const status = typeof error.statusCode === "number" ? error.statusCode : 500;
        if (status === 413) return reply.code(413).send({ code: "TOO_LARGE", message: `A room request is at most ${MAX_BODY_BYTES} bytes.` });
        if (status >= 400 && status < 500) return reply.code(400).send({ code: "INVALID_DATA", message: "Send JSON: { conn, ops }." });
        console.error(`[rooms] POST failed: ${error.message}`);
        return reply.code(500).send({ code: "INTERNAL", message: "Something went wrong." });
      },
    },
    async (request, reply) => {
      const hub = hubOf();
      const userId = deps.viewerOf(request).userId;
      const usable = await roomsUsableNow(hub.bus);
      if (!usable.ok) return refuse(reply, unavailable(usable.reason));
      const body = request.body as { conn?: unknown; ops?: unknown } | null;
      if (!body || typeof body !== "object" || typeof body.conn !== "string" || !Array.isArray(body.ops)) {
        return reply.code(400).send({ code: "INVALID_DATA", message: "Send JSON: { conn, ops }." });
      }
      if (body.ops.length === 0 || body.ops.length > MAX_OPS) {
        return reply.code(400).send({ code: "INVALID_DATA", message: `Send 1 to ${MAX_OPS} ops.` });
      }
      const conn = body.conn;
      const name = request.params.name;
      let rec: ConnRecord | null;
      try {
        rec = conn.length <= 64 ? parseRecord(await hub.bus.getConn(conn)) : null;
      } catch {
        return refuse(reply, unavailable());
      }
      // A handle, not a credential: it works only for the user and Space it was minted for.
      if (!rec || rec.u !== userId || rec.s !== name) return refuse(reply, GONE);

      const now = Date.now();
      const local = hub.streams.get(conn);
      // The stream's own process rechecks it every 60 s and closes it (dropping
      // the conn) on failure, so a live local stream is proof enough. Away from
      // it, recheck here at most once per 60 s per conn.
      if (!(local && !local.closed && local.sid === rec.sid) && now - rec.ac >= hub.t.recheckMs) {
        const a = await access(userId, name, bearer(request));
        if (!a.ok) return refuse(reply, a);
        if (a.space.createdAt !== rec.g) return refuse(reply, GONE);
        rec.ac = now;
      }

      const results = await runOps(new OpContext(hub, rec, conn, now), body.ops);
      try {
        // The shell keeps one POST in flight per tab, so this read-modify-write
        // of the record does not race another POST of the same conn.
        await hub.bus.putConn(conn, JSON.stringify(rec), hub.t.connTtlMs);
      } catch {
        return refuse(reply, unavailable());
      }
      return { results };
    }
  );
}
