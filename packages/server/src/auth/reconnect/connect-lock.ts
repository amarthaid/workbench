// A human is mid-way through a manual cookie connect (portal live view or a
// connect link). Auto-reconnect must not drive the same chromium underneath
// them. `activeProfiles` cannot answer this: a warm browser holds it for its
// whole life, so gating on it made every reconnect BUSY.
//
// Process-local like the browser it guards (the connect routes and the runner
// both run on the process that owns the user's chromium). The TTL bounds a
// connect that was abandoned without capture or cancel.

export const CONNECT_LOCK_TTL_MS = 600_000;

const inProgress = new Map<string, number>(); // userId -> expiresAt (epoch ms)

export function markConnectStarted(userId: string, now = Date.now()): void {
  inProgress.set(userId, now + CONNECT_LOCK_TTL_MS);
}

export function markConnectEnded(userId: string): void {
  inProgress.delete(userId);
  for (const k of pending.keys()) if (k.startsWith(`${userId}\u0000`)) pending.delete(k);
}

/**
 * What a manual cookie connect is for, decided when it starts and read back
 * at capture: which instance the login page was opened on, and which row the
 * captured cookies go to. Server-side, so capture cannot be pointed at a
 * different instance or account than the one the person logged in to.
 * Same process and TTL as the lock above (capture runs where the browser is).
 */
export type CookieConnectPlan =
  | { kind: "legacy"; instanceUrl?: string }
  | { kind: "add"; instanceUrl?: string }
  | { kind: "reconnect"; connectionId: number; instanceUrl?: string };

const pending = new Map<string, { plan: CookieConnectPlan; expiresAt: number }>();
const pendingKey = (userId: string, integration: string) => `${userId}\u0000${integration}`;

export function setCookieConnectPlan(userId: string, integration: string, plan: CookieConnectPlan, now = Date.now()): void {
  pending.set(pendingKey(userId, integration), { plan, expiresAt: now + CONNECT_LOCK_TTL_MS });
}

export function getCookieConnectPlan(userId: string, integration: string, now = Date.now()): CookieConnectPlan | null {
  const k = pendingKey(userId, integration);
  const hit = pending.get(k);
  if (!hit) return null;
  if (now >= hit.expiresAt) {
    pending.delete(k);
    return null;
  }
  return hit.plan;
}

export function isConnectInProgress(userId: string, now = Date.now()): boolean {
  const expiresAt = inProgress.get(userId);
  if (expiresAt === undefined) return false;
  if (now >= expiresAt) {
    inProgress.delete(userId);
    return false;
  }
  return true;
}
