import type { TaskView } from '../../contracts/src/task-view.js';
import type { UserTaskView } from '../../contracts/src/user-task.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { ExecutionBackend } from '../../kernel/src/execution-runner.js';
import { reconcileFixture } from '../../kernel/src/fixture-runner.js';
import { reconcileModelTask } from '../../kernel/src/model-runner.js';
import { reconcileUserTask } from '../../kernel/src/user-runner.js';

type SubsystemResult = { ok: true } | { ok: false; error: unknown };

export function observeSubsystem(work: Promise<unknown>): Promise<SubsystemResult> {
  return work.then(
    () => ({ ok: true }),
    (error: unknown) => ({ ok: false, error }),
  );
}

export function confirmShutdown(
  unresolved: string[],
  pdf: SubsystemResult,
  attachments: SubsystemResult,
): void {
  const reasons: string[] = [];
  if (unresolved.length) reasons.push('unresolved operation identities ' + unresolved.join(','));
  if (!pdf.ok)
    reasons.push(
      pdf.error instanceof Error ? pdf.error.message : 'PDF process exit is unconfirmed',
    );
  if (!attachments.ok)
    reasons.push(
      attachments.error instanceof Error
        ? attachments.error.message
        : 'Attachment preparation exit is unconfirmed',
    );
  if (reasons.length) throw new Error('STOP_UNCONFIRMED: ' + reasons.join('; '));
}

export async function waitForShutdown<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('STOP_UNCONFIRMED: shutdown deadline exceeded')),
          10_000,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export interface StopReport {
  stopped: true;
  taskIds: string[];
}
type ChatStop = { runId: string | null; ownerEpoch: number };
export interface StopState {
  tasks: Array<{
    id: string;
    status: TaskView['task']['status'];
    idleUserChat?: true;
    chat?: ChatStop;
  }>;
  unresolvedOperationIds: string[];
}

export async function stopInventory(
  inventory: StopState,
  preserved: Set<string>,
  actions: {
    suspend(id: string): void;
    stopChat(id: string, chat: ChatStop): Promise<void>;
    cancel(id: string): Promise<unknown>;
    abortCancelled(id: string): Promise<void>;
  },
) {
  const ids: string[] = [];
  for (const task of inventory.tasks) {
    if (task.status === 'ACCEPTED' || task.idleUserChat) continue;
    ids.push(task.id);
    if (task.status === 'CANCELLED') await actions.abortCancelled(task.id);
    else if (preserved.has(task.id)) actions.suspend(task.id);
    else if (task.chat) await actions.stopChat(task.id, task.chat);
    else await actions.cancel(task.id);
  }
  return ids;
}

export async function reconcileShutdownOperations(
  client: KernelClient,
  dataDir: string,
  taskIds: string[],
  executionBackend: ExecutionBackend,
): Promise<void> {
  for (const taskId of taskIds) {
    try {
      const view = await client.view(taskId);
      if (view.task.modelBinding.provider === 'mock')
        await reconcileFixture(client, dataDir, taskId);
      else if (await client.request<UserTaskView | null>('control.userTask', { taskId }))
        await reconcileUserTask(client, dataDir, taskId, { executionBackend });
      else
        for (const operation of view.operations.filter(
          (op) =>
            op.capability === 'model.generate' && ['DISPATCHED', 'UNKNOWN'].includes(op.status),
        ))
          await reconcileModelTask(client, dataDir, taskId, operation.id);
    } catch {
      // The caller checks the durable inventory for unresolved effects after reconciliation.
    }
  }
}
