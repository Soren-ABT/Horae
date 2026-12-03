import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import type { ConnectionRecord } from '../../contracts/src/connections.js';
import { hasModelCredentials } from '../../contracts/src/model-backend.js';
import type { TaskResourceSnapshot } from '../../contracts/src/model-resources.js';
import type {
  StartUserReasoningInput,
  UserReasoningView,
} from '../../contracts/src/reasoning-assist.js';
import type { UserTaskView } from '../../contracts/src/user-task.js';
import type { ConnectionConfig } from '../../providers/src/types.js';

interface PreflightPorts {
  snapshot: (taskId: string) => Promise<TaskResourceSnapshot | null>;
  connection: (connectionId: string) => Promise<ConnectionRecord | undefined>;
  matchingConnection: (
    config: Pick<ConnectionConfig, 'id' | 'revision' | 'provider' | 'model' | 'baseUrl'>,
  ) => Promise<ConnectionRecord>;
  credential: (ref: string) => Promise<unknown>;
}

export async function preflightReasoningModels(
  ports: PreflightPorts,
  current: UserTaskView,
  start?: StartUserReasoningInput,
  existing?: UserReasoningView,
): Promise<void> {
  const execution = start?.execution;
  if (execution?.kind === 'BILATERAL_DIALOGUE') {
    const snapshot = await ports.snapshot(current.view.task.id);
    const pool = snapshot?.pools.find((item) => item.role === 'REASONING');
    if (execution.verification) throw new Error('REASONING_DIALOGUE_INVALID');
    await preflightReasoningBinding(ports, current.root.modelBinding);
    const seats = [execution.a, execution.b];
    for (const seat of seats) {
      if (!seat) continue;
      if ('modelEntryId' in seat) {
        const selected = pool?.members.find((member) => member.modelEntryId === seat.modelEntryId);
        if (!selected)
          throw new Error(snapshot ? 'REASONING_POOL_REQUIRED' : 'RESOURCE_TASK_REQUIRED');
        await preflightReasoningBinding(ports, selected.slot.modelBinding);
      } else {
        if (snapshot) throw new Error('REASONING_POOL_REQUIRED');
        await preflightInlineReasoningModel(ports, seat);
      }
    }
    return;
  }
  if (existing?.unit.dialogue) {
    if (existing.unit.dialogue.directed)
      await preflightReasoningBinding(ports, current.root.modelBinding);
    const slots = Object.values(existing.unit.dialogue.slots);
    if (existing.unit.dialogue.verification) slots.push(existing.unit.dialogue.verification.slot);
    for (const { modelBinding } of slots) await preflightReasoningBinding(ports, modelBinding);
    return;
  }
  if (execution?.kind === 'SEQUENTIAL_REVIEW') {
    const recipients = [execution.solver, execution.critic];
    if (!('reuse' in execution.synthesis)) recipients.push(execution.synthesis);
    for (const recipient of recipients) {
      // Pool membership, frozen parameters and selected stage slots are admitted
      // atomically by the actor; the broker rechecks each issued binding.
      if ('modelEntryId' in recipient) continue;
      await preflightInlineReasoningModel(ports, recipient);
    }
    return;
  }
  const plan = existing?.unit.executionPlan;
  const bindings = plan
    ? [plan.solver.modelBinding, plan.critic.modelBinding, plan.synthesis.modelBinding]
    : [
        existing?.unit.slot.modelBinding ??
          current.collaboration?.primary.modelBinding ??
          current.root.modelBinding,
      ];
  for (const binding of bindings) await preflightReasoningBinding(ports, binding);
}
async function preflightInlineReasoningModel(
  ports: PreflightPorts,
  selection: {
    connectionId: string;
    connectionRevision: number;
    priceProfile: CollaborationSlot['priceProfile'];
  },
): Promise<void> {
  const connection = await ports.connection(selection.connectionId);
  if (!connection || connection.deleted || connection.revision !== selection.connectionRevision)
    throw new Error('CONFIG_CHANGED');
  if (
    connection.provider !== selection.priceProfile.provider ||
    connection.model !== selection.priceProfile.model
  )
    throw new Error('PROFILE_MISMATCH');
  if (!hasModelCredentials(connection)) throw new Error('CREDENTIAL_UNAVAILABLE');
  if (connection.credentialRef) await ports.credential(connection.credentialRef);
}
async function preflightReasoningBinding(
  ports: PreflightPorts,
  binding: CollaborationSlot['modelBinding'],
): Promise<void> {
  const connection = await ports.matchingConnection({
    id: binding.connectionId,
    revision: binding.connectionRevision,
    provider: binding.provider,
    model: binding.model,
    baseUrl: binding.endpoint,
  });
  if (connection.credentialRef) await ports.credential(connection.credentialRef);
}
