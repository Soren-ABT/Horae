import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { focusMenuItem, menuOwnsKey, navigateMenu, type MenuStart } from './menu-navigation.js';
import { visibleElement } from './focus-surface.js';

/** A button and its adjacent menu share one focus boundary. */
export function usePopupMenu(open: boolean, onDismiss: () => void) {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const callback = useRef(onDismiss);
  const start = useRef<MenuStart>('checked');
  useLayoutEffect(() => {
    callback.current = onDismiss;
  }, [onDismiss]);
  const dismiss = () => {
    callback.current();
    if (visibleElement(trigger.current)) trigger.current.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (!open) return;
    const menu = root.current?.querySelector<HTMLElement>('[role="menu"]');
    if (menu) focusMenuItem(menu, start.current);
    start.current = 'checked';
    let closing = false;
    const outside = (event: Event) => {
      if (closing || !(event.target instanceof Node) || root.current?.contains(event.target))
        return;
      closing = true;
      callback.current();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);
  const onTriggerKeyDown = (event: KeyboardEvent<HTMLElement>, show: () => void) => {
    if (!menuOwnsKey(event)) return;
    if (open && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) dismiss();
      return;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    event.stopPropagation();
    const position = event.key === 'ArrowUp' ? 'last' : 'first';
    const menu = root.current?.querySelector('[role="menu"]');
    if (open && menu) focusMenuItem(menu, position);
    else {
      start.current = position;
      show();
    }
  };
  const onMenuKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!menuOwnsKey(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) dismiss();
    } else if (event.key === 'Tab') {
      // Let the browser continue from the trigger in the direction the user chose.
      dismiss();
    } else navigateMenu(event);
  };
  return { root, trigger, dismiss, onMenuKeyDown, onTriggerKeyDown };
}
