/**
 * Focus and keyboard handling shared by every modal surface.
 *
 * A modal that only sets role="dialog" still leaves the page behind it in the
 * tab order: focus walks out into content the user cannot see, and Escape does
 * nothing unless the dialog's own handler is written. Both dialogs in this app
 * had that gap. One hook, used by both, so the next dialog cannot reintroduce
 * it: Escape closes, Tab cycles inside, focus lands somewhere useful on open,
 * and returns to the control that opened it on close.
 */

import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

export function useModalFocus(
  open: boolean,
  onClose: () => void,
  panelRef: RefObject<HTMLElement | null>,
): void {
  // The trigger is read on open only, so a re-render mid-dialog does not move
  // the restore target out from under the dialog.
  const openerRef = useRef<Element | null>(null);

  useEffect(() => {
    if (!open) return;

    const panel = panelRef.current;
    if (!panel) return;
    openerRef.current = document.activeElement;

    const first = panel.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? panel).focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;

      const stops = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      );
      if (stops.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const firstStop = stops[0]!;
      const lastStop = stops[stops.length - 1]!;
      // Only wrap at the ends; in between, the browser moves focus as normal.
      if (!e.shiftKey && document.activeElement === lastStop) {
        e.preventDefault();
        firstStop.focus();
      } else if (e.shiftKey && document.activeElement === firstStop) {
        e.preventDefault();
        lastStop.focus();
      }
    };

    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [open, onClose, panelRef]);
}
