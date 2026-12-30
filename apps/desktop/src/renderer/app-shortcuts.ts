import { useEffect } from 'react';
import { modalSelector, visibleElement, visibleSurface } from './ui/focus-surface.js';
import type { AppController } from './app.js';

type AppKey = Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'key' | 'code'>;

/** Resolve before inspecting the DOM so normal typing never needs to measure a surface. */
export function appShortcut(event: AppKey) {
  const modifier = event.ctrlKey || event.metaKey;
  if (event.altKey) {
    if (modifier || event.shiftKey) return;
    if (event.key === 'ArrowLeft') return 'back';
    if (event.key === 'ArrowRight') return 'forward';
    return;
  }
  if (!modifier) {
    if (!event.shiftKey && event.key === 'Escape') return 'dismiss';
    return;
  }
  const key = event.key.toLowerCase();
  if (event.shiftKey) {
    if (key === 'p') return 'commands';
    if (key === 's') return 'sidebar';
    return;
  }
  if (key === '/' || event.code === 'Slash') return 'shortcuts';
  if (key === 'k') return 'search';
  if (key === 'b') return 'sidebar';
  if (key === ',') return 'settings';
  if (key === 'n') return 'new';
}

const localEditors =
  '.terminal-viewport, .xterm, .workbench-editor, .tex-source, .agent-md-editor, .mcp-editor';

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
        (event instanceof KeyboardEvent &&
          (event.isComposing ||
            event.keyCode === 229 ||
            event.repeat ||
            appShortcut(event) !== 'dismiss')) ||
        visibleSurface(modalSelector)
      )
        return;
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
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat)
        return;
      const intent = appShortcut(event);
      if (!intent || visibleSurface(modalSelector + ', [data-window-menu-open]')) return;
      if (intent === 'dismiss') {
        if (visibleSurface('select:open, [popover]:popover-open[role="menu"]')) return;
        setArtifact(null);
        setProjectEditor(undefined);
        if (screen === 'settings') {
          event.preventDefault();
          closeSettings();
        }
        return;
      }
      if (
        (intent === 'commands' || intent === 'shortcuts') &&
        event.target instanceof Element &&
        event.target.closest(localEditors)
      )
        return;
      event.preventDefault();
      if (intent === 'back') history.back();
      else if (intent === 'forward') history.forward();
      else if (intent === 'search') setSearchOpen(true);
      else if (intent === 'commands') setSearchOpen('commands');
      else if (intent === 'shortcuts') openSettings('shortcuts');
      else if (intent === 'sidebar') setSidebar((old) => !old);
      else if (intent === 'settings') openSettings('presets');
      else if (intent === 'new') newChat();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [newChat, openSettings, closeSettings, screen, history.back, history.forward]);
}
