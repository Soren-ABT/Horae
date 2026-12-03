import type { ContextJob, ContextNextResult } from '../../contracts/src/context-management.js';
import type { KernelClient } from './index.js';
import { executePreparedModelTurn, type ModelExecutionOptions } from './model-runner.js';
import { renderFrozenPdfPage } from '../../documents/src/broker.js';

/** Executes actor-issued management operations without allocating solving turns. */
export async function runContextManagement(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  jobId: string,
  options: ModelExecutionOptions,
): Promise<boolean> {
  // The actor bounds manager calls, reads and auxiliary operations by the task ledger.
  for (;;) {
    const view = await client.view(taskId);
    const input = { taskId, jobId, ownerEpoch: view.task.ownerEpoch };
    if (options.signal?.aborted) {
      await client.request('context.fail', { ...input, reason: 'MANAGEMENT_INTERRUPTED' });
      return false;
    }
    const next = await client.request<ContextNextResult>('context.next', input);
    if (next.render) {
      try {
        const rendered = await (options.renderPdfPage ?? renderFrozenPdfPage)(
          dataDir,
          next.render.originalHash,
          next.render.originalSize,
          next.render.pageIndex,
          options.signal ? { signal: options.signal } : {},
        );
        const current = await client.view(taskId);
        await client.request('context.rendered', {
          taskId,
          jobId,
          ownerEpoch: current.task.ownerEpoch,
          result: {
            renderId: next.render.id,
            originalHash: rendered.originalHash,
            pageIndex: rendered.pageIndex,
            pageCount: rendered.pageCount,
            renderProfileHash: rendered.renderProfileHash,
            image: {
              artifactHash: rendered.image.artifactHash,
              width: rendered.image.width,
              height: rendered.image.height,
            },
          },
        });
        continue;
      } catch (error) {
        const current = await client.view(taskId);
        await client.request('context.fail', {
          taskId,
          jobId,
          ownerEpoch: current.task.ownerEpoch,
          reason: error instanceof Error ? error.message.slice(0, 512) : 'PDF_RENDER_FAILED',
        });
        return false;
      }
    }
    if (['PUBLISHED', 'NO_CHANGE', 'FALLBACK'].includes(next.job.state)) return true;
    if (['STALE', 'CANCELLED', 'RECOVERY_REQUIRED'].includes(next.job.state)) return false;
    if (!next.execution) {
      if (next.job.state === 'MODEL_READY') continue;
      return false;
    }
    try {
      await executePreparedModelTurn(client, dataDir, next.execution, {
        ...options,
        cancelTaskOnAbort: false,
      });
    } catch (error) {
      const current = await client.view(taskId);
      const reason =
        error && typeof error === 'object' && 'code' in error
          ? String(error.code)
          : 'MANAGEMENT_EXECUTOR_ERROR';
      const job = await client.request<ContextJob>('context.fail', {
        taskId,
        jobId,
        ownerEpoch: current.task.ownerEpoch,
        reason,
      });
      return job.state === 'FALLBACK';
    }
    const current = await client.view(taskId);
    await client.request('context.observe', { taskId, jobId, ownerEpoch: current.task.ownerEpoch });
  }
}
