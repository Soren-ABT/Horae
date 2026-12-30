import { useEffect, useEffectEvent } from 'react';
import { visibleElement, visibleSurface } from './ui/focus-surface.js';
import type { WorkspaceTab } from './workspace-presentation.js';

type Origin = {
  input: HTMLTextAreaElement;
  viewport: HTMLElement;
  scrollTop: number;
  wasAtBottom: boolean;
  previousPanel: WorkspaceTab | null;
};

type Inspection = Origin & { scope: HTMLElement; inPanel: boolean };

function draftOrigin(
  input: HTMLTextAreaElement,
  previousPanel: WorkspaceTab | null,
): Origin | null {
  const viewport = input.closest('.chat-main')?.querySelector<HTMLElement>('.chat-scroll');
  if (!viewport) return null;
  return {
    input,
    viewport,
    scrollTop: viewport.scrollTop,
    previousPanel,
    wasAtBottom: viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 2,
  };
}

function restoreDraft(visit: Inspection) {
  requestAnimationFrame(() => {
    const active = document.activeElement;
    if (
      !visibleElement(visit.input) ||
      (active !== visit.input &&
        active !== document.body &&
        !visit.scope.contains(active) &&
        !active?.matches('.dock-tabs [role="tab"][aria-selected="true"]'))
    )
      return;
    visit.input.focus({ preventScroll: true });
    visit.viewport.scrollTop = visit.wasAtBottom ? visit.viewport.scrollHeight : visit.scrollTop;
  });
}

// Rows arrive after the panel's own read. Focus its named region while waiting.
function focusPanelRecord(
  entryId: string,
  attempt: { reset: boolean },
  setScope: (scope: HTMLElement) => void,
): boolean {
  const list = visibleSurface('.dock-panel[data-active-tab="run"] .activity-stream');
  if (!list) return false;
  setScope(list);
  const row = list.querySelector<HTMLElement>(`[data-activity-entry-id="${CSS.escape(entryId)}"]`);
  if (row) {
    (row.querySelector<HTMLElement>('button:enabled') ?? row).focus();
    return true;
  }
  // F4 targets the newest receipt, even if this panel was left filtered.
  // Clear only when needed and wait for the existing observer to see the rows.
  const reset = list.querySelector<HTMLButtonElement>('button[data-reset-activity]');
  if (reset && !attempt.reset && list.getAttribute('aria-busy') === 'false') {
    attempt.reset = true;
    reset.click();
    return false;
  }
  list.focus({ preventScroll: true });
  return list.getAttribute('aria-busy') === 'false';
}

function plainInspectionKey(event: KeyboardEvent) {
  return !(
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey ||
    visibleSurface(
      '[aria-modal="true"],[data-search-palette-open],[data-window-menu-open],.composer-popover,.mode-menu-panel,.reader-dock,.library-preview',
    )
  );
}

export function useWorkspaceActivityInspection(
  taskId: string,
  panel: WorkspaceTab | null,
  showPanel: (tab: WorkspaceTab) => void,
  hidePanel: () => void,
) {
  const workspace = useEffectEvent(() => ({ panel, showPanel, hidePanel }));
  useEffect(() => {
    let origin: Origin | undefined;
    let visit: Inspection | undefined;
    let observer: MutationObserver | undefined;
    let deadline = 0;
    function stopObserving() {
      clearTimeout(deadline);
      observer?.disconnect();
      observer = undefined;
    }
    function cancel() {
      stopObserving();
      origin = undefined;
      visit = undefined;
    }
    async function inspect(input: HTMLTextAreaElement) {
      cancel();
      const start = draftOrigin(input, workspace().panel);
      if (!start) return;
      origin = start;
      const result = await window.horae.listActivity({ taskId, limit: 1 }).catch(() => null);
      if (origin !== start) return;
      const entry = result?.entries[0];
      if (
        !entry ||
        result?.taskId !== taskId ||
        entry.taskId !== taskId ||
        document.activeElement !== input ||
        !visibleElement(input)
      ) {
        cancel();
        return;
      }
      const group =
        entry.turnId &&
        start.viewport.querySelector<HTMLElement>(
          `[data-activity-turn-id="${CSS.escape(entry.turnId)}"], [data-activity-turns~="${CSS.escape(entry.turnId)}"]`,
        );
      if (group && visibleElement(group)) {
        visit = { ...start, scope: group, inPanel: false };
        (group.querySelector<HTMLElement>(':scope > summary, :scope > button') ?? group).focus();
        return;
      }
      const attempt = { reset: false };
      const focus = () => {
        if (
          focusPanelRecord(entry.id, attempt, (scope) => {
            visit = { ...start, scope, inPanel: true };
          })
        ) {
          stopObserving();
        }
      };
      observer = new MutationObserver(focus);
      observer.observe(input.closest('.workspace') ?? document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-busy', 'style', 'inert', 'hidden', 'data-active-tab'],
      });
      // A panel may have been closed before its asynchronous read returned.
      deadline = window.setTimeout(() => {
        // A slow result should not strand the user in a panel reached via F4.
        if (visit) stopObserving();
        else cancel();
      }, 5000);
      workspace().showPanel('run');
      focus();
    }
    function onKey(event: KeyboardEvent) {
      const target = event.target;
      if (event.key === 'F4') {
        if (
          !(target instanceof HTMLTextAreaElement) ||
          target.id !== 'followup-message' ||
          !plainInspectionKey(event) ||
          !visibleElement(target)
        )
          return;
        // An empty or unavailable history keeps the platform's normal F4 behavior.
        void inspect(target);
        return;
      }
      const current = visit;
      if (
        event.key === 'Escape' &&
        !current &&
        origin?.input === target &&
        plainInspectionKey(event)
      ) {
        cancel();
        return;
      }
      if (
        event.key !== 'Escape' ||
        !current ||
        !(target instanceof HTMLElement) ||
        !current.scope.contains(target) ||
        target.isContentEditable ||
        target.closest('input,textarea,select,[role="menu"],[role="dialog"]') ||
        !plainInspectionKey(event)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
      if (current.inPanel && workspace().panel === 'run' && current.previousPanel !== 'run') {
        if (current.previousPanel) workspace().showPanel(current.previousPanel);
        else workspace().hidePanel();
      }
      restoreDraft(current);
    }
    function onInteraction(event: Event) {
      const target = event.target;
      if (!origin || !(target instanceof Element)) return;
      if (visit?.scope.contains(target)) {
        // A person already using the list owns focus, even during a slow refresh.
        if (event.type !== 'focusin' || target !== visit.scope) stopObserving();
        return;
      }
      // On narrow windows the dock itself transfers focus to its selected tab when it opens.
      if (
        event.type === 'focusin' &&
        observer &&
        target.matches('.dock-tabs [role="tab"][aria-selected="true"]')
      )
        return;
      cancel();
    }
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('input', onInteraction);
    document.addEventListener('pointerdown', onInteraction);
    document.addEventListener('focusin', onInteraction);
    return () => {
      cancel();
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('input', onInteraction);
      document.removeEventListener('pointerdown', onInteraction);
      document.removeEventListener('focusin', onInteraction);
    };
  }, [taskId]);
}
