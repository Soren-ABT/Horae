import { t } from './i18n.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  StartUserReasoningInput,
  UserReasoningView,
} from '../../../../packages/contracts/src/reasoning-assist.js';
import type { UserReasoningHistory } from '../../../../packages/contracts/src/reasoning-history-index.js';
import {
  clearPendingReasoning,
  completedReasoningSelection,
  readPendingReasoning,
  readReasoningDraft,
  reasoningRequestHash,
  saveReasoningDraft,
} from './reasoning-draft.js';

import { createReasoningCommands } from './reasoning-command-controller.js';
import { useReasoningQueries } from './reasoning-query-controller.js';
import { ReasoningRequestScope } from './reasoning-request-scope.js';
import type { ReportAnswerOrigin } from './message-navigation.js';
function useWorkUnitSelection(initialId: string | null) {
  const [selectedId, setSelectedId] = useState(initialId);
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const [reportReturn, setReportReturn] = useState<ReportAnswerOrigin | null>(null);
  const select = (id: string, report: ReportAnswerOrigin | null = null) => {
    setReportReturn(report);
    selectedRef.current = id;
    setSelectedId(id);
  };
  return { selectedId, setSelectedId, selectedRef, select, reportReturn, setReportReturn };
}
export function useTaskReasoning({
  authorityIdentity,
  taskId,
  revision,
  defaultMaxCalls,
  defaultRunMaxSteps,
  perform,
  onStarted,
}: {
  authorityIdentity: string;
  taskId: string;
  revision: number;
  defaultMaxCalls: number;
  defaultRunMaxSteps: number;
  perform: (label: string, job: () => Promise<unknown>) => Promise<void>;
  onStarted: (input: StartUserReasoningInput) => boolean;
}) {
  // Task or authority changes retire in-flight reads. Revision changes refresh them.
  const readIdentity = JSON.stringify([taskId, authorityIdentity]);
  const scopeRef = useRef(new ReasoningRequestScope(readIdentity));
  const scope = scopeRef.current;
  scope.setIdentity(readIdentity);
  useEffect(() => {
    scope.activate();
    return () => scope.dispose();
  }, [scope, taskId]);
  const [stored] = useState(() =>
    readReasoningDraft(taskId, defaultMaxCalls, undefined, defaultRunMaxSteps),
  );
  const [selection, setSelectionState] = useState(stored.value);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const [selectionError, setSelectionError] = useState(stored.error);
  const [storedPending] = useState(() => readPendingReasoning(taskId));
  const [pending, setPending] = useState(storedPending.value);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const [error, setError] = useState(storedPending.error);
  const [rejectedCode, setRejectedCode] = useState<string | null>(null);
  const rejectedRef = useRef(rejectedCode);
  rejectedRef.current = rejectedCode;
  const [list, setList] = useState<UserReasoningHistory | null>(null);
  const [offset, setOffset] = useState(0);
  const { selectedId, setSelectedId, selectedRef, select, reportReturn, setReportReturn } =
    useWorkUnitSelection(storedPending.value?.workUnitId ?? null);
  const [detail, setDetail] = useState<UserReasoningView | null>(null);
  const [current, setCurrent] = useState<UserReasoningView | null>(null);
  const generation = useRef(0);
  const callback = useRef(onStarted);
  callback.current = onStarted;
  const acknowledge = useCallback(
    async (result: UserReasoningView, input: StartUserReasoningInput) => {
      const token = scope.capture();
      if (
        result.unit.workUnitId !== input.workUnitId ||
        pendingRef.current?.workUnitId !== input.workUnitId
      )
        return;
      const requestHash = await reasoningRequestHash(input);
      if (!scope.current(token)) return;
      if (requestHash !== result.unit.requestHash) {
        setError(t('推理回执与本机保存的问题或授权不匹配；保留原提交身份，暂不清除草稿。'));
        return;
      }
      if (!scope.current(token) || pendingRef.current?.workUnitId !== input.workUnitId) return;
      setError(clearPendingReasoning(taskId));
      pendingRef.current = null;
      setPending(null);
      if (callback.current(input)) {
        const next = completedReasoningSelection(
          input,
          defaultRunMaxSteps,
          selectionRef.current.poolExecution?.kind === 'BILATERAL_DIALOGUE',
        );
        setSelectionState(next);
        setSelectionError(saveReasoningDraft(taskId, next));
      }
    },
    [taskId],
  );
  const refresh = useReasoningQueries({
    authorityIdentity: readIdentity,
    taskId,
    offset,
    selectedId,
    generation,
    selectedRef,
    pendingRef,
    setOffset,
    setList,
    setDetail,
    setCurrent,
    setSelectedId,
    storedPending,
    setError,
    rejectedRef,
    acknowledge,
    revision,
    scope,
  });
  const { setSelection, submit, reconfirmRejected, mutate } = createReasoningCommands({
    taskId,
    pendingRef,
    setSelectionState,
    setSelectionError,
    setError,
    setPending,
    perform,
    generation,
    setDetail,
    setCurrent,
    selectedRef,
    setSelectedId,
    acknowledge,
    refresh,
    rejectedRef,
    setRejectedCode,
    rejectedCode,
    selection,
    detail,
    scope,
  });
  return {
    selection,
    selectionError,
    setSelection,
    pending,
    error,
    list,
    detail,
    current,
    offset,
    setOffset,
    selectedId,
    reportReturn,
    setReportReturn,
    select,
    refresh,
    submit,
    mutate,
    pendingRecordInvalid: !!storedPending.error,
    rejectedCode,
    reconfirmRejected,
  };
}
