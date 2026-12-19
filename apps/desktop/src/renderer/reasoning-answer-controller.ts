import { t } from './i18n.js';
import { useEffect, useRef, useState } from 'react';
import { reasoningAnswerReceipt } from '../../../../packages/contracts/src/reasoning-assist.js';
import type {
  ReasoningWorkUnit,
  UserReasoningView,
} from '../../../../packages/contracts/src/reasoning-assist.js';
import {
  readReasoningAnswer,
  saveReasoningAnswer,
  type ReasoningAnswerDraft,
} from './reasoning-draft.js';

type PendingAnswer = NonNullable<ReasoningAnswerDraft['pending']>;

function receivedAnswer(unit: ReasoningWorkUnit, pending: PendingAnswer) {
  if (pending.command.messageId)
    return reasoningAnswerReceipt(unit, pending.command) === 'RECEIVED';
  return unit.userMessages?.some(
    (item) => item.text === pending.command.message && !pending.existingIds.includes(item.id),
  );
}

export function useReasoningAnswer(
  unit: ReasoningWorkUnit,
  onMutate: (job: () => Promise<UserReasoningView>) => void,
  delivery: UserReasoningView['allowedActions']['answerDelivery'],
) {
  const [stored] = useState(() => readReasoningAnswer(unit.taskId, unit.workUnitId));
  const [answer, setAnswer] = useState(stored.value.text);
  const [answerPending, setAnswerPending] = useState(stored.value.pending);
  const pendingRef = useRef(stored.value.pending);
  const [answerError, setAnswerError] = useState(stored.error);
  const [answerNotice, setAnswerNotice] = useState('');
  useEffect(() => {
    if (!answerPending) return;
    if (receivedAnswer(unit, answerPending)) {
      const saved = answerPending.command.message;
      const nextText =
        answer === saved ||
        (!answerPending.command.expectedAnswerDelivery && answer.trim() === saved)
          ? ''
          : answer;
      setAnswer(nextText);
      pendingRef.current = null;
      setAnswerPending(null);
      setAnswerNotice('');
      setAnswerError(
        saveReasoningAnswer(unit.taskId, unit.workUnitId, { text: nextText, pending: null }),
      );
    }
  }, [unit.userMessages, answerPending, answer, unit.taskId, unit.workUnitId]);
  const changeAnswer = (text: string) => {
    setAnswer(text);
    setAnswerNotice('');
    setAnswerError(
      saveReasoningAnswer(unit.taskId, unit.workUnitId, { text, pending: answerPending }),
    );
  };
  const send = (pending: PendingAnswer, reconcile = false) => {
    onMutate(async () => {
      try {
        if (reconcile) {
          const { taskId, workUnitId } = pending.command;
          const current = await window.horae.getUserReasoning({ taskId, workUnitId });
          if (receivedAnswer(current.unit, pending)) return current;
        }
        return await window.horae.controlUserReasoning(pending.command);
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
        if (
          !unit.dialogue ||
          (code !== 'REASONING_VERSION_CONFLICT' &&
            code !== 'REASONING_NOT_RESUMABLE' &&
            code !== 'REASONING_MESSAGE_CONFLICT' &&
            code !== 'REASONING_ANSWER_DESTINATION_CHANGED')
        )
          throw error;
        const { taskId, workUnitId } = pending.command;
        const latest = await window.horae.getUserReasoning({ taskId, workUnitId });
        if (!receivedAnswer(latest.unit, pending)) {
          const savedError = saveReasoningAnswer(taskId, workUnitId, {
            text: answer,
            pending: null,
          });
          setAnswerError(savedError);
          if (!savedError) {
            pendingRef.current = null;
            setAnswerPending(null);
            setAnswerNotice(
              latest.allowedActions.answer
                ? t('讨论状态已更新。你的补充已保留，可以重新发送。')
                : t('当前无法补充。你的草稿已保留。'),
            );
          }
        }
        return latest;
      }
    });
  };
  const submitAnswer = () => {
    if (pendingRef.current || !answer.trim()) return;
    const pending = {
      command: {
        taskId: unit.taskId,
        workUnitId: unit.workUnitId,
        expectedRevision: unit.revision,
        expectedEpoch: unit.epoch,
        action: 'ANSWER' as const,
        messageId: crypto.randomUUID(),
        message: answer,
        ...(delivery ? { expectedAnswerDelivery: delivery } : {}),
      },
      existingIds: (unit.userMessages ?? []).map((item) => item.id),
    };
    const error = saveReasoningAnswer(unit.taskId, unit.workUnitId, { text: answer, pending });
    setAnswerError(error);
    if (error) return;
    setAnswerNotice('');
    pendingRef.current = pending;
    setAnswerPending(pending);
    send(pending);
  };
  const retryAnswer = () => {
    if (answerPending) send(answerPending, true);
  };
  return {
    answer,
    answerPending,
    answerError,
    answerNotice,
    changeAnswer,
    submitAnswer,
    retryAnswer,
  };
}
