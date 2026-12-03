// Passkey (WebAuthn) suppression for the per-user headless chromium.
//
// A site that calls navigator.credentials.get/create (Google, Grafana.com
// "sign in with passkey") makes chromium open its native passkey dialog. That
// dialog is browser UI, not page content: the CDP screencast the person logs
// in through never shows it and nothing can dismiss it, so the login hangs
// until the request's own timeout (often minutes).
//
// Per page target: WebAuthn.enable with the native UI off, plus one empty
// virtual authenticator. It holds no credential, so get() has nothing to
// offer, and its user verification always fails, so create() cannot register
// one: chromium answers both with NotAllowedError within milliseconds and the
// site falls back to "Try another way" / password. Presence is simulated on
// purpose: without it chromium waits for a touch that never comes and the
// call hangs past its own timeout, exactly like the native dialog. Measured
// in docs/findings/2026-12-03-cookie-instance-multi-account.md.
//
// Best effort: a target where this fails (a frame type without the WebAuthn
// domain, a target that closed) is left as it is. It never breaks a session.

import type { CdpLike } from "./agent-net-guard";

/**
 * Presence is answered at once, user verification always fails: every
 * get()/create() is refused promptly and no credential is ever created
 * (create() with userVerification "discouraged" is refused too, measured).
 */
export const PASSKEY_AUTHENTICATOR_OPTIONS = {
  protocol: "ctap2",
  transport: "internal",
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: false,
  automaticPresenceSimulation: true,
} as const;

/** Target types that can call navigator.credentials. */
export const PASSKEY_TARGET_TYPES = new Set(["page", "iframe"]);

/**
 * The guard awaits this before it resumes a target paused at start, so the
 * WebAuthn calls are bounded: a target whose WebAuthn domain never answers
 * (a renderer stuck in startup, a target closing) is resumed without them
 * rather than left paused. Overall bound for both calls; a test seam.
 */
export const __passkey: {
  timeoutMs: number;
  /** Test hook: called with each authenticator added (real-chromium tests read its credentials). */
  observe?: (cdp: Pick<CdpLike, "send">, sessionId: string | undefined, authenticatorId: string) => void;
} = { timeoutMs: 2_000 };

function bounded<T>(p: Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("WebAuthn call timed out")), Math.max(remaining, 0));
  });
  p.catch(() => {}); // the loser may still settle later
  return Promise.race([p, expiry]).finally(() => clearTimeout(timer));
}

/**
 * Turn off chromium's native passkey UI on one attached target (`sessionId`,
 * a flatten session) and give it an empty virtual authenticator. Resolves
 * true on success, false when any step failed or the calls took longer than
 * __passkey.timeoutMs; never rejects.
 */
export async function suppressPasskeys(cdp: Pick<CdpLike, "send">, sessionId?: string): Promise<boolean> {
  const deadline = Date.now() + __passkey.timeoutMs;
  try {
    await bounded(cdp.send("WebAuthn.enable", { enableUI: false }, sessionId), deadline);
    const added = (await bounded(
      cdp.send("WebAuthn.addVirtualAuthenticator", { options: { ...PASSKEY_AUTHENTICATOR_OPTIONS } }, sessionId),
      deadline
    )) as { authenticatorId?: string } | undefined;
    if (__passkey.observe && added?.authenticatorId) __passkey.observe(cdp, sessionId, added.authenticatorId);
    return true;
  } catch (e) {
    console.debug(`[browser] passkey suppression skipped: ${(e as Error)?.message ?? e}`);
    return false;
  }
}
