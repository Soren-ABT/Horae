import type { CollaborationSlot } from './collaboration.js';
import type { FrozenRolePool } from './model-resources.js';

/** A second connection or alias to the same advertised model does not add a second model. */
export function sameReasoningModel(a: CollaborationSlot, b: CollaborationSlot): boolean {
  return a.modelBinding.model.trim().toLowerCase() === b.modelBinding.model.trim().toLowerCase();
}

export function reasoningAlternatives(pool: FrozenRolePool, first: CollaborationSlot) {
  return pool.members
    .filter((member) => !sameReasoningModel(first, member.slot))
    .sort(
      (a, b) =>
        Number(b.modelEntryId === pool.defaultModelEntryId) -
        Number(a.modelEntryId === pool.defaultModelEntryId),
    );
}
