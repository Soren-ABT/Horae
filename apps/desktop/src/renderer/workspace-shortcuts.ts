import { useEffect } from 'react';
import {
  sideTabShortcut,
  type SideTabShortcut,
} from '../../../../packages/contracts/src/side-browser.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { visibleSurface } from './ui/focus-surface.js';
import { workspaceTabId } from './workspace-presentation.js';
type Ports = Pick<
  UserWorkspaceController,
  | 'summaryVisible'
  | 'panel'
  | 'setSummaryVisible'
  | 'submissionGesture'
  | 'showWorkspaceTab'
  | 'closeWorkspaceTab'
  | 'openedTabs'
>;
export function useWorkspaceShortcuts({
  summaryVisible,
  panel,
  setSummaryVisible,
  submissionGesture,
  showWorkspaceTab,
  closeWorkspaceTab,
  openedTabs,
}: Ports): void {
  useEffect(() => {
    if (!summaryVisible || panel) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const open = visibleSurface(
        '.composer-popover,.mode-menu-panel,.profile-popover,.dialog-backdrop,.conversation-menu[open],.window-menu[open],.goal-controls-menu[open],.side-summary-menu[open],[data-task-overview-open],[data-search-palette-open]',
      );
      if (open) return;
      setSummaryVisible(false);
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [summaryVisible, panel]);
  useEffect(() => {
    const cancel = () => submissionGesture.cancel();
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancel();
    };
    document.addEventListener('keydown', escape, true);
    window.addEventListener('blur', cancel);
    return () => {
      cancel();
      document.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', cancel);
    };
  }, [submissionGesture]);
  useEffect(() => {
    const activePage = panel && typeof panel === 'object' && 'pageId' in panel ? panel : null;
    const focusTab = () =>
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLElement>(
            '.dock-panel:not([inert]) .dock-tabs [role="tab"][aria-selected="true"]',
          )
          ?.focus({ preventScroll: true }),
      );
    const navigate = (shortcut: SideTabShortcut, restoreFocus: boolean) => {
      switch (shortcut) {
        case 'address': {
          if (!activePage) return false;
          const input = document.getElementById(
            'side-address-' + activePage.pageId,
          ) as HTMLInputElement | null;
          if (!input) return false;
          input.focus();
          input.select();
          return true;
        }
        case 'new':
          showWorkspaceTab('launcher');
          return true;
        case 'close':
          if (!panel) return false;
          closeWorkspaceTab(workspaceTabId(panel));
          break;
        case 'previous':
        case 'next': {
          if (openedTabs.length < 2) return false;
          const step = shortcut === 'next' ? 1 : -1;
          const index = panel ? openedTabs.indexOf(panel) : step === 1 ? -1 : 0;
          showWorkspaceTab(openedTabs[(index + step + openedTabs.length) % openedTabs.length]!);
          break;
        }
      }
      if (restoreFocus) focusTab();
      return true;
    };
    const dispose =
      activePage &&
      window.horae.onEvent((event) => {
        if (event.type === 'sideBrowser.shortcut' && event.payload.viewportId === activePage.pageId)
          navigate(event.payload.shortcut, true);
      });
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('.dialog-backdrop, [data-search-palette-open]')) return;
      const key = event.key.toLowerCase();
      if (event.altKey) {
        if (key === 's') {
          event.preventDefault();
          showWorkspaceTab('sidechat');
        }
        return;
      }
      const shortcut = sideTabShortcut(key, event.shiftKey);
      if (
        shortcut &&
        (key !== 't' || activePage) &&
        navigate(shortcut, !!target?.closest('.dock-panel'))
      ) {
        event.preventDefault();
        return;
      }
      if (event.shiftKey) {
        if (key === 'g') {
          event.preventDefault();
          showWorkspaceTab('changes');
        } else if (key === 'f' && panel) {
          event.preventDefault();
          window.dispatchEvent(new Event('horae:toggle-side-expand'));
        }
        return;
      }
      if (key === 'p') {
        event.preventDefault();
        showWorkspaceTab('explorer');
      } else if (event.code === 'Backquote') {
        event.preventDefault();
        showWorkspaceTab('terminal');
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      dispose?.();
      window.removeEventListener('keydown', onKey, true);
    };
  }, [panel, openedTabs, showWorkspaceTab, closeWorkspaceTab]);
}
