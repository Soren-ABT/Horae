import type { StoredEvent } from '../shared/types.js';
import { IdentifierSchema } from '../../../../packages/contracts/src/protocol-primitives.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';

type TaskWindow = {
  view: { task: { id: string } };
  collaboration: { recentStages: ReadonlyArray<{ taskId: string }> } | null;
  turns: ReadonlyArray<
    Pick<UserTaskView['turns'][number], 'taskId' | 'collaboration' | 'responseArtifactHash'>
  >;
  totalTurns: number;
};

function planKey(payload: unknown) {
  if (!payload || typeof payload !== 'object' || !('detail' in payload)) return;
  const detail = payload.detail;
  if (!detail || typeof detail !== 'object' || !('planId' in detail)) return;
  const id = IdentifierSchema.safeParse(detail.planId);
  return id.success ? id.data : undefined;
}

// The task projection only carries recent turns. The run panel already owns
// the ordered task events, including old plans dereferenced at startup.
// No catalog, artifact or extra history request is needed for this decision.
export function reviewHistoryScope(
  task: TaskWindow,
  events: readonly Pick<StoredEvent, 'taskId' | 'type' | 'payload'>[],
) {
  const id = task.view.task.id;
  const recorded =
    task.collaboration?.recentStages.some((stage) => stage.taskId === id) ||
    task.turns.some(
      (turn) => turn.taskId === id && !!turn.collaboration && !!turn.responseArtifactHash,
    );
  if (!recorded && task.totalTurns <= task.turns.length) return null;
  const planIds = new Set<string>();
  for (const event of events) {
    if (
      event.taskId !== id ||
      !['UserCollaborationConfigured', 'UserCollaborationDisabled'].includes(event.type)
    )
      continue;
    const key = planKey(event.payload);
    if (key) planIds.add(key);
  }
  if (!recorded && !planIds.size) return null;
  return { taskId: id, plans: [...planIds], earlier: !recorded };
}
export type ReviewHistoryScope = NonNullable<ReturnType<typeof reviewHistoryScope>>;
