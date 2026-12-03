import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import type { ContextSourceRef, RuntimeContextView } from '../../contracts/src/context-runtime.js';
import type { DocumentReading, ReadingAnalysis } from '../../contracts/src/context-reading.js';
import { KnowledgeToolResultSchema } from '../../contracts/src/knowledge.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
export function unionRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const result: Array<[number, number]> = [];
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = result.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}
/** Register only text actually present in a validated knowledge result and its exact source bytes. */
export function knowledgeDisclosures(raw: unknown, artifacts: ArtifactStore): ContextSourceRef[] {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  const parsed = KnowledgeToolResultSchema.safeParse(value);
  if (!parsed.success || parsed.data.status !== 'OK') return [];
  const result = parsed.data,
    payload = result.payload;
  const contents =
    payload.kind === 'read'
      ? [
          {
            documentId: payload.documentId,
            artifactHash: payload.artifactHash,
            content: payload.content,
            offsetBytes: payload.offsetBytes,
            origin: payload.origin,
          },
        ]
      : payload.kind === 'search'
        ? payload.hits.flatMap((hit) => {
            const ref = result.sourceRefs.find(
              (r) => r.documentId === hit.documentId && r.offsetBytes !== undefined,
            );
            return ref
              ? [
                  {
                    documentId: hit.documentId,
                    artifactHash: hit.artifactHash,
                    content: hit.excerpt,
                    offsetBytes: ref.offsetBytes!,
                    origin: hit.origin,
                  },
                ]
              : [];
          })
        : [];
  return contents.flatMap((c): ContextSourceRef[] => {
    const bytes = artifacts.read(c.artifactHash),
      lengthBytes = Buffer.byteLength(c.content);
    if (!bytes.subarray(c.offsetBytes, c.offsetBytes + lengthBytes).equals(Buffer.from(c.content)))
      return [];
    return [
      {
        id: 'knowledge:' + c.documentId,
        kind: 'knowledge',
        artifactHash: c.artifactHash,
        contentHash: createHash('sha256').update(c.content).digest('hex'),
        offsetBytes: c.offsetBytes,
        lengthBytes,
        exposure: 'CONTENT',
        document: {
          documentId: c.documentId,
          collectionId: result.collectionId,
          generationHash: result.generationHash,
          totalBytes: bytes.length,
          ...(c.origin
            ? {
                originalPdfHash: c.origin.originalHash,
                allPagesHaveText: c.origin.coverage.complete,
              }
            : {}),
        },
      },
    ];
  });
}
export class ContextReadingAuthority {
  constructor(private store: Store) {}
  progress(taskId: string, runId: string, scopeId: string | null, authorizationVersion: number) {
    return this.store
      .recordsForTask<DocumentReading>('context-reading', taskId)
      .filter(
        (r) =>
          r.runId === runId &&
          r.scopeId === scopeId &&
          r.authorizationVersion === authorizationVersion,
      )
      .slice(-16)
      .map((r) => ({
        documentId: r.documentId,
        artifactHash: r.artifactHash,
        consumer: r.consumer,
        totalBytes: r.totalBytes,
        deliveredBytes: r.deliveredBytes,
        coverageComplete: r.coverageComplete,
        analysisReportedComplete: r.analysisReportedComplete,
        allPagesHaveText: r.allPagesHaveText,
        firstUnreadOffset:
          r.delivered[0]?.[0] === 0
            ? r.delivered[0][1] < r.totalBytes
              ? r.delivered[0][1]
              : null
            : 0,
        unresolvedRanges: r.analyses.filter((a) => a.status !== 'ANALYZED').length,
      }));
  }
  settle(operationId: string) {
    const issued = this.store.getRecord<{ consumer: string; runId: string }>(
      'context-reading-consumer',
      operationId,
    );
    const view = this.store.getRecord<RuntimeContextView>('runtime-context-view', operationId);
    const op = this.store.getRecord<{ status: string }>('operation', operationId);
    if (issued && view && op?.status === 'SUCCEEDED')
      this.deliver(view, issued.consumer, issued.runId);
  }
  private deliver(view: RuntimeContextView, consumer: string, runId: string) {
    const ids: string[] = [];
    for (const source of view.sources.filter((s) => s.exposure === 'CONTENT' && s.document)) {
      const d = source.document!;
      const id =
        'reading-' +
        digest([
          view.taskId,
          runId,
          view.scopeId,
          consumer,
          view.authorizationVersion,
          source.artifactHash,
        ]);
      const record = this.store.getRecord<DocumentReading>('context-reading', id) ?? {
        id,
        taskId: view.taskId,
        runId,
        scopeId: view.scopeId,
        consumer,
        authorizationVersion: view.authorizationVersion,
        artifactHash: source.artifactHash,
        documentId: d.documentId,
        totalBytes: d.totalBytes,
        originalPdfHash: d.originalPdfHash ?? null,
        allPagesHaveText: d.allPagesHaveText ?? true,
        delivered: [],
        analyses: [],
        deliveredBytes: 0,
        coverageComplete: false,
        analysisReportedComplete: false,
      };
      record.delivered = unionRanges([
        ...record.delivered,
        [source.offsetBytes, source.offsetBytes + source.lengthBytes],
      ]);
      this.update(record);
      ids.push(id);
    }
    this.store.putRecord('context-reading-operation', view.operationId, { ids: [...new Set(ids)] });
  }
  analyze(operationId: string, analyses: ReadingAnalysis[]) {
    const view = this.store.getRecord<RuntimeContextView>('runtime-context-view', operationId);
    const ids =
      this.store.getRecord<{ ids: string[] }>('context-reading-operation', operationId)?.ids ?? [];
    return analyses.map((analysis) => {
      const ranges = unionRanges(
        (view?.sources ?? [])
          .filter(
            (s) =>
              s.document && s.exposure === 'CONTENT' && s.artifactHash === analysis.artifactHash,
          )
          .map((s) => [s.offsetBytes, s.offsetBytes + s.lengthBytes]),
      );
      if (
        !ranges.some(
          ([start, end]) =>
            start <= analysis.offsetBytes && end >= analysis.offsetBytes + analysis.lengthBytes,
        )
      )
        return { ...analysis, receipt: 'SOURCE_NOT_DELIVERED' };
      const record = ids
        .map((id) => this.store.getRecord<DocumentReading>('context-reading', id)!)
        .find((r) => r.artifactHash === analysis.artifactHash);
      if (!record) return { ...analysis, receipt: 'SOURCE_NOT_DELIVERED' };
      record.analyses = record.analyses.filter(
        (a) => !(a.offsetBytes === analysis.offsetBytes && a.lengthBytes === analysis.lengthBytes),
      );
      record.analyses.push({ ...analysis, operationId });
      this.update(record);
      return { ...analysis, receipt: 'RECORDED_MODEL_ANALYSIS' };
    });
  }
  private update(record: DocumentReading) {
    record.deliveredBytes = record.delivered.reduce((n, [start, end]) => n + end - start, 0);
    record.coverageComplete =
      record.allPagesHaveText &&
      record.deliveredBytes === record.totalBytes &&
      record.totalBytes > 0;
    const analyzed = unionRanges(
      record.analyses
        .filter((a) => a.status === 'ANALYZED')
        .map((a) => [a.offsetBytes, a.offsetBytes + a.lengthBytes]),
    );
    record.analysisReportedComplete =
      record.coverageComplete &&
      !record.analyses.some((a) => a.status !== 'ANALYZED') &&
      analyzed.reduce((n, [start, end]) => n + end - start, 0) === record.totalBytes;
    this.store.putRecord('context-reading', record.id, record);
  }
}
