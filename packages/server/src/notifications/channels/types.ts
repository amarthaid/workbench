import type { Message } from "../messages";
import type { Target } from "../recipients";

export type SendResult = "sent" | "skipped" | "failed";

export interface Channel {
  name: string;
  enabled(): boolean;
  /** Owns retries for transient errors. Never throws. */
  send(target: Target, message: Message): Promise<SendResult>;
}
