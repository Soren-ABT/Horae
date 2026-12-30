import {
  useEffect,
  useLayoutEffect,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type {
  MetadataState,
  MessageState,
  Category,
  SearchPaletteProps,
} from './search-palette-types.js';
import { syncWindowChrome } from './features/settings/color-mode.js';
import { visibleElement } from './ui/focus-surface.js';

/** Moving focus to search unmounts outline rows and menu items. Capture their
 * own trigger now, so a later task's handle is never mistaken for the origin. */
export function searchOrigin() {
  const target = document.activeElement;
  const fallbacks: HTMLElement[] = [];
  if (target instanceof HTMLElement && target !== document.body) {
    fallbacks.push(target);
    const boundary = target.closest<HTMLElement>('.outline-sheet, [role="menu"]');
    const trigger = boundary?.id
      ? document.querySelector<HTMLElement>('[aria-controls="' + CSS.escape(boundary.id) + '"]')
      : boundary?.closest('details')?.querySelector<HTMLElement>('summary');
    if (trigger) fallbacks.push(trigger);
  }
  return fallbacks;
}
type Ports = {
  panel: RefObject<HTMLDivElement | null>;
  input: RefObject<HTMLInputElement | null>;
  previousFocus: HTMLElement[];
  closed: { current: boolean };
  generation: { current: number };
  callbacks: { current: SearchPaletteProps };
  setSelectedKey: Dispatch<SetStateAction<string | null>>;
  state: MetadataState;
  messageState: MessageState;
  category: Category;
};
export function useSearchPaletteInteraction({
  panel,
  input,
  previousFocus,
  closed,
  generation,
  callbacks,
  setSelectedKey,
  state,
  messageState,
  category,
}: Ports) {
  useEffect(() => {
    syncWindowChrome('dimmed');
    return () => {
      syncWindowChrome('default');
    };
  }, []);
  const restoreFocus = () => {
    const previous = previousFocus.find(
      (item) => item.isConnected && !item.matches(':disabled') && visibleElement(item),
    );
    previous?.focus({ preventScroll: true });
  };
  const dismiss = (invoke?: () => void) => {
    if (closed.current) return;
    closed.current = true;
    generation.current++;
    restoreFocus();
    callbacks.current.onClose();
    invoke?.();
  };
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.keyCode === 229 ||
        closed.current ||
        !panel.current ||
        !Array.from(document.querySelectorAll('[data-search-palette-open]'))
          .at(-1)
          ?.contains(panel.current)
      )
        return;
      // A completed scan can remove the focused button before React receives
      // another key. Capture Escape for this top search even from document.body.
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) dismiss();
    };
    document.addEventListener('keydown', escape, true);
    input.current?.focus();
    return () => {
      document.removeEventListener('keydown', escape, true);
      generation.current++;
      if (!closed.current) restoreFocus();
    };
  }, []);
  useLayoutEffect(() => {
    if (closed.current || !panel.current) return;
    const active = document.activeElement;
    if (!panel.current.contains(active) || active?.matches(':disabled,[aria-disabled="true"]'))
      input.current?.focus({ preventScroll: true });
  }, [state, messageState, category]);
  const focusRow = (key: string) => {
    setSelectedKey(key);
    const row = Array.from(
      panel.current?.querySelectorAll<HTMLButtonElement>('[data-search-result]') ?? [],
    ).find((element) => element.dataset.searchResult === key);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  };
  return { dismiss, focusRow };
}
