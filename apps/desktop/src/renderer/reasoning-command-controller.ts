import { t } from './i18n.js';
import type { Dispatch, SetStateAction } from 'react';
import type {
  StartUserReasoningInput,
  UserReasoningView,
} from '../../../../packages/contracts/src/reasoning-assist.js';
import type { ReasoningDraftSelection } from './reasoning-draft.js';
import {
  clearPendingReasoning,
  savePendingReasoning,
  saveReasoningDraft,
} from './reasoning-draft.js';
import type { ReasoningRequestScope } from './reasoning-request-scope.js';
type Setter<T> = Dispatch<SetStateAction<T>>;
type CommandPorts = {
  taskId: string;
  pendingRef: { current: StartUserReasoningInput | null };
  setSelectionState: Setter<ReasoningDraftSelection>;
  setSelectionError: Setter<string>;
  setError: Setter<string>;
  setPending: Setter<StartUserReasoningInput | null>;
  perform: (label: string, job: () => Promise<unknown>) => Promise<void>;
  generation: { current: number };
  setDetail: Setter<UserReasoningView | null>;
  setCurrent: Setter<UserReasoningView | null>;
  selectedRef: { current: string | null };
  setSelectedId: Setter<string | null>;
  acknowledge: (result: UserReasoningView, input: StartUserReasoningInput) => Promise<void>;
  refresh: () => Promise<void>;
  rejectedRef: { current: string | null };
  setRejectedCode: Setter<string | null>;
  rejectedCode: string | null;
  selection: ReasoningDraftSelection;
  detail: UserReasoningView | null;
  scope: ReasoningRequestScope;
};
export function createReasoningCommands({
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
}: CommandPorts) {
  const setSelection = (next: ReasoningDraftSelection) => {
    if (pendingRef.current) return;
    setSelectionState(next);
    setSelectionError(saveReasoningDraft(taskId, next));
  };
  const submit = (input: StartUserReasoningInput) => {
    const token = scope.capture();
    const frozen = pendingRef.current ?? input;
    const localError = savePendingReasoning(frozen);
    if (localError) {
      setError(localError);
      return;
    }
    pendingRef.current = frozen;
    setPending(frozen);
    setError('');
    void perform('reasoning-start', async () => {
      try {
        const result = await window.horae.startUserReasoning(frozen);
        if (!scope.current(token)) return;
        generation.current++;
        setDetail(result);
        setCurrent(result);
        selectedRef.current = result.unit.workUnitId;
        setSelectedId(result.unit.workUnitId);
        await acknowledge(result, frozen);
        if (!scope.current(token)) return;
        await refresh();
      } catch (e) {
        if (!scope.current(token)) return;
        const confirmed =
          e instanceof Error ? e.message.match(/\bREASONING_START_REJECTED:([A-Z_]+)/) : null;
        if (confirmed) {
          rejectedRef.current = confirmed[1]!;
          setRejectedCode(confirmed[1]!);
          setError(t('这次推理未创建。请核对当前任务状态、问题和授权，再重新确认。'));
          return;
        }
        setError(t('未收到推理回执。核对并重试沿用同一份问题与授权，不另建推理或额度。'));
        throw e;
      }
    });
  };
  const reconfirmRejected = () => {
    if (!rejectedCode) return;
    if (clearPendingReasoning(taskId)) {
      setError(t('已确认请求被拒绝，但本机记录尚未清理；请保留问题并重试清理。'));
      return;
    }
    pendingRef.current = null;
    setPending(null);
    setRejectedCode(null);
    rejectedRef.current = null;
    setError('');
    const next = { ...selection, enabled: true };
    setSelectionState(next);
    setSelectionError(saveReasoningDraft(taskId, next));
  };
  const mutate = (job: () => Promise<UserReasoningView>) => {
    if (!detail) return;
    const token = scope.capture();
    const id = detail.unit.workUnitId;
    setError('');
    void perform('reasoning-' + id, async () => {
      try {
        const result = await job();
        if (!scope.current(token)) return;
        generation.current++;
        setDetail(result);
        await refresh();
      } catch (e) {
        if (!scope.current(token)) return;
        setError(e instanceof Error ? e.message : t('推理操作未完成。'));
        throw e;
      }
    });
  };

  return { setSelection, submit, reconfirmRejected, mutate };
}
