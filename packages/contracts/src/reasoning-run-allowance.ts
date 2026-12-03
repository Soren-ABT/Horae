import type { UserRunRecord } from './user-task-records.js';

/** Standalone discussions can carry an explicit cumulative grant across bounded segments. */
export function remainingReasoningSteps(run: UserRunRecord): number {
  const grant = run.reasoningAllowance;
  return (grant ? grant.totalSteps - grant.completedSteps : run.maxSteps) - run.stepsAllocated;
}

export function advanceReasoningSegment(run: UserRunRecord): boolean {
  const grant = run.reasoningAllowance;
  if (!grant || run.stepsAllocated !== run.maxSteps || remainingReasoningSteps(run) <= 0)
    return false;
  grant.completedSteps += run.stepsAllocated;
  run.stepsAllocated = 0;
  run.maxSteps = Math.min(grant.segmentSteps, grant.totalSteps - grant.completedSteps);
  return true;
}
