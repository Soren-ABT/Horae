import { randomUUID } from 'node:crypto';
import type { SubagentRecord } from '../../contracts/src/subagent.js';
import type { UserTaskView } from '../../contracts/src/user-task.js';
import type { ModelExecutionOptions } from './model-runner.js';
import type { KernelClient } from './index.js';
import { runUserTask } from './user-runner.js';

/** Executes the already admitted child. No local budget, tool grants or task creation. */
export async function runSubagent(
  client: KernelClient,
  dataDir: string,
  record: SubagentRecord,
  options: ModelExecutionOptions,
): Promise<void> {
  if (record.settledAt || record.state !== 'RUNNING') return;
  const abort = new AbortController();
  const stop = () => abort.abort();
  options.signal?.addEventListener('abort', stop, { once: true });
  if (options.signal?.aborted) abort.abort();
  const timer = setTimeout(stop, Math.max(0, Date.parse(record.deadline) - Date.now()));
  let checking = false;
  const poll = setInterval(() => {
    if (checking) return;
    checking = true;
    void client
      .request<{ current: boolean }>('subagent.current', {
        taskId: record.taskId,
        subagentId: record.id,
      })
      .then((view) => {
        if (!view.current) abort.abort();
      })
      .catch(stop)
      .finally(() => {
        checking = false;
      });
  }, 50);
  let failed = false;
  try {
    const child = await client.request<UserTaskView>('control.userTask', {
      taskId: record.childTaskId,
    });
    await runUserTask(client, dataDir, record.childTaskId, child.run!.id, {
      credential: options.credential,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.requestTimeoutMs ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
      ...(options.renderPdfPage ? { renderPdfPage: options.renderPdfPage } : {}),
      expectedInputVersion: child.view.task.inputVersion,
      expectedContractVersion: child.view.task.contractVersion,
      signal: abort.signal,
      cancelTaskOnAbort: false,
      skipMemoryMaintenance: true,
    });
  } catch {
    failed = true;
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
    options.signal?.removeEventListener('abort', stop);
    await client.request('subagent.settle', {
      id: randomUUID(),
      taskId: record.taskId,
      subagentId: record.id,
      ...(abort.signal.aborted || failed
        ? {
            stopReason: abort.signal.aborted
              ? Date.now() >= Date.parse(record.deadline)
                ? 'DELEGATE_TIMEOUT'
                : 'DELEGATE_CANCELLED'
              : 'DELEGATE_EXECUTOR_ERROR',
          }
        : {}),
    });
  }
}
