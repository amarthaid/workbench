import { config } from "../config";

// Channel-neutral message bodies. Every renderer takes only the values it
// shows (an email, a Space name): there is no parameter through which the
// requester's message or a decision note could reach a channel. Dynamic values
// are kept apart from the fixed copy (`kind: "value"`) so each channel escapes
// them for its own markup.

export type MessagePart = { kind: "text"; value: string } | { kind: "value"; value: string };

export interface Message {
  /** Plain fallback text (notifications, screen readers). No markup. */
  text: string;
  /** One line of body. Dynamic parts are already given as separate values so a channel escapes them. */
  parts: MessagePart[];
  link?: { label: string; url: string };
}

// C0 and C1 controls; the bidi marks, embeddings, overrides and isolates that
// can make a value read differently from what it is; zero-width characters
// (U+200B-200D, U+2060 word joiner, U+FEFF) that hide inside a value; and the
// line and paragraph separators U+2028/U+2029. Written as escapes on purpose:
// literal invisible characters in source are unreviewable.
const STRIP = /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028-\u202E\u2060\u2066-\u2069\uFEFF]/g;

/** Remove control and bidi characters. */
export function stripUnsafe(s: string): string {
  return s.replace(STRIP, "");
}

/**
 * Escape for Slack mrkdwn: `&`, `<` and `>` (Slack's own escaping rules), so
 * a value cannot open a link, a mention or `<!channel>`. Control and bidi
 * characters are stripped first.
 */
export function escapeSlack(s: string): string {
  return stripUnsafe(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A portal URL. The origin always comes from PORTAL_URL, never from event data. */
export function portalLink(path: string): string {
  return `${config.PORTAL_URL.replace(/\/+$/, "")}${path}`;
}

const text = (value: string): MessagePart => ({ kind: "text", value });
const val = (value: string): MessagePart => ({ kind: "value", value: stripUnsafe(value) });

function build(parts: MessagePart[], link?: Message["link"]): Message {
  return { text: parts.map((p) => p.value).join(""), parts, ...(link ? { link } : {}) };
}

/** To admins: someone signed up and waits for approval. */
export function accountRequestedMessage(requesterEmail: string): Message {
  return build([text("New sign-up waiting for approval: "), val(requesterEmail)], {
    label: "Open approvals",
    url: portalLink("/admin/approvals"),
  });
}

/** To a Space owner: someone asks for access. */
export function spaceRequestedMessage(requesterEmail: string, spaceName: string): Message {
  return build([val(requesterEmail), text(" asks for access to Space "), val(spaceName)], {
    label: "Open Spaces",
    url: portalLink("/spaces"),
  });
}

/** To the new user: their account was approved. */
export function accountApprovedMessage(): Message {
  return build([text("Your Workbench account is active. You can sign in now.")], {
    label: "Sign in",
    url: portalLink("/"),
  });
}

/** To the requester: their Space access request was decided. */
export function spaceDecidedMessage(spaceName: string, outcome: "approved" | "rejected"): Message {
  if (outcome === "approved") {
    return build([text("Access to Space "), val(spaceName), text(" was granted.")], {
      label: "Open Space",
      url: portalLink(`/s/${encodeURIComponent(spaceName)}`),
    });
  }
  return build([text("Access to Space "), val(spaceName), text(" was declined.")], {
    label: "Open Spaces",
    url: portalLink("/spaces"),
  });
}
