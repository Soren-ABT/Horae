import type { KernelClient } from '../../kernel/src/index.js';
import { HoraeError } from '../../contracts/src/index.js';
import type { evaluationTrace } from '../../kernel/src/evaluation-diagnostics.js';
/** A complete diagnostic consumer explicitly follows every page of one stable evidence snapshot. */
export async function readEvaluationTrace(
  client: Pick<KernelClient, 'request'>,
  input: { taskId: string; sourceHash?: string; limit?: number },
) {
  const records: ReturnType<typeof evaluationTrace>['records'] = [];
  let offset = 0,
    hash: string | undefined,
    last: ReturnType<typeof evaluationTrace>;
  do {
    last = await client.request<ReturnType<typeof evaluationTrace>>('evaluation.trace', {
      ...input,
      offset,
      ...(hash ? { expectedHash: hash } : {}),
    });
    if (hash !== undefined && last.hash !== hash)
      throw new HoraeError('EVAL_TRACE_CHANGED', 'The source changed while reading trace pages');
    const end = offset + last.records.length;
    if (
      last.offset !== offset ||
      !Number.isSafeInteger(last.total) ||
      end > last.total ||
      (last.nextOffset === null
        ? end !== last.total
        : last.nextOffset !== end || end <= offset || end >= last.total)
    )
      throw new HoraeError(
        'EVAL_TRACE_PAGE',
        'Trace page positions do not account for the reported records',
      );
    hash = last.hash;
    records.push(...last.records);
    if (last.nextOffset === null) break;
    offset = last.nextOffset;
  } while (true);
  return {
    ...last!,
    offset: 0,
    records,
    nextOffset: null,
    complete:
      records.length === last!.total &&
      last!.evidenceCoverage.missingHashes.length === 0 &&
      last!.evidenceCoverage.unreadOrIncompleteDocuments === 0,
    evidenceCoverage: { ...last!.evidenceCoverage, paginationRequired: false },
  };
}
