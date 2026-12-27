import { HoraeError } from '../../contracts/src/index.js';
import type { UserToolNextResult } from '../../contracts/src/user-task.js';
import type { KernelClient, TaskView } from './index.js';
import {
  prepareReleasedTool,
  settleFailedTool,
  settleReleasedTool,
  type FrozenBatchReads,
  type ReleasedToolWork,
} from './released-tool.js';
import type { ProjectExecutionOptions } from './project-runner.js';
import { runToolBatch, toolBatchMember } from './tool-batch.js';

/**
 * H-02 acceptance, as one function.
 *
 * Every call in the lane starts before the first one finishes (parallel), each
 * call owns its own deadline and failure (isolation), and settlements are then
 * applied in recorded `batchIndex` order (replay stability), whatever order
 * the work actually completed in.
 */
export type ToolBatchWork = (
  issued: UserToolNextResult,
  signal: AbortSignal,
) => Promise<ReleasedToolWork>;

export interface ReleasedToolBatchOptions extends ProjectExecutionOptions {
  /** Trusted fault-test seam; defaults to the real executor for the released family. */
  toolWork?: ToolBatchWork;
}

export async function runReleasedToolBatch(
  client: KernelClient,
  dataDir: string,
  released: readonly UserToolNextResult[],
  options: ReleasedToolBatchOptions = {},
): Promise<TaskView> {
  const byId = new Map(
    released.flatMap((issued) => (issued.request ? [[issued.request.id, issued] as const] : [])),
  );
  const members = released.flatMap((issued) =>
    issued.request ? [toolBatchMember(issued.request)] : [],
  );
  if (!members.length)
    throw new HoraeError('TOOL_BATCH_EMPTY', 'A tool batch needs at least one released call');
  let view = released.find((issued) => issued.request)?.view;
  const reads: FrozenBatchReads = new Map();
  const result = await runToolBatch<ReleasedToolWork>({
    members,
    ...(options.signal && { signal: options.signal }),
    run: (member, signal) => {
      const issued = byId.get(member.requestId)!;
      // The call's own deadline and the run's cancellation both abort the work;
      // the lane itself keeps going, because an aborted call still owes a record.
      return options.toolWork
        ? options.toolWork(issued, signal)
        : prepareReleasedTool(client, dataDir, issued, { ...options, signal }, reads);
    },
    settle: async (outcome) => {
      const issued = byId.get(outcome.member.requestId)!;
      view = outcome.ok
        ? await settleReleasedTool(client, outcome.value, options)
        : await settleFailedTool(client, issued, outcome.code, outcome.message, options);
    },
  });
  // One unrecordable settlement must not hide the siblings that were recorded.
  if (result.settlementFailures.length) throw result.settlementFailures[0];
  return view!;
}
