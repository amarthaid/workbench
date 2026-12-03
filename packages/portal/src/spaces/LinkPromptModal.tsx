import { Modal } from "../components/ui/Modal";
import { Button } from "../components/ui/Button";
import { truncateMiddle } from "./links";

/** A link that is allowed but could not open on its own: the browser needs a click in the portal. */
export interface LinkPrompt {
  url: string;
  host: string;
}

const SHOWN_URL = 72;

// Drawn by the shell, outside the Space's frame, so the Space can neither paint
// over it nor click it. Shown only when a tab could not open without a click
// (no recent click in the Space). Closing it any way but Open link is a Cancel.
export function LinkPromptModal({
  prompt,
  onOpen,
  onCancel,
}: {
  prompt: LinkPrompt | null;
  onOpen: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      open={prompt !== null}
      onClose={onCancel}
      title="Open link"
      size="sm"
      footer={
        <>
          <Button variant="outline" onClick={onCancel}>Cancel</Button>
          <Button onClick={onOpen}>Open link</Button>
        </>
      }
    >
      {prompt && (
        <div className="space-link">
          <p className="space-link-host">{prompt.host}</p>
          <p className="space-link-url" title={prompt.url}>
            {truncateMiddle(prompt.url, SHOWN_URL)}
          </p>
        </div>
      )}
    </Modal>
  );
}
