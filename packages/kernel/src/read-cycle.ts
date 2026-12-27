import type { UserToolRequest, UserTurnRecord } from '../../contracts/src/user-task.js';
import type { RootTurnContextData } from './root-turn-context.js';

// Three complete repetitions within the last 24 turns. Check receipts first
// so sequential browsing requires no additional user-turn queries.
export const READ_PERIODS = [1, 2, 3, 4, 5, 6, 7, 8] as const;
export const READ_WINDOW_TURNS = 3 * READ_PERIODS.length;
export type ReadPeriod = (typeof READ_PERIODS)[number];

/** Look only at a contiguous suffix of settled root turns. A tool batch is
 * one observation, even when all of its members read the same page. */
export function repeatedReadPeriod(
  data: Pick<
    RootTurnContextData,
    'task' | 'run' | 'ordinal' | 'workspace' | 'grant' | 'toolResults' | 'capabilities'
  >,
  requests: readonly UserToolRequest[],
  lookup: (id: string) => UserTurnRecord | undefined,
): ReadPeriod | undefined {
  if (requests.length < 3 || data.run.stepsAllocated < 3) return;
  const { task, workspace, grant, run } = data;
  const batches: Array<{ id: string; operation: string; key: string }> = [];
  let cursor = requests.length;
  const limit = Math.min(run.stepsAllocated, READ_WINDOW_TURNS);
  while (cursor && batches.length < limit) {
    const { sourceTurnId: id, sourceOperationId: operation } = requests[cursor - 1]!;
    const batch: string[] = [];
    do {
      const r = requests[--cursor]!;
      if (
        r.taskId !== task.id ||
        r.sourceOperationId !== operation ||
        !r.resultArtifactHash ||
        !r.receiptArtifactHash ||
        !['SUCCEEDED', 'FAILED'].includes(r.state) ||
        r.inputVersion !== task.inputVersion ||
        r.contractVersion !== task.contractVersion ||
        r.authorizationVersion !== task.authorizationVersion ||
        !data.capabilities.allowedTools.includes(r.call.name) ||
        !/^(?:project|workspace)\.(?:read|list|search)$/.test(r.call.name)
      )
        return;
      if (r.call.name.startsWith('workspace.')) {
        if (
          workspace?.state !== 'ACTIVE' ||
          workspace.id !== r.workspaceId ||
          workspace.revisionHash !== r.revisionHash
        )
          return;
      } else if (
        grant?.state !== 'ACTIVE' ||
        r.snapshotId !== grant.snapshotId ||
        r.manifestHash !== grant.manifestHash
      )
        return;
      batch.push(JSON.stringify([r.call.name, r.argsHash, r.resultStatus, r.resultArtifactHash]));
    } while (cursor && requests[cursor - 1]!.sourceTurnId === id);
    // Reads share a frozen source. Order within a batch is immaterial, multiplicity is not.
    batches.push({ id, operation, key: JSON.stringify(batch.sort()) });
    if (batches.length % 3) continue;
    const period = READ_PERIODS[batches.length / 3 - 1]!;
    if (!batches.slice(period).every((item, i) => item.key === batches[i]!.key)) continue;
    const visible = new Set(data.toolResults.map((r) => r.requestId));
    if (requests.slice(cursor).some((r) => !visible.has(r.id))) return;
    const contiguous = batches.every(({ id, operation }, i) => {
      const turn = lookup(id);
      return (
        turn?.id === id &&
        turn.operationId === operation &&
        turn.taskId === task.id &&
        turn.runId === run.id &&
        turn.ordinal === data.ordinal - i - 1 &&
        turn.status === 'SETTLED' &&
        turn.proposalKind === 'tool' &&
        !turn.reasoning &&
        !turn.reasoningAdvisory &&
        !turn.collaboration &&
        !turn.duringDialogue &&
        !turn.dialogueReportWorkUnitId
      );
    });
    return contiguous ? period : undefined;
  }
}
