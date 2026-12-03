import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { navigateMenu } from './menu-navigation.js';

/** A button and its adjacent menu share one focus boundary. */
export function usePopupMenu(open: boolean, onDismiss: () => void) {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const callback = useRef(onDismiss);
  useLayoutEffect(() => {
    callback.current = onDismiss;
  }, [onDismiss]);
  const dismiss = () => {
    callback.current();
    trigger.current?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (!open) return;
    const menu = root.current?.querySelector('[role="menu"]');
    (
      menu?.querySelector<HTMLElement>('[aria-checked="true"]') ??
      menu?.querySelector<HTMLElement>('button:not(:disabled)')
    )?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) callback.current();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);
  const onMenuKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    } else navigateMenu(event);
  };
  return { root, trigger, dismiss, onMenuKeyDown };
}
