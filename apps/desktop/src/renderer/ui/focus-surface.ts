import { useLayoutEffect, useRef } from 'react';

/** Native modal dialogs also block app shortcuts when they lack an explicit aria-modal. */
export const modalSelector = '[aria-modal="true"], dialog:modal';

export function visibleElement(element: Element | null): element is HTMLElement {
  return (
    element instanceof HTMLElement &&
    !element.closest('[inert], [hidden]') &&
    element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility !== 'hidden'
  );
}

export function visibleSurface(selector: string) {
  for (const element of document.querySelectorAll(selector)) {
    if (visibleElement(element)) return element;
  }
}

const tabStops =
  'button, input, textarea, select, a[href], summary, [contenteditable="true"], [tabindex]';

function available(element: Element | null): element is HTMLElement {
  return visibleElement(element) && !element.matches(':disabled');
}

function wrapTab(event: KeyboardEvent, panel: HTMLElement) {
  const controls = Array.from(panel.querySelectorAll<HTMLElement>(tabStops)).filter(
    (item) => item.tabIndex >= 0 && available(item),
  );
  const focused = panel.ownerDocument.activeElement;
  const first = controls[0] ?? panel;
  const last = controls.at(-1) ?? panel;
  if (
    !panel.contains(focused) ||
    focused === panel ||
    focused === (event.shiftKey ? first : last)
  ) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

// A retained surface can precede its parent in document order. Track actual opening
// order and yield to a native modal or a separate, self-managed search dialog.
const dialogs = new WeakMap<Document, HTMLElement[]>();

function isFront(panel: HTMLElement, stack: HTMLElement[]) {
  const doc = panel.ownerDocument;
  if (stack.findLast(visibleElement) !== panel) return false;
  for (const other of doc.querySelectorAll<HTMLElement>(modalSelector)) {
    if (
      other !== panel &&
      !stack.includes(other) &&
      !other.contains(panel) &&
      visibleElement(other)
    )
      return false;
  }
  return true;
}

/** Mark initial input with data-initial-focus. React autoFocus would replace the invoker
 * before the layout effect can remember it. Descendants get the first chance at Escape. */
export function useDialogFocus<T extends HTMLElement = HTMLDivElement>(
  open: boolean,
  onClose: () => void,
) {
  const panel = useRef<T>(null);
  const dismiss = useRef(onClose);
  useLayoutEffect(() => {
    dismiss.current = onClose;
  }, [onClose]);
  useLayoutEffect(() => {
    const root = panel.current;
    if (!open || !root) return;
    const doc = root.ownerDocument;
    const origin = doc.activeElement;
    const stack = dialogs.get(doc) ?? [];
    dialogs.set(doc, stack);
    stack.push(root);
    const initial = root.querySelector<HTMLElement>('[data-initial-focus]');
    if (!root.contains(origin)) {
      (available(initial) ? initial : root).focus({ preventScroll: true });
    }
    let last = doc.activeElement;
    const containFocus = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (root.contains(target)) {
        last = target;
        return;
      }
      // A background pane can finish loading and try to restore focus after
      // this dialog opened. An inner modal or a top-layer menu still owns it.
      if (target.closest('[role="menu"]:popover-open') || !isFront(root, stack)) return;
      (available(last) && root.contains(last) ? last : root).focus({ preventScroll: true });
    };
    const handle = (event: KeyboardEvent) => {
      if (
        (event.key !== 'Escape' && event.key !== 'Tab') ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        !isFront(root, stack) ||
        root.querySelector('select:open, [popover]:popover-open[role="menu"]')
      )
        return;
      if (event.key === 'Escape') {
        if (event.shiftKey) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) dismiss.current();
        return;
      }
      wrapTab(event, root);
    };
    doc.addEventListener('keydown', handle);
    doc.addEventListener('focusin', containFocus);
    return () => {
      doc.removeEventListener('keydown', handle);
      doc.removeEventListener('focusin', containFocus);
      const wasFront = stack.at(-1) === root;
      stack.splice(stack.indexOf(root), 1);
      if (!stack.length) dialogs.delete(doc);
      if (!wasFront || (!root.contains(doc.activeElement) && doc.activeElement !== doc.body))
        return;
      const parent = stack.findLast(visibleElement);
      const target =
        available(origin) && origin !== doc.body && (!parent || parent.contains(origin))
          ? origin
          : parent;
      target?.focus({ preventScroll: true });
    };
  }, [open]);
  return panel;
}
