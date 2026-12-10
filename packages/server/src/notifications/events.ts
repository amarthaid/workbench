// What callers tell the notifications module. Ids and fixed vocabulary only:
// an event never carries the requester's free-text message or a decision note,
// so no channel can be handed them by mistake.

export type NotificationEvent =
  | { type: "approval.requested"; requestId: string; kind: string; subject: string; requesterId: string }
  | {
      type: "approval.decided";
      requestId: string;
      kind: string;
      subject: string;
      requesterId: string;
      actorId: string;
      outcome: "approved" | "rejected";
    };
