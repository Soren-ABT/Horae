import { HoraeError } from '../../contracts/src/index.js';
import {
  CreateAndStartUserTaskInputSchema,
  UserOpenRefusalSchema,
  type UserOpenRefusal,
} from '../../contracts/src/user-open.js';
import { DomainModeSchema } from '../../contracts/src/modes.js';
import type { FrozenPresetSlot } from '../../contracts/src/navigation.js';
import type { NavigationAuthority } from './navigation-state.js';
import type { Engine, TaskView } from './engine.js';
import type { ApprovalAuthority } from './approval-state.js';
import type { Store } from '../../storage/src/index.js';

/** The outer control transaction seals a refusal after this savepoint rolls back partial state. */
export function decideUserTaskOpen(
  store: Store,
  engine: Engine,
  navigation: NavigationAuthority,
  raw: unknown,
  approvals: ApprovalAuthority,
): { view: TaskView; runId: string } | UserOpenRefusal {
  const input = CreateAndStartUserTaskInputSchema.parse(raw);
  try {
    return store.transaction(() => createAndStartUserTask(engine, navigation, input, approvals));
  } catch (error) {
    const code = error instanceof HoraeError ? error.code : null;
    const refusal = UserOpenRefusalSchema.safeParse({
      kind: 'user-open-refusal',
      requestId: input.requestId,
      taskId: input.taskId,
      code,
      createdAt: Date.now(),
    });
    if (!refusal.success) throw error;
    return refusal.data;
  }
}

function modelInput(slot: FrozenPresetSlot) {
  return {
    connectionId: slot.modelBinding.connectionId,
    connectionRevision: slot.modelBinding.connectionRevision,
    priceProfile: slot.priceProfile,
    maxOutputTokens: slot.maxOutputTokens,
  };
}

/** Must run inside the worker's control-receipt transaction. No network or host-path access. */
export function createAndStartUserTask(
  engine: Engine,
  navigation: NavigationAuthority,
  raw: unknown,
  approvals: ApprovalAuthority,
): { view: TaskView; runId: string } {
  const input = CreateAndStartUserTaskInputSchema.parse(raw);
  const preset = navigation.resolvePreset({
    presetId: input.presetId,
    revision: input.presetRevision,
  });
  if (preset.purpose === 'REASONING')
    throw new HoraeError(
      'REASONING_PRESET_NOT_ROOT',
      'Choose a task preset for the main conversation.',
    );
  if (!navigation.list({ includeArchived: true }).presets.some((item) => item.id === preset.id))
    throw new HoraeError('RUN_PRESET_DELETED', 'Choose an active run preset for a new chat.');
  if (preset.mode === 'reasoning' && input.mode === undefined)
    throw new HoraeError(
      'LEGACY_MODE_REQUIRES_DOMAIN',
      'This historical reasoning preset requires an explicit research, coding or general domain for a new chat. Choose a domain or save a new preset version.',
    );
  const mode = DomainModeSchema.parse(input.mode ?? preset.mode);
  const project = input.projectId
    ? navigation
        .list({ includeArchived: true })
        .projects.find((item) => item.id === input.projectId && !item.deletedAt)
    : null;
  if (input.projectId && !project)
    throw new HoraeError('PROJECT_NOT_FOUND', 'Choose a current project.');
  if (project && input.projectRevision !== undefined && project.revision !== input.projectRevision)
    throw new HoraeError(
      'PROJECT_VERSION_CONFLICT',
      'The selected project changed before submission. Verify the original request receipt, then choose the current project version for a new submission.',
    );
  const snapshotId = project?.roots.find((root) => root.id === project.primaryRootId)?.snapshotId;
  let view = engine.userCreate(input.taskId, {
    ...modelInput(preset.primary),
    budgetMicroUsd: preset.budgetMicroUsd,
    mode,
    goal: input.goal,
    ...(input.hardConstraints ? { hardConstraints: input.hardConstraints } : {}),
    ...(snapshotId ? { projectSnapshotId: snapshotId } : {}),
  });
  approvals.ensure(input.taskId, preset.approvalMode ?? 'ASK');
  if (input.attachments) view = engine.userAttachRoot(input.taskId, input.attachments);
  if (
    'permissions' in preset &&
    (preset.permissions as { workspaceEdits: boolean }).workspaceEdits
  ) {
    if (!snapshotId)
      throw new HoraeError(
        'PROJECT_SNAPSHOT_REQUIRED',
        'This preset requires an imported project snapshot.',
      );
    view = engine.userEnableWorkspace({
      taskId: input.taskId,
      expectedRevision: view.task.revision,
    });
  }
  const collaboration = preset.collaboration;
  if (collaboration.kind === 'PAIRED')
    view = engine.userCollaborationConfigure({
      taskId: input.taskId,
      expectedRevision: view.task.revision,
      reviewer: modelInput(collaboration.reviewer),
      rounds: collaboration.rounds,
      reason: 'User selected this immutable run preset for the new chat.',
    });
  else if (collaboration.kind === 'DELEGATED' || collaboration.kind === 'ULTRA')
    view = engine.userClusterConfigure({
      ...collaboration.cluster,
      taskId: input.taskId,
      expectedRevision: view.task.revision,
      strategy: collaboration.kind,
      roles: collaboration.cluster.roles.map(({ slot, ...role }) => ({
        ...role,
        model: modelInput(slot),
      })),
      reason: 'User selected this immutable run preset for the new chat.',
    });
  view = engine.userStart({
    taskId: input.taskId,
    expectedRevision: view.task.revision,
    maxSteps: preset.maxSteps,
  });
  navigation.attachTask(input.taskId, {
    ...(input.projectId ? { projectId: input.projectId } : {}),
    presetId: preset.id,
    presetRevision: preset.revision,
  });
  const runId = engine.userGet({ taskId: input.taskId, limit: 1 })?.run?.id;
  if (!runId)
    throw new HoraeError(
      'RUN_NOT_FOUND',
      'Atomic chat creation did not produce a run authorization.',
    );
  return { view, runId };
}
