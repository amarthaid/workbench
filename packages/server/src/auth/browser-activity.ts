// browser_* tool calls in flight, by user. A leaf module (no imports) so the
// browser plugin can count calls without pulling in browser-session, and so
// tests that mock browser-session keep the real counter. Read by
// browser-session's isBrowserInUseHere for release requests: a browser with a
// tool call in flight is not closed when another server asks for it.
const inFlight = new Map<string, number>();

/** Run one browser_* tool call for userId, counted as in flight while it runs. */
export async function trackBrowserToolCall<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  inFlight.set(userId, (inFlight.get(userId) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const n = (inFlight.get(userId) ?? 1) - 1;
    if (n > 0) inFlight.set(userId, n);
    else inFlight.delete(userId);
  }
}

export function browserToolCallsInFlight(userId: string): number {
  return inFlight.get(userId) ?? 0;
}
