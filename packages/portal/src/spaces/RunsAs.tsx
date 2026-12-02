import type { RunsAsEntry } from "../spaces-api";

/** The text for one entry: the account's label, or for a delegated Space whose owner never named it, a plain description. */
export function runsAsText(e: RunsAsEntry): string {
  return e.label ?? `the owner's ${e.integrationName} account`;
}

/**
 * Muted "Runs as <label>" lines, one per integration, shown only where there
 * is a choice of account (the server sends no entries to a one-account person).
 */
export function RunsAsLines({ entries }: { entries?: RunsAsEntry[] }) {
  if (!entries || entries.length === 0) return null;
  return (
    <div className="space-runs-as-list">
      {entries.map((e) => (
        <p key={e.integration} className="space-muted space-runs-as">
          {e.integrationName}: Runs as {runsAsText(e)}
        </p>
      ))}
    </div>
  );
}
