import { useEffect, useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { setAdminSpaceOrigins, type SpaceOrigin, type SpaceOriginUse } from "../../api";
import { relativeTime } from "../../format";
import { Badge } from "../ui/Badge";
import { Box, BoxRow } from "../ui/Box";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { RowAction } from "../ui/RowActions";
import { ConfirmDialog } from "../dialogs/ConfirmDialog";
import "./space-origins.css";

const USES: SpaceOriginUse[] = ["embed", "media", "code", "link"];
const USE_LABEL: Record<SpaceOriginUse, string> = {
  embed: "Video and embeds",
  media: "Images, media, fonts",
  code: "Styles and scripts",
  link: "Links",
};

type Entry = { origin: string; uses: SpaceOriginUse[] };

interface Pending {
  title: string;
  body: string;
  confirmLabel: string;
  destructive?: boolean;
  next: Entry[];
  /** Cleared after a successful save (the add form). */
  clearDraft?: boolean;
}

/** Mirrors the server's rules so a typo is caught before a round trip. The server stays the authority. */
function checkHost(raw: string, existing: string[]): string | null {
  if (raw.includes("*")) return "Wildcards are not allowed. List each host.";
  if (!/^https:\/\//i.test(raw)) return "Use an https address, for example https://cdn.example.com.";
  if (/[?#]/.test(raw)) return "Remove the query or fragment: use only the host and an optional path prefix.";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "That is not a valid address.";
  }
  if (url.username || url.password) return "Remove the credentials from the address.";
  if (!url.hostname) return "That is not a valid address.";
  if (existing.some((o) => o.toLowerCase() === raw.toLowerCase())) return "That host is already in the list.";
  return null;
}

const strip = (list: SpaceOrigin[]): Entry[] => list.map(({ origin, uses }) => ({ origin, uses: [...uses] }));

function UseChips({
  label,
  uses,
  disabled,
  onToggle,
}: {
  label: string;
  uses: SpaceOriginUse[];
  disabled: boolean;
  onToggle: (u: SpaceOriginUse) => void;
}) {
  return (
    <span className="origins-uses" role="group" aria-label={label}>
      {USES.map((u) => {
        const on = uses.includes(u);
        return (
          <button
            key={u}
            type="button"
            className={`origins-chip${on ? " is-on" : ""}${u === "code" ? " is-risk" : ""}`}
            aria-pressed={on}
            disabled={disabled}
            onClick={() => onToggle(u)}
          >
            {USE_LABEL[u]}
          </button>
        );
      })}
    </span>
  );
}

export function SpaceOriginsCard({ origins, onSaved }: { origins: SpaceOrigin[]; onSaved: () => void }) {
  const [shown, setShown] = useState(origins);
  const [draft, setDraft] = useState("");
  const [picked, setPicked] = useState<SpaceOriginUse[]>(["embed"]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);

  // Follow the server's copy after a refetch.
  useEffect(() => setShown(origins), [origins]);

  const save = useMutation({
    mutationFn: ({ next }: { next: Entry[]; clearDraft?: boolean }) => setAdminSpaceOrigins(next),
    onSuccess: (saved, vars) => {
      setError(null);
      setStatus("Saved.");
      setShown(saved);
      if (vars.clearDraft) {
        setDraft("");
        setPicked(["embed"]);
      }
      onSaved();
    },
    onError: (e) => {
      setStatus(null);
      setError(e instanceof Error ? e.message : "Action failed");
    },
  });
  const busy = save.isPending;

  const commit = (next: Entry[], clearDraft?: boolean) => {
    setError(null);
    setStatus(null);
    setPending(null);
    save.mutate({ next, clearDraft });
  };

  const current = strip(shown);

  const toggleUse = (origin: string, use: SpaceOriginUse) => {
    const entry = current.find((e) => e.origin === origin);
    if (!entry) return;
    const turningOn = !entry.uses.includes(use);
    const uses = turningOn ? USES.filter((u) => entry.uses.includes(u) || u === use) : entry.uses.filter((u) => u !== use);
    const next = current.map((e) => (e.origin === origin ? { ...e, uses } : e));
    if (turningOn && use === "code") {
      setPending({
        title: "Allow styles and scripts",
        body: `Allow ${origin} to run code and apply styles inside every Space? Add only a vetted CDN, pinned to a versioned path.`,
        confirmLabel: "Allow styles and scripts",
        next,
      });
    } else {
      commit(next);
    }
  };

  const remove = (origin: string) =>
    setPending({
      title: "Remove host",
      body: `Remove ${origin}? Every Space loses it on its next load. Spaces that are already open keep what they loaded until they are reopened.`,
      confirmLabel: "Remove host",
      destructive: true,
      next: current.filter((e) => e.origin !== origin),
    });

  const onAdd = (e: FormEvent) => {
    e.preventDefault();
    const host = draft.trim();
    if (!host || picked.length === 0 || busy) return;
    const problem = checkHost(host, current.map((c) => c.origin));
    if (problem) {
      setStatus(null);
      setError(problem);
      return;
    }
    const uses = USES.filter((u) => picked.includes(u));
    const next = [...current, { origin: host, uses }];
    if (uses.includes("code")) {
      setError(null);
      setPending({
        title: "Add host",
        body: `Add ${host} with styles and scripts? It can run code and apply styles inside every Space.`,
        confirmLabel: "Add host",
        next,
        clearDraft: true,
      });
    } else {
      commit(next, true);
    }
  };

  return (
    <Box title="Space trusted origins">
      <BoxRow>
        <div className="origins-stack">
          <p className="origins-intro">
            Hosts listed here are available to every Space, and each can see the IP address of anyone who opens a Space that
            loads from it. Remove a host and every Space loses it on its next load. Other workers pick the change up within a
            few seconds.
          </p>

          {shown.length === 0 ? (
            <p className="origins-empty">Nothing allowed. Spaces cannot load from outside this workbench.</p>
          ) : (
            <ul className="origins-list">
              {shown.map((h) => (
                <li key={h.origin} className="origins-entry">
                  <span className="origins-entry-main">
                    <span className="origins-entry-origin">{h.origin}</span>
                    <span className="origins-entry-meta">
                      {h.added_by ? `Added by ${h.added_by}` : "Added by unknown"}
                      {h.added_at ? `, ${relativeTime(h.added_at)}` : ""}
                    </span>
                  </span>
                  <UseChips
                    label={`Allowed for ${h.origin}`}
                    uses={h.uses}
                    disabled={busy}
                    onToggle={(u) => toggleUse(h.origin, u)}
                  />
                  <RowAction danger aria-label={`Remove ${h.origin}`} disabled={busy} onClick={() => remove(h.origin)}>
                    Remove
                  </RowAction>
                </li>
              ))}
            </ul>
          )}

          <form className="origins-add" onSubmit={onAdd} noValidate>
            <div className="origins-add-row">
              <label className="ui-sr-only" htmlFor="space-origin-host">Host to add</label>
              <Input
                id="space-origin-host"
                value={draft}
                placeholder="https://cdn.example.com"
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setError(null);
                }}
              />
              <Button type="submit" variant="outline" disabled={busy || !draft.trim() || picked.length === 0}>
                Add host
              </Button>
            </div>
            <UseChips
              label="Allowed for the new host"
              uses={picked}
              disabled={busy}
              onToggle={(u) => setPicked((p) => (p.includes(u) ? p.filter((x) => x !== u) : [...p, u]))}
            />
            <p className="origins-help">
              Video and embeds are played in the portal's own player when a Space asks for one. They never load inside the Space.
            </p>
            <p className="origins-help">Links: sites a Space may open for viewers. A Space cannot open any other outside site.</p>
            {picked.includes("code") && (
              <p className="origins-warn">
                <Badge variant="orange">Higher risk</Badge> A host allowed for styles and scripts can run code inside every
                Space. Add only a vetted CDN, pinned to a versioned path.
              </p>
            )}
            {error && <p className="origins-error" role="alert">{error}</p>}
            <span className="ui-sr-only" role="status">{status}</span>
          </form>

          <p className="origins-intro">
            <Badge variant="neutral">Always blocked</Badge> Network requests (fetch, XHR, WebSocket) are never allowed.
          </p>
        </div>
      </BoxRow>

      <ConfirmDialog
        open={pending !== null}
        title={pending?.title ?? ""}
        body={pending?.body ?? ""}
        confirmLabel={pending?.confirmLabel ?? "Confirm"}
        destructive={pending?.destructive}
        onCancel={() => setPending(null)}
        onConfirm={() => pending && commit(pending.next, pending.clearDraft)}
      />
    </Box>
  );
}
