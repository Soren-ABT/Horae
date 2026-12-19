import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import type { StartUserReasoningInput } from '../../contracts/src/reasoning-assist.js';
import type { UserTaskRoot, UserTaskState } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { ReasoningHost } from './reasoning-state.js';

function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

export function prepareReasoningStart(
  store: Store,
  artifacts: ArtifactStore,
  host: ReasoningHost,
  t: Task,
  i: StartUserReasoningInput,
  root: UserTaskRoot,
  state: UserTaskState,
  resourceTask: boolean,
  automatic?: { slot?: CollaborationSlot },
) {
  let targetContent: string | null = null;
  if (i.target.kind === 'MESSAGE') {
    const m = store.getRecord<{ taskId: string; artifactHash: string; role: string }>(
      'user-message',
      i.target.messageId,
    );
    if (!m || m.taskId !== t.id || m.artifactHash !== i.target.artifactHash || m.role !== 'user')
      fail('REASONING_TARGET_INVALID', 'Target must be an explicitly registered user message');
    targetContent = artifacts.read(m.artifactHash).toString('utf8');
  } else if (i.target.kind === 'CANDIDATE') {
    if (
      !state.candidate ||
      state.candidate.turnId !== i.target.turnId ||
      state.candidate.artifactHash !== i.target.artifactHash
    )
      fail('REASONING_TARGET_INVALID', 'Target is not the current root candidate');
    targetContent = artifacts.read(i.target.artifactHash).toString('utf8');
  }
  const bilateral = i.execution?.kind === 'BILATERAL_DIALOGUE' ? i.execution : undefined;
  if (
    automatic &&
    (i.execution?.kind === 'SEQUENTIAL_REVIEW' ||
      (i.execution?.kind === 'SINGLE' && i.execution.model))
  )
    fail('AUTO_SINGLE_ONLY', 'Automatic policy uses the existing root model only');
  const freeze = (raw: unknown, role?: 'SOLVER' | 'CRITIC' | 'SYNTHESIS') => {
    const poolSelection = raw && typeof raw === 'object' && 'modelEntryId' in raw ? raw : null;
    if (resourceTask && !poolSelection)
      fail('REASONING_POOL_REQUIRED', 'Resource reasoning stages select only frozen pool members');
    if (!resourceTask && poolSelection)
      fail('RESOURCE_TASK_REQUIRED', 'Pool selections require a resource task snapshot');
    const selected = resourceTask
      ? host.poolSlot?.(
          t.id,
          i.consumer?.scopeId ?? 'root',
          `${i.workUnitId}:${role ?? 'SINGLE'}`,
          String(poolSelection!.modelEntryId),
        )
      : host.freezeSlot(raw);
    if (!selected)
      fail('REASONING_POOL_EMPTY', 'Configure a reasoning member in the task snapshot');
    if (selected.priceProfile.unit !== t.budgetUnit)
      fail('BUDGET_UNIT_MISMATCH', 'Local reasoning must use the root task accounting unit');
    return selected;
  };
  if (resourceTask && i.execution?.kind === 'SINGLE' && i.execution.model)
    fail('REASONING_POOL_REQUIRED', 'Resource tasks select a frozen reasoning pool member');
  // A saved sequential preset now runs its solver once. Existing selection and pool checks still apply.
  const legacySolver =
    i.execution?.kind === 'SEQUENTIAL_REVIEW' ? freeze(i.execution.solver, 'SOLVER') : undefined;
  // Use the first actual seat as the unit binding, avoiding an unused third pool route.
  const firstSeat = bilateral?.a ?? bilateral?.b;
  const routeId = bilateral
    ? `${i.workUnitId}:${!bilateral.a && bilateral.b ? 'B' : 'A'}`
    : i.workUnitId;
  const selectedId =
    firstSeat && 'modelEntryId' in firstSeat ? firstSeat.modelEntryId : i.modelEntryId;
  const poolSlot =
    !automatic && resourceTask && !legacySolver
      ? host.poolSlot?.(t.id, i.consumer?.scopeId ?? 'root', routeId, selectedId)
      : null;
  if (!automatic && resourceTask && !legacySolver && !poolSlot)
    fail('REASONING_POOL_EMPTY', 'Configure a reasoning model in the task resource snapshot');
  const slot =
    automatic?.slot ??
    legacySolver ??
    poolSlot ??
    (i.execution?.kind === 'SINGLE' && i.execution.model
      ? freeze(i.execution.model)
      : {
          modelBinding: root.modelBinding,
          priceProfile: root.priceProfile,
          maxOutputTokens: root.maxOutputTokens,
        });
  if (slot.priceProfile.unit !== t.budgetUnit)
    fail('BUDGET_UNIT_MISMATCH', 'Local reasoning must use the task accounting unit');

  return { targetContent, bilateral, slot, freeze };
}

export function rootReasoningConsumer(
  task: Task,
  root: UserTaskRoot,
  workspaceRevision: string | null,
) {
  return {
    consumer: {
      scopeId: 'root',
      epoch: task.ownerEpoch,
      premiseVersion: createHash('sha256')
        .update(
          canonicalJson({
            inputVersion: task.inputVersion,
            contractVersion: task.contractVersion,
            authorizationVersion: task.authorizationVersion,
            ownerEpoch: task.ownerEpoch,
            workspace: workspaceRevision,
            modelBinding: root.modelBinding,
          }),
        )
        .digest('hex'),
    },
    slot: {
      modelBinding: root.modelBinding,
      priceProfile: root.priceProfile,
      maxOutputTokens: root.maxOutputTokens,
    },
    active: !['ACCEPTED', 'CANCELLED'].includes(task.status),
  };
}
