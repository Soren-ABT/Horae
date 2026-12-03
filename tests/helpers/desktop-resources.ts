import { createHash, randomUUID } from 'node:crypto';
import type { KernelClient, TaskView } from '../../packages/kernel/src/index.js';
import type { DesktopService } from '../../packages/control/src/service.js';
import { canonicalJson } from '../../packages/contracts/src/index.js';
import type {
  ModelResourceCatalog,
  ResourceRole,
} from '../../packages/contracts/src/model-resources.js';

/** Restore a historical task at the trusted actor boundary; never reopen a retired desktop writer. */
export async function seedHistoricalTask(
  client: Pick<KernelClient, 'request'>,
  input: unknown,
  id = randomUUID(),
): Promise<TaskView> {
  const taskId = 'history-' + createHash('sha256').update(id).digest('hex').slice(0, 24);
  const hash = createHash('sha256')
    .update(canonicalJson({ fixture: 'historical-task', taskId, input }))
    .digest('hex');
  return (
    await client.request<{ result: TaskView }>('control.userCreate', { id, hash, taskId, input })
  ).result;
}

/** Local fixture resource setup. Credentials below are explicit offline test values. */
export async function seedResourcePool(
  service: Pick<DesktopService, 'handle'>,
  input: {
    id: string;
    model: string;
    provider?: 'openai' | 'anthropic' | 'google';
    endpoint?: string;
    roles?: ResourceRole[];
    nativeTools?: boolean;
    maxOutputTokens?: number;
    maxSteps?: number;
    maxCalls?: number;
  },
) {
  const provider = input.provider ?? 'openai';
  const endpoint =
    input.endpoint ??
    {
      openai: 'https://api.openai.com/v1',
      anthropic: 'https://api.anthropic.com',
      google: 'https://generativelanguage.googleapis.com',
    }[provider];
  await service.handle('desktop.saveApiConnection', {
    id: input.id,
    label: input.id,
    provider,
    endpoint,
    apiKey: 'OFFLINE-NO-PAID-REQUEST',
  });
  let catalog = (await service.handle('desktop.saveModelEntry', {
    id: input.id + '-model',
    apiConnectionId: input.id,
    model: input.model,
    label: input.model,
    maxOutputTokens: input.maxOutputTokens ?? 1000,
    ...(input.nativeTools === undefined
      ? {}
      : { capabilities: { nativeTools: input.nativeTools } }),
  })) as ModelResourceCatalog;
  for (const role of input.roles ?? ['LARGE_EXECUTOR']) {
    const pool = catalog.pools.find((p) => p.role === role)!;
    catalog = (await service.handle('desktop.saveRolePool', {
      role,
      expectedRevision: pool.revision,
      members: [{ modelEntryId: input.id + '-model' }],
      defaultModelEntryId: input.id + '-model',
      strategy: 'FIXED',
    })) as ModelResourceCatalog;
  }
  const { revision, ...preferences } = catalog.preferences;
  return (await service.handle('desktop.saveResourcePreferences', {
    ...preferences,
    expectedRevision: revision,
    strategy: 'SINGLE',
    autoReasoning: false,
    limits: {
      ...preferences.limits,
      maxSteps: input.maxSteps ?? 1,
      maxCalls: input.maxCalls ?? 100,
    },
  })) as ModelResourceCatalog;
}
