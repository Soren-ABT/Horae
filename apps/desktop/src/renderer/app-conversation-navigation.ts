import { prepareWorkspace } from './workspace-loader.js';
import { useCallback, useLayoutEffect, useMemo, useReducer } from 'react';
import type { ConversationRecord } from '../../../../packages/contracts/src/navigation.js';
import { visibleSurface } from './ui/focus-surface.js';
import type { ForkConversation } from './workspace-branch.js';

export function useAppConversationNavigation({
  navigation,
  showArchived,
  setSelected,
  setProjectId,
  setShowArchived,
  setScreen,
  setError,
  currentScope,
  shutdown,
  navigationIntent,
}: {
  navigation: { conversations: ConversationRecord[] };
  showArchived: boolean;
  setSelected: (id: string | null) => void;
  setProjectId: (id: string | null) => void;
  setShowArchived: (archived: boolean) => void;
  setScreen: (screen: 'chat') => void;
  setError: (message: string) => void;
  currentScope: { current: string };
  shutdown: { current: boolean };
  navigationIntent: { current: number };
}) {
  // An explicit new-chat command also applies when the draft is already on screen.
  const [focusRequest, requestDraftFocus] = useReducer((request: number) => request + 1, 0);
  useLayoutEffect(() => {
    if (focusRequest)
      visibleSurface('#root-goal:enabled:not([readonly])')?.focus({ preventScroll: true });
  }, [focusRequest]);
  const newChat = useCallback(
    (nextProjectId?: string | null) => {
      setSelected(null);
      if (nextProjectId !== undefined) setProjectId(nextProjectId);
      setScreen('chat');
      setError('');
      requestDraftFocus();
    },
    [setSelected, setProjectId, setScreen, setError],
  );
  const visibleConversations = useMemo(
    () => navigation.conversations.filter((item) => item.archived === showArchived),
    [navigation.conversations, showArchived],
  );
  const selectConversation = useCallback(
    (taskId: string) => {
      prepareWorkspace();
      const item = navigation.conversations.find((item) => item.taskId === taskId);
      setSelected(taskId);
      setProjectId(item?.projectId ?? null);
      setScreen('chat');
      setError('');
    },
    [navigation.conversations, setSelected, setProjectId, setScreen, setError],
  );
  const openBranch = (taskId: string) => {
    setSelected(taskId);
    setShowArchived(false);
    setScreen('chat');
    setError('');
  };
  const forkConversation: ForkConversation = async (input, shouldOpen) => {
    const version = navigationIntent.current;
    const result = await window.horae.forkUserTask(input);
    if (
      result.outcome === 'FORKED' &&
      shouldOpen() &&
      !shutdown.current &&
      currentScope.current === `task:${input.taskId}` &&
      version === navigationIntent.current
    )
      openBranch(result.result.fork.taskId);
    return result;
  };
  return { newChat, visibleConversations, selectConversation, openBranch, forkConversation };
}
