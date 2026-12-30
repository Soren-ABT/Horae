import type { FocusEvent, KeyboardEvent } from 'react';
import { visibleElement } from './focus-surface.js';

/** Allow native Tab travel while leaving editor/OS shortcuts and the IME alone. */
export function menuOwnsKey(event: KeyboardEvent<HTMLElement>) {
  return (
    !event.defaultPrevented &&
    !event.nativeEvent.isComposing &&
    event.nativeEvent.keyCode !== 229 &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    (!event.shiftKey || event.key === 'Tab')
  );
}

export function menuIndex(key: string, index: number, size: number) {
  if (!size) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return size - 1;
  if (key === 'ArrowDown') return index < 0 ? 0 : (index + 1) % size;
  if (key === 'ArrowUp') return index < 0 ? size - 1 : (index + size - 1) % size;
  return -1;
}

function menuItems(menu: Element) {
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('button:enabled')).filter(
    (item) =>
      item.getAttribute('aria-disabled') !== 'true' &&
      (!menu.matches('[role="menu"]') || item.closest('[role="menu"]') === menu) &&
      visibleElement(item),
  );
}

export type MenuStart = 'first' | 'last' | 'checked';

function focusItem(menu: Element, item: HTMLElement | undefined) {
  if (!item) return;
  item.focus({ preventScroll: true });
  for (let box = item.parentElement; box; box = box.parentElement) {
    if (
      box.scrollHeight > box.clientHeight &&
      /auto|scroll/.test(getComputedStyle(box).overflowY)
    ) {
      // The model picker scrolls an inner list. Never scroll the transcript behind it.
      const withinMenu = { block: 'nearest', inline: 'nearest', container: 'nearest' } as const;
      item.scrollIntoView(withinMenu);
      break;
    }
    if (box === menu) break;
  }
}

export function focusMenuItem(menu: Element, start: MenuStart = 'checked') {
  const items = menuItems(menu);
  const checked =
    start === 'checked' && items.find((item) => item.matches('[aria-checked="true"]'));
  focusItem(menu, checked || (start === 'last' ? items.at(-1) : items[0]));
}

export function navigateMenu(event: KeyboardEvent<HTMLElement>) {
  if (!menuOwnsKey(event) || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const nearest = event.target instanceof Element ? event.target.closest('[role="menu"]') : null;
  const menu = nearest && event.currentTarget.contains(nearest) ? nearest : event.currentTarget;
  const items = menuItems(menu);
  if (!items.length) return;
  event.preventDefault();
  event.stopPropagation();
  const index = items.indexOf(menu.ownerDocument.activeElement as HTMLButtonElement);
  focusItem(menu, items[menuIndex(event.key, index, items.length)]);
}

export function dismissDetailsMenu(details: HTMLDetailsElement) {
  details.open = false;
  details.querySelector('summary')?.focus({ preventScroll: true });
}

/** Keep the native disclosure, including its click and Enter/Space behavior. */
export const detailsMenuEvents = {
  onBlur(event: FocusEvent<HTMLDetailsElement>) {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
      event.currentTarget.open = false;
  },
  onToggle({ currentTarget }: { currentTarget: HTMLDetailsElement }) {
    if (currentTarget.open && !currentTarget.querySelector('button:focus'))
      focusMenuItem(currentTarget, 'first');
  },
  onKeyDown(event: KeyboardEvent<HTMLDetailsElement>) {
    if (!menuOwnsKey(event)) return;
    const details = event.currentTarget;
    if (!details.open) {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      event.stopPropagation();
      details.open = true;
      focusMenuItem(details, event.key === 'ArrowUp' ? 'last' : 'first');
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) dismissDetailsMenu(details);
    } else if (event.key === 'Tab') dismissDetailsMenu(details);
    else navigateMenu(event);
  },
};
