import { useEffect, useId, useRef, type ReactNode } from "react";

// What Tab can land on inside the panel. Disabled controls and anything
// hidden from layout are skipped by the browser, so they are skipped here too.
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

// Open panels, newest last. Only the top one traps Tab, so a dialog opened
// over another (a connect flow over the quick view) keeps its own focus.
const openPanels: HTMLElement[] = [];

function focusables(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.closest("[inert]") && el.getAttribute("aria-hidden") !== "true"
  );
}

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  /** Replaces the title row: full-bleed content at the top of the panel, with Close laid over it. The caller puts the title (an h2) inside. */
  hero?: ReactNode;
  size?: "sm" | "md" | "lg" | "xl";
  dismissible?: boolean;
  children: ReactNode;
  footer?: ReactNode;
  /** Extra class on the dialog panel, for a call site that needs its own layout. */
  className?: string;
  /** The dialog's accessible name, for a modal whose title lives in the hero. A titled modal is named by its title unless this is given. */
  ariaLabel?: string;
}

export function Modal({ open, onClose, title, hero, size = "md", dismissible = true, children, footer, className, ariaLabel }: ModalProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);

  const triggerRef = useRef<Element | null>(null);

  // The open effect must run on open and only on open. Call sites pass a fresh
  // onClose on every render (an inline closure over their own state), and a
  // dependency on it made each parent re-render — every keystroke in a form
  // inside the modal — re-run the effect and pull focus back to the panel.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    // Remember what had focus so it can be restored on close. Captured here
    // rather than in a handler because by close time the trigger may already
    // have re-rendered.
    triggerRef.current = document.activeElement;
    panelRef.current?.focus();
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        onCloseRef.current();
        return;
      }
      // A minimal focus trap: Tab and Shift+Tab cycle inside the panel, so a
      // keyboard user cannot walk out into the page behind the backdrop.
      if (e.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel || openPanels[openPanels.length - 1] !== panel) return;
      const items = focusables(panel);
      if (items.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      const inside = active instanceof Node && panel.contains(active);
      if (e.shiftKey && (!inside || active === first || active === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!inside || active === last)) {
        e.preventDefault();
        first.focus();
      }
    }
    const self = panelRef.current;
    if (self) openPanels.push(self);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      const at = self ? openPanels.lastIndexOf(self) : -1;
      if (at >= 0) openPanels.splice(at, 1);
      // Return focus to the trigger. A call site that navigates or replaces the
      // page on close has no live trigger left, and focus() on a detached node
      // is a no-op — so this is safe there and load-bearing for a dialog the
      // page outlives, e.g. cancelling a delete confirmation.
      const trigger = triggerRef.current;
      triggerRef.current = null;
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div className="ui-modal-backdrop" role="presentation" onClick={onClose}>
      <div
        ref={panelRef}
        className={`ui-modal ui-modal-${size}${className ? ` ${className}` : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={!ariaLabel && !hero && title ? titleId : undefined}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        {hero && (
          <div className="ui-modal-hero">
            {hero}
            {dismissible && (
              <button type="button" className="ui-modal-hero-close" onClick={onClose} aria-label="Close">
                Close
              </button>
            )}
          </div>
        )}
        {!hero && title && (
          <div className="ui-modal-head">
            <h2 id={titleId} className="ui-modal-title">{title}</h2>
            {dismissible && (
              <button type="button" className="ui-button ui-button-ghost ui-button-sm" onClick={onClose} aria-label="Close">
                Close
              </button>
            )}
          </div>
        )}
        <div className="ui-modal-body">{children}</div>
        {footer && <div className="ui-modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

// Focus returns to the trigger on close. This was originally deferred, because every call
// site at the time replaced or navigated away from the page on close and so had no live
// trigger to return to. The delete confirmation on the Files page is the call site that
// needed it: the page outlives the dialog, so cancelling used to drop focus to the document
// body and leave a keyboard user stranded at the top of the page.
