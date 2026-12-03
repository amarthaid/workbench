import { Modal } from "../components/ui/Modal";
import { Button } from "../components/ui/Button";
import { truncateMiddle, type LinkTarget } from "./links";

export interface LinkPrompt {
  target: LinkTarget;
  newTab: boolean;
  /** For a workbench link to a Space the portal knows: its title, shown instead of the path. */
  label?: string;
}

const SHOWN_URL = 72;

// Drawn by the shell, outside the Space's frame, so the Space can neither paint
// over it nor click it. Opening a tab only works from this click, which is why
// the Space cannot open a link on its own. Closing it any way but Open is a Cancel.
export function LinkPromptModal({
  prompt,
  spaceTitle,
  onOpen,
  onCancel,
}: {
  prompt: LinkPrompt | null;
  spaceTitle: string;
  onOpen: () => void;
  onCancel: () => void;
}) {
  const target = prompt?.target;
  return (
    <Modal
      open={prompt !== null}
      onClose={onCancel}
      title="Open link"
      size="sm"
      footer={
        <>
          <Button variant="outline" onClick={onCancel}>Cancel</Button>
          <Button onClick={onOpen}>Open</Button>
        </>
      }
    >
      {target?.kind === "workbench" && (
        <p className="space-link-ask">
          Open <strong className="space-link-dest">{prompt?.label ?? target.path}</strong>{" "}
          {prompt?.newTab ? "in a new tab" : "in this tab"}?
        </p>
      )}
      {target?.kind === "outside" && (
        <div className="space-link">
          <p className="space-link-host">{target.host}</p>
          <p className="space-link-url" title={target.url}>
            {truncateMiddle(target.url, SHOWN_URL)}
          </p>
          <p className="space-link-note">You are leaving {spaceTitle}. Only continue if you trust this site.</p>
        </div>
      )}
    </Modal>
  );
}
