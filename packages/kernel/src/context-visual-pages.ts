import type { ContextJob } from '../../contracts/src/context-management.js';
import type { VisualPageResult } from '../../contracts/src/document-block.js';
import type { Store } from '../../storage/src/index.js';

export interface ContextVisualPage {
  id: string;
  jobId: string;
  consumer: ContextJob['consumer'];
  authorizationVersion: number;
  collectionId: string;
  generationHash: string;
  documentId: string;
  pageIndex: number;
  originalPdfHash: string;
  imageHash: string;
  artifactHash: string;
  blockId: string;
  operationId: string;
  producerOperationId: string;
  verification: string;
  parserVersion: string;
  modelBinding: ContextJob['slot']['modelBinding'];
  result: VisualPageResult;
  deliveredPageImage: boolean;
  analysisReportedComplete: boolean;
}

export function visibleVisualPages(store: Store, job: ContextJob, jobOnly = false) {
  if (!job.knowledgeBindings.length) return [];
  const { taskId, runId, scopeId, scopeEpoch } = job.consumer;
  const rows = store.db
    .prepare<Array<string | number | null>, { json: string }>(
      `
    SELECT json FROM records WHERE kind='context-visual-page' AND json_extract(json,'$.consumer.taskId')=?
      AND json_extract(json,'$.consumer.runId')=? AND json_extract(json,'$.consumer.scopeId') IS ?
      AND json_extract(json,'$.consumer.scopeEpoch')=? AND json_extract(json,'$.authorizationVersion')=?
      AND json_extract(json,'$.id')=id ${jobOnly ? "AND json_extract(json,'$.jobId')=?" : ''} ORDER BY id
  `,
    )
    .all(
      taskId,
      runId,
      scopeId,
      scopeEpoch,
      job.authorizationVersion,
      ...(jobOnly ? [job.id] : []),
    );
  return rows
    .map(({ json }) => JSON.parse(json) as ContextVisualPage)
    .filter((page) =>
      job.knowledgeBindings.some(
        (binding) =>
          binding.collectionId === page.collectionId &&
          binding.generationHash === page.generationHash &&
          (!binding.documentIds || binding.documentIds.includes(page.documentId)),
      ),
    );
}
