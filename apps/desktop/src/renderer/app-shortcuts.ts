import { useEffect } from 'react';
import { visibleElement, visibleSurface } from './ui/focus-surface.js';
import type { AppController } from './app.js';
type Ports = Pick<
  AppController,
  | 'history'
  | 'setSearchOpen'
  | 'setArtifact'
  | 'setProjectEditor'
  | 'screen'
  | 'closeSettings'
  | 'setSidebar'
  | 'openSettings'
  | 'newChat'
>;
export function useAppShortcuts({
  history,
  setSearchOpen,
  setArtifact,
  setProjectEditor,
  screen,
  closeSettings,
  setSidebar,
  openSettings,
  newChat,
}: Ports): void {
  useEffect(() => {
    const closeMenus = (event: PointerEvent | KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        visibleSurface(
          '[data-search-palette-open],[data-attachment-picker-open],[aria-modal="true"]',
        )
      )
        return;
      if (event instanceof KeyboardEvent && event.key !== 'Escape') return;
      for (const menu of document.querySelectorAll<HTMLDetailsElement>(
        '.conversation-menu[open],.window-menu[open],.goal-controls-menu[open],.message-more[open],.rail-more[open],.side-summary-menu[open]',
      )) {
        if (
          !visibleElement(menu) ||
          (event instanceof PointerEvent && menu.contains(event.target as Node))
        )
          continue;
        menu.open = false;
        if (event instanceof KeyboardEvent) {
          event.preventDefault();
          menu.querySelector('summary')?.focus({ preventScroll: true });
          break;
        }
      }
    };
    document.addEventListener('pointerdown', closeMenus);
    document.addEventListener('keydown', closeMenus);
    return () => {
      document.removeEventListener('pointerdown', closeMenus);
      document.removeEventListener('keydown', closeMenus);
    };
  }, []);
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (visibleSurface('[aria-modal="true"],.dialog-backdrop')) return;
      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        ['ArrowLeft', 'ArrowRight'].includes(event.key)
      ) {
        event.preventDefault();
        if (event.key === 'ArrowLeft') history.back();
        else history.forward();
        return;
      }
      if (event.altKey || document.querySelector('[data-window-menu-open]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(true);
        return;
      }
      if (visibleSurface('[data-search-palette-open],[data-attachment-picker-open]')) return;
      if (event.key === 'Escape' && !event.defaultPrevented) {
        setArtifact(null);
        setProjectEditor(undefined);
        if (screen === 'settings' && !(event.target instanceof HTMLSelectElement)) {
          event.preventDefault();
          closeSettings();
        }
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        (event.key.toLowerCase() === 'b' || (event.shiftKey && event.key.toLowerCase() === 's'))
      ) {
        event.preventDefault();
        setSidebar((old) => !old);
      }
      if ((event.ctrlKey || event.metaKey) && event.key === ',') {
        event.preventDefault();
        openSettings('presets');
      }
      if ((event.ctrlKey || event.metaKey) && event.key === 'n') {
        event.preventDefault();
        newChat();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [newChat, openSettings, closeSettings, screen, history.back, history.forward]);
}
