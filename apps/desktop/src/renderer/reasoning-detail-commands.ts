import type { UserReasoningView } from '../../../../packages/contracts/src/reasoning-assist.js';

export function createReasoningDetailCommands(
  data: UserReasoningView,
  status: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR',
  decision: 'INCLUDE' | 'RETAIN' | 'REJECT' | 'DEFER',
  reason: string,
  onMutate: (job: () => Promise<UserReasoningView>) => void,
) {
  const { unit } = data;
  const fence = {
    taskId: unit.taskId,
    workUnitId: unit.workUnitId,
    expectedRevision: unit.revision,
    expectedEpoch: unit.epoch,
  };
  const control = (action: 'PAUSE' | 'RESUME' | 'CANCEL') =>
    onMutate(() => window.horae.controlUserReasoning({ ...fence, action }));
  const checkCandidate = () =>
    onMutate(() =>
      window.horae.checkUserReasoning({
        ...fence,
        candidateTurnId: unit.candidate!.turnId,
        candidateArtifactHash: unit.candidate!.artifactHash,
        status,
        reason: reason.trim(),
      }),
    );
  const handoff = () =>
    onMutate(() =>
      window.horae.handoffUserReasoning({
        ...fence,
        consumerTaskId: unit.taskId,
        consumerScopeId: unit.consumer?.scopeId ?? 'root',
        reason: reason.trim(),
      }),
    );
  const adopt = () =>
    onMutate(() =>
      window.horae.adoptUserReasoning({
        taskId: unit.taskId,
        handoffId: data.handoffs.filter((item) => item.freshness === 'CURRENT').at(-1)!.id,
        expectedRevision: data.view.task.revision,
        decision,
        reason: reason.trim(),
      }),
    );
  return { control, checkCandidate, handoff, adopt };
}
