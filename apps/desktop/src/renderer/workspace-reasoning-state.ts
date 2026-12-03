import type { TaskResourceSnapshot } from '../../../../packages/contracts/src/model-resources.js';
import { remainingReasoningSteps } from '../../../../packages/contracts/src/reasoning-run-allowance.js';
import type {
  SubmitUserMessageInput,
  UserTaskView,
} from '../../../../packages/contracts/src/user-task.js';
import {
  ReasoningDiscussionCallLimit,
  DirectedDiscussionTotalLimit,
  ReasoningDiscussionCallsPerRound,
  configuredDiscussionLimit,
} from '../../../../packages/contracts/src/reasoning-dialogue.js';
import type { useReasoningPolicy } from './reasoning-policy-ui.js';
import type { useTaskReasoning } from './reasoning-ui.js';

export function workspaceReasoningState({
  taskResources,
  primaryConnectionIssue,
  reasoning,
  message,
  run,
  currentCandidate,
  candidate,
  pendingSubmission,
  reasoningPolicy,
  draftSaveError,
  cancelled,
  view,
}: {
  taskResources: TaskResourceSnapshot | null | undefined;
  primaryConnectionIssue: string | null;
  reasoning: ReturnType<typeof useTaskReasoning>;
  message: string;
  run: UserTaskView['run'];
  currentCandidate: boolean | null;
  candidate: UserTaskView['state']['candidate'];
  pendingSubmission: SubmitUserMessageInput | null;
  reasoningPolicy: ReturnType<typeof useReasoningPolicy>;
  draftSaveError: string;
  cancelled: boolean;
  view: UserTaskView['view'];
}) {
  const reasoningDraft = reasoning.selection.enabled || !!reasoning.pending;
  const activeUnit = reasoning.current?.unit;
  const reasoningOwnsWork =
    !!activeUnit &&
    activeUnit.sourceRunId === run?.id &&
    ['QUEUED', 'ACTIVE', 'WAITING', 'PAUSED'].includes(activeUnit.state) &&
    (!activeUnit.consumer || activeUnit.consumer.scopeId === 'root') &&
    (!activeUnit.dialogue || activeUnit.dialogue.dependsOnResult);
  const reasoningQuestionInvalid = message.trim().length > 8192;
  const reasoningMaximumRounds = configuredDiscussionLimit(reasoningPolicy.data?.policy.dialogue);
  const minimumCalls = ReasoningDiscussionCallsPerRound + 2;
  const reasoningRunStepLimit = Math.min(
    ReasoningDiscussionCallLimit,
    taskResources?.preferences.limits.maxSteps ?? 40,
  );
  const reasoningExecutionInvalid =
    !!taskResources &&
    !taskResources.pools.some((pool) => pool.role === 'REASONING' && pool.members.length > 0);
  const cumulativeGrant =
    reasoningMaximumRounds * ReasoningDiscussionCallsPerRound + 2 > ReasoningDiscussionCallLimit &&
    taskResources
      ? Math.min(taskResources.preferences.limits.maxCalls, DirectedDiscussionTotalLimit)
      : reasoningRunStepLimit;
  const reasoningTotalSteps = Math.min(
    run?.state === 'ACTIVE' ? remainingReasoningSteps(run) : cumulativeGrant,
    view.task.budgetUnit === 'modelCalls' ? view.budget.available : Infinity,
  );
  const reasoningRunTooShort =
    reasoningTotalSteps < minimumCalls
      ? `至少需要 ${minimumCalls} 次调用，当前授权剩余 ${reasoningTotalSteps} 次`
      : null;
  const reasoningTargetStale =
    reasoning.selection.target.kind === 'CANDIDATE' &&
    (!currentCandidate ||
      reasoning.selection.target.artifactHash !== candidate!.artifactHash ||
      reasoning.selection.target.turnId !== candidate!.turnId);
  const reasoningBlocked =
    !reasoning.pending &&
    (!message.trim() ||
      reasoningQuestionInvalid ||
      reasoningExecutionInvalid ||
      !!reasoningRunTooShort ||
      reasoningTargetStale ||
      !!primaryConnectionIssue ||
      !!pendingSubmission ||
      !reasoningPolicy.data ||
      reasoningPolicy.data.policy.mode === 'OFF' ||
      reasoning.pendingRecordInvalid ||
      !!reasoning.selectionError ||
      !!draftSaveError ||
      cancelled ||
      view.task.status === 'ACCEPTED' ||
      run?.state === 'PAUSED' ||
      run?.state === 'PAUSING');
  return {
    reasoningDraft,
    reasoningOwnsWork,
    reasoningQuestionInvalid,
    reasoningMaximumRounds,
    reasoningRunStepLimit,
    reasoningTotalSteps,
    reasoningExecutionInvalid,
    reasoningRunTooShort,
    reasoningTargetStale,
    reasoningBlocked,
  };
}
