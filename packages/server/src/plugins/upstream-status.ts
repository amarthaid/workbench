/** Thrown by a strict ctx.http (Space actions) when the upstream answered outside 2xx. */
export class UpstreamStatusError extends Error {
  constructor(public readonly status: number) {
    super(`Upstream answered ${status}.`);
    this.name = "UpstreamStatusError";
  }
}
