import { useCallback, useEffect, useState } from 'react';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { TranscriptLocation } from './message-navigation.js';

export type MessagePageCursor = number | 'latest' | { beforeSequence: number };
export const messagePageSize = 20;

/** One read-only page per mounted conversation; cleanup fences late responses and search sources. */
export function useMessagePage(
  task: UserTaskView,
  cursor: MessagePageCursor,
  searchJump: TranscriptLocation | null,
) {
  const [page, setPage] = useState(task);
  // The live transcript and its activity must come from the same actor read.
  // Keep the last page while an explicit history or search request is in flight.
  const live = cursor === 'latest' && task.messagePage.latest && !searchJump;
  const [error, setError] = useState('');
  const [resolvedSearchJump, setResolvedSearchJump] = useState<string | null>(null);
  const reset = useCallback(() => {
    setError('');
    setResolvedSearchJump(null);
  }, []);
  useEffect(() => {
    if (live) {
      setPage(task);
      setError('');
      return;
    }
    let active = true;
    void window.horae
      .getUserTask({
        taskId: task.view.task.id,
        ...(cursor === 'latest'
          ? { latest: true }
          : typeof cursor === 'object'
            ? cursor
            : { afterSequence: cursor }),
        limit: messagePageSize,
      })
      .then((result) => {
        if (active && !result) throw new Error('当前任务已不可读取，请重新搜索。');
        if (active && result) {
          const source = searchJump?.source;
          if (
            source?.kind === 'MESSAGE' &&
            !result.messages.some(
              (message) =>
                message.id === source.messageId &&
                message.sequence === source.sequence &&
                message.artifactHash === source.artifactHash &&
                !message.reasoningWorkUnitId,
            )
          )
            throw new Error('这条消息已变化，无法在当前对话中定位。');
          if (source?.kind === 'ROOT_GOAL' && result.root.goal !== searchJump?.rootText)
            throw new Error('根目标已经变化，请重新搜索。');
          setPage(result);
          setResolvedSearchJump(searchJump?.id ?? null);
          setError('');
        }
      })
      .catch((error: Error) => {
        if (active) setError(error.message);
      });
    return () => {
      active = false;
    };
  }, [cursor, task, task.view.task.id, searchJump, live]);
  return { page: live ? task : page, error, resolvedSearchJump, reset };
}
