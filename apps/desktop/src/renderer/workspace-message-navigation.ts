import { useEffect } from 'react';
import { messageSearchTarget } from './message-navigation.js';
import type { UserWorkspaceController } from './user-workspace.js';
type Ports = Pick<
  UserWorkspaceController,
  | 'messageNavigation'
  | 'lastSearchJump'
  | 'view'
  | 'workspaceReadGeneration'
  | 'followLatest'
  | 'setSearchJump'
  | 'resetMessagePage'
  | 'setMessageRead'
  | 'setCursor'
  | 'searchJump'
  | 'resolvedSearchJump'
  | 'locatedSearchJump'
  | 'scroll'
  | 'page'
>;
export function useWorkspaceMessageNavigation({
  messageNavigation,
  lastSearchJump,
  view,
  workspaceReadGeneration,
  followLatest,
  setSearchJump,
  resetMessagePage,
  setMessageRead,
  setCursor,
  searchJump,
  resolvedSearchJump,
  locatedSearchJump,
  scroll,
  page,
}: Ports): void {
  useEffect(() => {
    if (
      !messageNavigation ||
      lastSearchJump.current === messageNavigation.id ||
      messageNavigation.view.source.taskId !== view.task.id
    )
      return;
    lastSearchJump.current = messageNavigation.id;
    workspaceReadGeneration.current++;
    followLatest.current = false;
    setSearchJump({
      id: messageNavigation.id,
      source: messageNavigation.view.source,
      ...(messageNavigation.view.source.kind === 'ROOT_GOAL' && {
        rootText: messageNavigation.view.text,
      }),
    });
    resetMessagePage();
    setMessageRead(messageNavigation);
    setCursor(
      messageNavigation.hit.source.kind === 'MESSAGE'
        ? messageNavigation.hit.source.sequence - 1
        : 0,
    );
  }, [messageNavigation, view.task.id]);
  useEffect(() => {
    if (
      !searchJump ||
      resolvedSearchJump !== searchJump.id ||
      locatedSearchJump.current === searchJump.id
    )
      return;
    const frame = requestAnimationFrame(() => {
      const target = messageSearchTarget(scroll.current, searchJump.source);
      if (!target || !scroll.current) return;
      locatedSearchJump.current = searchJump.id;
      const bounds = target.getBoundingClientRect(),
        container = scroll.current.getBoundingClientRect();
      scroll.current.scrollTop += bounds.top - container.top - 30;
      if (searchJump.reportWorkUnitId) target.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [page, searchJump, resolvedSearchJump]);
}
