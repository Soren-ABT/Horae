import type { KeyboardEvent, RefObject } from 'react';
import type { ResultRow } from './search-palette-types.js';
export interface PaletteKeyboardPorts {
  panel: RefObject<HTMLDivElement | null>;
  input: RefObject<HTMLInputElement | null>;
  dismiss: (invoke?: () => void) => void;
  enabledRows: ResultRow[];
  selectedKey: string | null;
  focusRow: (key: string) => void;
}
export function enterTarget(enabledRows: readonly ResultRow[], selectedKey: string | null) {
  return enabledRows.find((item) => item.key === selectedKey) ?? enabledRows[0];
}
export function searchPaletteKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  { panel, input, dismiss, enabledRows, selectedKey, focusRow }: PaletteKeyboardPorts,
): void {
  if (event.nativeEvent.isComposing || event.keyCode === 229) {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
    }
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    dismiss();
    return;
  }
  if (event.key === 'Tab') {
    const elements = Array.from(
      panel.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled),input:not(:disabled),select:not(:disabled),summary,[tabindex="0"]',
      ) ?? [],
    ).filter((element) => element.getClientRects().length > 0);
    const first = elements[0],
      last = elements.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
    return;
  }
  const isInput = event.target === input.current;
  const isRow =
    event.target instanceof HTMLElement && !!event.target.closest('[data-search-result]');
  if (!isInput && !isRow) return;
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (event.key === 'Enter' && !event.repeat) {
    event.preventDefault();
    event.stopPropagation();
    const row = enterTarget(enabledRows, selectedKey);
    if (row) dismiss(row.invoke);
  } else if (event.key === 'Enter') {
    event.preventDefault();
    event.stopPropagation();
  } else if (event.ctrlKey || event.metaKey || event.altKey) {
    return;
  } else if (
    isRow &&
    ((event.key.length === 1 && event.key !== ' ') || event.key === 'Backspace')
  ) {
    // Chromium dispatches the text edit to the focused control after keydown.
    // Preserve native selection, keyboard layouts and undo history.
    input.current?.focus({ preventScroll: true });
  } else if (
    ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) &&
    !(isInput && ['Home', 'End'].includes(event.key))
  ) {
    event.preventDefault();
    event.stopPropagation();
    const current = enabledRows.findIndex((item) => item.key === selectedKey);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? enabledRows.length - 1
          : current < 0
            ? event.key === 'ArrowDown'
              ? 0
              : enabledRows.length - 1
            : (current + (event.key === 'ArrowDown' ? 1 : -1) + enabledRows.length) %
              enabledRows.length;
    const row = enabledRows[next];
    if (row) focusRow(row.key);
  }
}
