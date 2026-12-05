import { describe, it, expect } from "vitest";
import { filterTools } from "../../src/plugins/loader";

// The loader hands tool objects to the registry unchanged, so a hint set on a
// built-in tool reaches the registry and the action validator.
describe("built-in text sink hints", () => {
  it("Sheets writes use formula, Slack message writes use slack, reads have none", async () => {
    const sheets = filterTools(await import("../../../plugins/google-sheets/tools/index"));
    const slack = filterTools(await import("../../../plugins/slack/tools/index"));
    const sink = (tools: ReturnType<typeof filterTools>) => Object.fromEntries(tools.map((t) => [t.name, t.textSink]));
    const s = sink(sheets);
    expect(s.google_sheets_append).toBe("formula");
    expect(s.google_sheets_write).toBe("formula");
    expect(s.google_sheets_read).toBeUndefined();
    const k = sink(slack);
    expect(k.slack_send_message).toBe("slack");
    expect(k.slack_send_dm).toBe("slack");
    expect(k.slack_update_message).toBe("slack");
    expect(Object.entries(k).filter(([, v]) => v !== undefined).map(([n]) => n).sort()).toEqual([
      "slack_send_dm",
      "slack_send_message",
      "slack_update_message",
    ]);
  });
});
