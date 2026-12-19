import type { UserWorkspaceController } from './user-workspace.js';
import { workspaceReasoningExecution } from './reasoning-draft.js';
type Ports = Pick<
  UserWorkspaceController,
  | 'attachments'
  | 'reasoningBlocked'
  | 'reasoning'
  | 'isPending'
  | 'openPanel'
  | 'view'
  | 'run'
  | 'message'
  | 'reasoningMaximumRounds'
  | 'reasoningRunStepLimit'
  | 'reasoningTotalSteps'
>;
export function createWorkspaceReasoningAction({
  attachments,
  reasoningBlocked,
  reasoning,
  isPending,
  openPanel,
  view,
  run,
  message,
  reasoningMaximumRounds,
  reasoningRunStepLimit,
  reasoningTotalSteps,
}: Ports): () => void {
  const startReasoning = () => {
    if (
      attachments.hasItems ||
      reasoningBlocked ||
      reasoning.rejectedCode ||
      isPending('reasoning-start')
    )
      return;
    openPanel('reasoning');
    reasoning.submit(
      reasoning.pending ?? {
        taskId: view.task.id,
        workUnitId: crypto.randomUUID(),
        expectedRevision: view.task.revision,
        expectedRunId: run?.id ?? null,
        expectedOwnerEpoch: view.task.ownerEpoch,
        question: message.trim(),
        target: reasoning.selection.target,
        ...(reasoning.selection.consumer ? { consumer: reasoning.selection.consumer } : {}),
        ...workspaceReasoningExecution(
          reasoning.selection,
          reasoningMaximumRounds,
          reasoningTotalSteps,
        ),
        ...(!run || run.state === 'STOPPED'
          ? {
              runPolicy: {
                maxSteps: reasoningRunStepLimit,
                ...(reasoningTotalSteps > reasoningRunStepLimit
                  ? { totalSteps: reasoningTotalSteps }
                  : {}),
              },
            }
          : {}),
      },
    );
  };
  return startReasoning;
}
