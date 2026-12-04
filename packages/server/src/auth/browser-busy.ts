// Whether a user's browser is in use on this process, for the release
// watcher (auth/browser-session.ts handleReleaseRequests): a browser in use
// is not closed when another server asks for its profile; the requester gets
// the retryable BROWSER_BUSY_ELSEWHERE instead. Lives apart from
// browser-session because the live view and audio modules import it.
// See docs/findings/2026-12-04-graceful-shutdown-rolling-deploy.md.
import { isBrowserInUseHere } from "./browser-session";
import { isLiveViewAttached } from "./cdp-bridge";
import { isAudioActive } from "../audio/manager";
import { isReconnectRunning } from "./reconnect/runner";

/**
 * Busy means any of: a live view attached (frames moving or not), a
 * browser_* tool call in flight, a download in progress, a browser audio
 * session, or a reconnect recipe / private tab running.
 */
export function isBrowserBusy(userId: string): boolean {
  return (
    isLiveViewAttached(userId) ||
    isBrowserInUseHere(userId) ||
    isAudioActive(userId) ||
    isReconnectRunning(userId)
  );
}
