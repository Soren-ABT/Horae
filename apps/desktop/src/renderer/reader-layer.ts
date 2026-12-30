import { modalSelector, visibleElement, visibleSurface } from './ui/focus-surface.js';

const overlays = [
  modalSelector,
  // A collapsed <details> can retain geometry for its menu. Match actual
  // disclosure and top-layer state instead of every mounted role="menu".
  'details[open]:has(> [role="menu"])',
  '[popover]:popover-open[role="menu"]',
  '[data-window-menu-open]',
  '[data-task-overview-open]',
  '.profile-popover',
  'select:open',
  '.composer-popover',
  '.mode-menu-panel',
  '.dialog-backdrop',
  '.project-picker-panel',
  '.goal-controls-menu[open]',
].join(',');

/** A document reader precedes its dock. Menus and modal dialogs precede both. */
export function panelOwnsEscape(event: KeyboardEvent, reader?: HTMLElement | null): boolean {
  if (
    event.key !== 'Escape' ||
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.repeat ||
    event.altKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    (event.target instanceof Element && event.target.closest('[role="menu"]')) ||
    visibleSurface(overlays)
  )
    return false;
  const readers = Array.from(
    document.querySelectorAll<HTMLElement>('.reader-dock,.library-preview'),
  );
  return readers.findLast(visibleElement) === reader;
}
