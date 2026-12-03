import { useEffect, useRef, useState } from 'react';
import type { UserReasoningView } from '../../../../packages/contracts/src/reasoning-assist.js';
import { ReasoningReportInputSchema } from '../../../../packages/contracts/src/reasoning-assist.js';
import { useReasoningAnswer } from './reasoning-answer-controller.js';
import { readReasoningCandidate } from './reasoning-artifact-read.js';
import { createReasoningDetailCommands } from './reasoning-detail-commands.js';

import { ReasoningRequestScope } from './reasoning-request-scope.js';
import type { ReportAnswerOrigin } from './message-navigation.js';
export type ReasoningDetailsProps = {
  data: UserReasoningView;
  busy: boolean;
  onMutate: (job: () => Promise<UserReasoningView>) => void;
  onArtifact: (hash: string) => void;
  onDeliveredAnswer?: (origin: ReportAnswerOrigin) => void;
  focusReport?: (() => void) | undefined;
  mainConversation?: { canResume: boolean; open: (trigger: HTMLElement) => void };
};
export function useReasoningDetails({ data, busy, onMutate, onArtifact }: ReasoningDetailsProps) {
  const { unit, allowedActions } = data;
  const isAuto = unit.origin === 'AUTO';
  const [reason, setReason] = useState('');
  const [status, setStatus] = useState<'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR'>(
    'INCONCLUSIVE',
  );
  const [decision, setDecision] = useState<'INCLUDE' | 'RETAIN' | 'REJECT' | 'DEFER'>('DEFER');
  const [read, setRead] = useState<{
    epoch: number;
    turnId: string;
    candidateHash: string;
    reportHash: string;
    message: string;
    report: ReturnType<typeof ReasoningReportInputSchema.parse>;
    reviewContent: string | null;
    responseContent: string | null;
  } | null>(null);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState('');
  const answerState = useReasoningAnswer(unit, onMutate, data.allowedActions.answerDelivery);
  const fence = {
    taskId: unit.taskId,
    workUnitId: unit.workUnitId,
    expectedRevision: unit.revision,
    expectedEpoch: unit.epoch,
  };
  const complete =
    !!read &&
    read.epoch === unit.epoch &&
    read.turnId === unit.candidate?.turnId &&
    read.candidateHash === unit.candidate?.artifactHash &&
    read.reportHash === unit.candidate.reportArtifactHash;
  const previewIdentity = JSON.stringify([
    unit.taskId,
    unit.workUnitId,
    unit.epoch,
    unit.candidate?.turnId,
    unit.candidate?.artifactHash,
    unit.candidate?.reportArtifactHash,
  ]);
  const previewScope = useRef(new ReasoningRequestScope(previewIdentity));
  previewScope.current.setIdentity(previewIdentity);
  useEffect(() => {
    setReading(false);
    setReadError('');
  }, [previewIdentity]);
  useEffect(() => {
    previewScope.current.activate();
    return () => previewScope.current.dispose();
  }, []);
  const preview = async () => {
    if (!unit.candidate) return;
    const token = previewScope.current.beginRead();
    setReading(true);
    setReadError('');
    try {
      const next = await readReasoningCandidate(unit.candidate, unit.epoch, (hash) =>
        window.horae.getArtifact(hash),
      );
      if (!previewScope.current.current(token)) return;
      setRead(next);
    } catch (e) {
      if (previewScope.current.current(token))
        setReadError(e instanceof Error ? e.message : '推理原件读取失败。');
    } finally {
      if (previewScope.current.current(token)) setReading(false);
    }
  };
  const currentHandoffs = data.handoffs.filter((item) => item.freshness === 'CURRENT');
  const commands = createReasoningDetailCommands(data, status, decision, reason, onMutate);
  return {
    ...answerState,
    ...commands,
    allowedActions,
    busy,
    onMutate,
    fence,
    onArtifact,
    unit,
    reading,
    preview,
    readError,
    complete,
    read,
    isAuto,
    status,
    setStatus,
    reason,
    setReason,
    data,
    currentHandoffs,
    decision,
    setDecision,
  };
}
export type ReasoningDetailViewModel = ReturnType<typeof useReasoningDetails>;
