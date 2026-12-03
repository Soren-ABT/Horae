import { useLayoutEffect, useRef } from 'react';

export function visibleElement(element: Element | null): element is HTMLElement {
  return (
    element instanceof HTMLElement &&
    element.getClientRects().length > 0 &&
    !element.closest('[inert], [hidden]') &&
    getComputedStyle(element).visibility !== 'hidden'
  );
}

export function visibleSurface(selector: string) {
  return Array.from(document.querySelectorAll(selector)).find(visibleElement);
}

/** Keep keyboard focus in the front dialog, then return to its original control. */
export function useDialogFocus(open: boolean, onClose: () => void) {
  const panel = useRef<HTMLDivElement>(null);
  const dismiss = useRef(onClose);
  useLayoutEffect(() => {
    dismiss.current = onClose;
  }, [onClose]);
  useLayoutEffect(() => {
    const root = panel.current;
    if (!open || !root) return;
    const origin = document.activeElement;
    (root.querySelector<HTMLElement>('[data-initial-focus]') ?? root).focus({
      preventScroll: true,
    });
    const handle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !['Escape', 'Tab'].includes(event.key))
        return;
      const dialogs = Array.from(document.querySelectorAll('[aria-modal="true"]')).filter(
        visibleElement,
      );
      if (dialogs.at(-1) !== root) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismiss.current();
        return;
      }
      const controls = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:enabled, input:enabled, textarea:enabled, select:enabled, a[href], [tabindex="0"]',
        ),
      ).filter(visibleElement);
      const first = controls[0] ?? root;
      const last = controls.at(-1) ?? root;
      const focused = document.activeElement;
      if (
        !root.contains(focused) ||
        focused === root ||
        focused === (event.shiftKey ? first : last)
      ) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener('keydown', handle);
    return () => {
      document.removeEventListener('keydown', handle);
      if (
        visibleElement(origin) &&
        (root.contains(document.activeElement) || document.activeElement === document.body)
      )
        origin.focus({ preventScroll: true });
    };
  }, [open]);
  return panel;
}
