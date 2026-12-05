import { useState } from "react";

/**
 * Free-form tags in one input box. Enter, a comma or leaving the field turns
 * the typed text into a tag; Backspace on an empty field removes the last one.
 * `prefix` is shown before the box's text and is not part of any value.
 */
export function TagInput({
  label,
  value,
  onChange,
  prefix,
  placeholder,
  disabled,
}: {
  label: string;
  value: string[];
  onChange: (next: string[]) => void;
  prefix?: string;
  placeholder?: string;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState("");

  const commit = (text: string) => {
    const parts = text.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) return;
    onChange(Array.from(new Set([...value, ...parts])));
  };

  return (
    <div className="ui-input ui-taginput">
      {value.map((v) => (
        <span key={v} className="ui-tag">
          {prefix && <span className="ui-taginput-prefix">{prefix}</span>}
          {v}
          <button
            type="button"
            className="ui-tag-x"
            aria-label={`Remove ${v}`}
            disabled={disabled}
            onClick={() => onChange(value.filter((x) => x !== v))}
          >
            x
          </button>
        </span>
      ))}
      <input
        type="text"
        className="ui-taginput-input"
        aria-label={label}
        placeholder={value.length ? "" : placeholder}
        value={draft}
        disabled={disabled}
        onChange={(e) => {
          const v = e.target.value;
          if (v.includes(",")) {
            commit(v);
            setDraft("");
          } else {
            setDraft(v);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit(draft);
            setDraft("");
          } else if (e.key === "Backspace" && draft === "" && value.length > 0) {
            onChange(value.slice(0, -1));
          }
        }}
        onBlur={() => {
          commit(draft);
          setDraft("");
        }}
      />
    </div>
  );
}
