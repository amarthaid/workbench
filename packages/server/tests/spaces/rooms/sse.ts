// A small SSE reader for tests: collects frames from a real HTTP stream and
// waits for the next one matching a predicate.
export interface SseEvent {
  event: string;
  data: any;
}

export interface SseClient {
  status: number;
  events: SseEvent[];
  /** Resolves with the first event (from `from` on) that matches, waiting up to `ms`. */
  next(match: (e: SseEvent) => boolean, ms?: number): Promise<SseEvent>;
  /** Waits `ms` and returns the events that match, so a test can assert nothing arrived. */
  none(match: (e: SseEvent) => boolean, ms?: number): Promise<SseEvent[]>;
  ended: Promise<void>;
  close(): void;
}

export async function openSse(url: string, headers: Record<string, string>): Promise<SseClient> {
  const ctrl = new AbortController();
  const res = await fetch(url, { headers, signal: ctrl.signal });
  const events: SseEvent[] = [];
  const waiters = new Set<() => void>();
  let resolveEnded: () => void = () => {};
  const ended = new Promise<void>((r) => (resolveEnded = r));
  if (res.ok && res.body) {
    void (async () => {
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let cut;
          while ((cut = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, cut);
            buf = buf.slice(cut + 2);
            let event = "message";
            const data: string[] = [];
            for (const line of frame.split("\n")) {
              if (line.startsWith("event: ")) event = line.slice(7);
              else if (line.startsWith("data: ")) data.push(line.slice(6));
              else if (line.startsWith(":")) event = "comment";
            }
            let parsed: unknown = data.join("\n");
            try {
              parsed = JSON.parse(parsed as string);
            } catch {
              /* keep text */
            }
            events.push({ event, data: parsed });
            for (const w of [...waiters]) w();
          }
        }
      } catch {
        /* aborted */
      } finally {
        resolveEnded();
        for (const w of [...waiters]) w();
      }
    })();
  } else {
    resolveEnded();
  }
  let cursor = 0;
  return {
    status: res.status,
    events,
    ended,
    async next(match, ms = 2000) {
      const deadline = Date.now() + ms;
      for (;;) {
        for (; cursor < events.length; cursor++) {
          if (match(events[cursor])) return events[cursor++];
        }
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`no matching SSE event within ${ms} ms; got ${JSON.stringify(events.map((e) => e.event))}`);
        await new Promise<void>((resolve) => {
          const t = setTimeout(done, left);
          function done() {
            clearTimeout(t);
            waiters.delete(done);
            resolve();
          }
          waiters.add(done);
        });
      }
    },
    async none(match, ms = 150) {
      const start = events.length;
      await new Promise((r) => setTimeout(r, ms));
      return events.slice(start).filter(match);
    },
    close() {
      ctrl.abort();
    },
  };
}
