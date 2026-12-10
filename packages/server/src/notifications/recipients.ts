import { config } from "../config";
import { db } from "../db";
import { effectiveStatus } from "../auth/user-status";
import { getRequest } from "../approvals/store";
import { ACCOUNT_ACTIVATE, SPACE_ACCESS, liveSpace } from "../approvals/kinds";
import type { NotificationEvent } from "./events";
import {
  accountApprovedMessage,
  accountRequestedMessage,
  spaceDecidedMessage,
  spaceRequestedMessage,
  type Message,
} from "./messages";

// Who hears about an event, and what they are told. Runs in the queue's
// background loop, never on the request path, so the DB reads here cost the
// caller nothing. Rules (see the design spec):
// - never a disabled or pending user as a DM recipient, except the requester
//   of an approved activation (active by then);
// - never the actor themselves;
// - a rejected account activation tells nobody.

export type Target = { type: "user"; userId: string | null; email: string } | { type: "admin_channel" };

export interface Delivery {
  target: Target;
  message: Message;
}

interface UserRow {
  id: string;
  email: string | null;
  status: string | null;
  disabled_at: number | string | null;
}

async function userById(id: string): Promise<UserRow | null> {
  return (await db.get<UserRow>("SELECT id, email, status, disabled_at FROM users WHERE id = ?", [id])) ?? null;
}

/**
 * The user row for an email, matched case-insensitively. Two rows can differ
 * only by case, so the choice is fixed: an exact-case match first, then an
 * active row, then the lowest id.
 */
async function userByEmail(email: string): Promise<UserRow | null> {
  return (
    (await db.get<UserRow>(
      `SELECT id, email, status, disabled_at FROM users WHERE LOWER(email) = ?
        ORDER BY CASE WHEN email = ? THEN 0 ELSE 1 END,
                 CASE WHEN COALESCE(status, 'active') = 'active' AND disabled_at IS NULL THEN 0 ELSE 1 END,
                 id
        LIMIT 1`,
      [email.toLowerCase(), email]
    )) ?? null
  );
}

/** The request behind an approval.requested event, only while it is still open. */
async function openRequest(event: NotificationEvent) {
  const request = await getRequest(event.requestId);
  if (!request || request.status !== "pending" || request.kind !== event.kind) return null;
  return request;
}

function isActive(row: UserRow): boolean {
  return effectiveStatus(row) === "active";
}

/** A DM target for an active user with an email, else null. */
function activeUserTarget(row: UserRow | null): Target | null {
  if (!row?.email || !isActive(row)) return null;
  return { type: "user", userId: row.id, email: row.email };
}

async function accountRequested(event: NotificationEvent): Promise<Delivery[]> {
  // Decided or cancelled while queued: nothing left to ask an admin.
  if (!(await openRequest(event))) return [];
  const requester = await userById(event.requesterId);
  if (!requester?.email) return [];
  const message = accountRequestedMessage(requester.email);
  const out: Delivery[] = [];
  for (const email of config.ADMIN_EMAILS ?? []) {
    if (email === requester.email.toLowerCase()) continue;
    // An admin who never signed in has no row: still told. So is one whose
    // row is pending (released at their next sign-in). A disabled one is not.
    const row = await userByEmail(email);
    if (row && (effectiveStatus(row) === "disabled" || row.id === event.requesterId)) continue;
    out.push({ target: { type: "user", userId: row?.id ?? null, email: row?.email ?? email }, message });
  }
  if (config.SLACK_NOTIFY_ADMIN_CHANNEL) out.push({ target: { type: "admin_channel" }, message });
  return out;
}

async function spaceRequested(event: NotificationEvent): Promise<Delivery[]> {
  const request = await openRequest(event);
  if (!request) return [];
  // The very Space the request was made for: gone, recreated under the same
  // name, or a request with no pin all mean nobody is told.
  const space = await liveSpace(request);
  if (!space) return [];
  if (space.ownerId === event.requesterId) return [];
  const [requester, owner] = await Promise.all([userById(event.requesterId), userById(space.ownerId)]);
  if (!requester?.email) return [];
  const target = activeUserTarget(owner);
  if (!target) return [];
  return [{ target, message: spaceRequestedMessage(requester.email, space.name) }];
}

async function decided(event: Extract<NotificationEvent, { type: "approval.decided" }>): Promise<Delivery[]> {
  if (event.requesterId === event.actorId) return [];
  if (event.kind === ACCOUNT_ACTIVATE) {
    // A rejection is silent: the bot never confirms to a stranger that they were reviewed.
    if (event.outcome !== "approved") return [];
    const target = activeUserTarget(await userById(event.requesterId));
    return target ? [{ target, message: accountApprovedMessage() }] : [];
  }
  if (event.kind === SPACE_ACCESS) {
    const target = activeUserTarget(await userById(event.requesterId));
    return target ? [{ target, message: spaceDecidedMessage(event.subject, event.outcome) }] : [];
  }
  return [];
}

export async function resolveDeliveries(event: NotificationEvent): Promise<Delivery[]> {
  if (event.type === "approval.requested") {
    if (event.kind === ACCOUNT_ACTIVATE) return accountRequested(event);
    if (event.kind === SPACE_ACCESS) return spaceRequested(event);
    return [];
  }
  return decided(event);
}
