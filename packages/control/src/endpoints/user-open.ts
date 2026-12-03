import { randomUUID } from 'node:crypto';
import {
  UserOpenReplayInputSchema,
  UserOpenRefusalSchema,
} from '../../../contracts/src/user-open.js';
import { HoraeError } from '../../../contracts/src/index.js';
import { KernelClient, type TaskView } from '../../../kernel/src/index.js';
import { CreateUserTaskInputSchema } from '../../../contracts/src/user-task.js';
import { CredentialVault } from '../vault.js';
import { CreateAndStartResourceTaskInputSchema } from '../../../contracts/src/user-open.js';
import type { Identity, Applied, Receipt } from '../endpoint-types.js';
import { ImportSessionArchiveSchema } from '../../../contracts/src/session-archive.js';
import { SessionBundleImportSourceSchema } from '../../../contracts/src/session-bundle.js';
export interface UserOpenPorts {
  invoke: (method: string, raw: unknown, mutationId: string) => Promise<unknown>;
  receipt: (identity: Identity) => Promise<Receipt>;
  identity: (method: string, raw: unknown, id: string) => Identity;
  openedUserTask: (raw: unknown) => { view: TaskView; runId: string };
  scheduleUserTask: (
    authorized: TaskView,
    modelExecutionAllowed?: boolean,
    authorizedRunId?: string,
  ) => void;
  changed: () => void;
  background: boolean;
  vault: CredentialVault;
  client: Pick<KernelClient, 'request'>;
}
async function handleAttemptCreateAndStartResourceTask(
  ports: UserOpenPorts,
  raw: unknown,
  _identity: Identity | undefined,
  mutationId: string,
): Promise<unknown> {
  const input = CreateAndStartResourceTaskInputSchema.parse(raw);
  let failure: unknown;
  try {
    await ports.invoke('desktop.createAndStartResourceTask', raw, mutationId);
  } catch (error) {
    failure = error;
  }
  const decision = await ports.receipt(
    ports.identity('desktop.createAndStartResourceTask', raw, input.requestId),
  );
  if (!decision.found)
    throw (
      failure ??
      new HoraeError('USER_OPEN_RECEIPT_UNAVAILABLE', 'The first-send receipt is unavailable.')
    );
  const refusal = UserOpenRefusalSchema.safeParse(decision.result);
  if (refusal.success)
    return {
      outcome: refusal.data.code.startsWith('PROJECT_')
        ? 'PROJECT_REJECTED'
        : refusal.data.code.startsWith('ATTACHMENT_')
          ? 'ATTACHMENT_REJECTED'
          : 'RESOURCE_REJECTED',
      requestId: input.requestId,
      taskId: input.taskId,
      code: refusal.data.code,
      proof: 'DURABLE_REFUSAL',
    };
  const opened = ports.openedUserTask(decision.result);
  if (failure !== undefined) {
    ports.scheduleUserTask(opened.view, true, opened.runId);
    ports.changed();
  }
  return { outcome: 'OPENED', ...opened };
}
async function handleCreateAndStartResourceTask(
  ports: UserOpenPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = CreateAndStartResourceTaskInputSchema.parse(raw);
  if (!ports.background) throw new Error('NATIVE_MODEL_BOUNDARY_REQUIRED');
  if (!(await ports.vault.available())) throw new Error('CREDENTIAL_PROTECTION_UNAVAILABLE');
  const result = await ports.client.request<Applied<unknown>>('control.resourceTaskOpen', {
    ...identity!,
    input,
  });
  const opened = ports.openedUserTask(result.result);
  ports.scheduleUserTask(opened.view, true, opened.runId);
  ports.changed();
  return opened.view;
}
async function handleAttemptCreateAndStartUserTask(
  ports: UserOpenPorts,
  raw: unknown,
  _identity: Identity | undefined,
  mutationId: string,
): Promise<unknown> {
  const input = UserOpenReplayInputSchema.parse(raw);
  try {
    const view = await ports.invoke('desktop.createAndStartUserTask', raw, mutationId);
    return { outcome: 'OPENED', view };
  } catch (error) {
    // An actor failure, timeout or missing ACK does not establish non-commit.
    // Only a terminal decision stored under this exact original hash unlocks editing.
    const decision = await ports.receipt(
      ports.identity('desktop.createAndStartUserTask', raw, input.requestId),
    );
    if (!decision.found) throw error;
    const refusal = UserOpenRefusalSchema.safeParse(decision.result);
    if (refusal.success) {
      if (refusal.data.requestId !== input.requestId || refusal.data.taskId !== input.taskId)
        throw new HoraeError(
          'USER_OPEN_DECISION_MISMATCH',
          'First-send decision identity differs.',
        );
      return {
        outcome: refusal.data.code.startsWith('PROJECT_')
          ? 'PROJECT_REJECTED'
          : refusal.data.code.startsWith('ATTACHMENT_') ||
              refusal.data.code === 'REASONING_PRESET_NOT_ROOT'
            ? 'ATTACHMENT_REJECTED'
            : 'RESOURCE_REJECTED',
        requestId: input.requestId,
        taskId: input.taskId,
        code: refusal.data.code,
        proof: 'DURABLE_REFUSAL',
      };
    }
    const opened = ports.openedUserTask(decision.result);
    ports.scheduleUserTask(opened.view, true, opened.runId);
    ports.changed();
    return { outcome: 'OPENED', view: opened.view };
  }
}
async function handleCreateAndStartUserTask(
  ports: UserOpenPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = UserOpenReplayInputSchema.parse(raw);
  const result = await ports.client.request<Applied<{ view: TaskView; runId: string }>>(
    'control.userOpen',
    {
      ...identity!,
      legacyReadOnly: true,
      input,
    },
  );
  return ports.openedUserTask(result.result).view;
}
async function handleCreateUserTask(
  ports: UserOpenPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = CreateUserTaskInputSchema.parse(raw);
  const result = await ports.client.request<Applied<TaskView>>('control.userCreate', {
    ...identity!,
    legacyReadOnly: true,
    input,
    taskId: randomUUID(),
  });
  ports.changed();
  return result.result;
}
export const UserOpenEndpoints = {
  'desktop.importSessionBundle': async (
    ports: UserOpenPorts,
    raw: unknown,
    identity?: Identity,
  ) => {
    const input = SessionBundleImportSourceSchema.parse(raw);
    const { result } = await ports.client.request<Applied<TaskView>>(
      'control.importSessionBundle',
      { ...identity!, input },
    );
    ports.changed();
    return result;
  },
  'desktop.importSessionArchive': async (
    ports: UserOpenPorts,
    raw: unknown,
    identity?: Identity,
  ) => {
    const input = ImportSessionArchiveSchema.parse(raw);
    const { result } = await ports.client.request<Applied<TaskView>>(
      'control.importSessionArchive',
      { ...identity!, input },
    );
    ports.changed();
    return result;
  },
  'desktop.attemptCreateAndStartResourceTask': handleAttemptCreateAndStartResourceTask,
  'desktop.createAndStartResourceTask': handleCreateAndStartResourceTask,
  'desktop.attemptCreateAndStartUserTask': handleAttemptCreateAndStartUserTask,
  'desktop.createAndStartUserTask': handleCreateAndStartUserTask,
  'desktop.createUserTask': handleCreateUserTask,
};
