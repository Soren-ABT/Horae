import { HoraeError } from '../../contracts/src/index.js';
import {
  PluginHookResultSchema,
  type LifecycleEvent,
} from '../../contracts/src/lifecycle-hooks.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { ClaimedPluginHook } from '../../kernel/src/lifecycle-hooks.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import { executeExtension } from './extension-sandbox.js';

export async function runLifecycleHooks(
  client: Pick<KernelClient, 'request'>,
  artifacts: Pick<ArtifactStore, 'read'>,
  event: LifecycleEvent,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  const jobs = await client
    .request<ClaimedPluginHook[]>('extensions.claimHooks', event)
    .catch(() => []);
  await Promise.allSettled(
    jobs.map(async (job) => {
      const result = await executeExtension(artifacts, job, job.input, {
        timeoutMs: 5_000,
        ...(signal ? { signal } : {}),
      })
        .then((value) => ({ status: 'SUCCEEDED', output: PluginHookResultSchema.parse(value) }))
        .catch((error: unknown) => ({
          status:
            error instanceof HoraeError && error.code === 'PLUGIN_TIMED_OUT'
              ? 'TIMED_OUT'
              : 'FAILED',
        }));
      await client.request('extensions.settleHook', { id: job.id, result });
    }),
  );
}
