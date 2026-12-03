import { useState } from "react";
import { Modal } from "../ui/Modal";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import type { InstanceConfig } from "../../api";

// Self-hosted integrations declare an instance origin. Replaces window.prompt,
// which offered no label, no placeholder and no way to explain the field.
//
// `prefill` (default true) starts the field at the default instance. Adding a
// second account when the default instance already has one starts it empty
// (the default becomes the placeholder), and an empty field cannot be sent:
// Continue would otherwise go straight to "already connected".
export function InstanceUrlDialog({
  open,
  config,
  onSubmit,
  onCancel,
  prefill = true,
}: {
  open: boolean;
  config: InstanceConfig;
  onSubmit: (url: string) => void;
  onCancel: () => void;
  prefill?: boolean;
}) {
  const [value, setValue] = useState(prefill ? config.default : "");
  const empty = !prefill && !value.trim();

  function submit() {
    if (empty) return;
    onSubmit(value.trim() || config.default);
  }

  return (
    <Modal
      open={open}
      onClose={onCancel}
      title="Where does this run?"
      size="sm"
      footer={
        <>
          <Button variant="outline" onClick={onCancel}>Cancel</Button>
          <Button onClick={submit} disabled={empty}>Continue</Button>
        </>
      }
    >
      <label className="ui-field">
        <span className="ui-field-label">{config.label}</span>
        <Input
          value={value}
          placeholder={config.placeholder ?? (prefill ? undefined : config.default)}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
        />
      </label>
    </Modal>
  );
}
