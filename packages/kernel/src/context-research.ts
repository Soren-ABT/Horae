import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type {
  ContextJob,
  ManagerReply,
  ManagerRead,
} from '../../contracts/src/context-management.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { createHash } from 'node:crypto';

const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
type Proposal = Extract<ManagerReply, { action: 'PROPOSE' }>;
export class ContextResearchAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  private key(job: ContextJob, id: string) {
    return hash([job.consumer, job.authorizationVersion, id]);
  }
  gaps(job: ContextJob) {
    return this.store
      .listRecords<any>('context-gap')
      .filter((g) => g.consumerKey === this.key(job, ''))
      .slice(-32);
  }
  searchSources(job: ContextJob, gapId: string) {
    return this.store
      .listRecords<{
        consumerKey: string;
        gapId: string | null;
        sources: Array<{ artifactHash: string; offsetBytes: number; lengthBytes: number }>;
      }>('context-search-step')
      .filter((s) => s.consumerKey === this.key(job, '') && s.gapId === gapId)
      .flatMap((s) => s.sources);
  }
  searched(job: ContextJob, request: ManagerRead, before: number) {
    const reads = job.reads.slice(before);
    const previous = this.store
      .listRecords<any>('context-search-step')
      .filter((s) => s.consumerKey === this.key(job, ''));
    const duplicates = reads.filter((r) =>
      previous.some((s) =>
        s.sources.some(
          (p: any) =>
            p.artifactHash === r.artifactHash &&
            p.offsetBytes === r.offsetBytes &&
            p.lengthBytes === r.lengthBytes,
        ),
      ),
    );
    const id = hash([job.id, job.readCalls, request]);
    this.store.putRecord('context-search-step', id, {
      id,
      jobId: job.id,
      consumerKey: this.key(job, ''),
      gapId: request.kind === 'KNOWLEDGE_SEARCH' ? (request.gapId ?? null) : null,
      request,
      sources: reads.map(({ artifactHash, offsetBytes, lengthBytes, id }) => ({
        artifactHash,
        offsetBytes,
        lengthBytes,
        id,
      })),
      repeatedSourceReadIds: duplicates.map((r) => r.id),
      newSourceCount: reads.length - duplicates.length,
    });
  }
  publish(job: ContextJob, proposal: Proposal, operationId: string) {
    for (const gap of proposal.gaps) {
      if (
        gap.existingRefs.some(
          (id) => !job.blocks.some((b) => b.blockId === id) && !job.reads.some((r) => r.id === id),
        )
      )
        throw new HoraeError('CONTEXT_GAP_REFERENCE', 'Gap references an unissued source');
      const id = this.key(job, gap.gapId);
      this.store.putRecord('context-gap', id, {
        id,
        ...gap,
        consumerKey: this.key(job, ''),
        jobId: job.id,
        status: 'OPEN',
        history: this.store.getRecord<any>('context-gap', id)?.history ?? [],
      });
    }
    for (const update of proposal.gapUpdates ?? []) {
      const id = this.key(job, update.gapId),
        gap = this.store.getRecord<any>('context-gap', id);
      if (
        !gap ||
        update.sourceReadIds.some((id) => !job.reads.some((r) => r.id === id)) ||
        (update.status === 'COVERED' && !update.sourceReadIds.length)
      )
        throw new HoraeError('CONTEXT_GAP_EVIDENCE', 'Gap closure requires its issued sources');
      gap.status = update.status;
      gap.history.push({
        ...update,
        jobId: job.id,
        operationId,
        assessment: 'MODEL_REPORTED_NOT_RESEARCH_ACCEPTANCE',
      });
      this.store.putRecord('context-gap', id, gap);
    }
    for (const summary of proposal.summaries) {
      const summaryHash = this.artifacts.put(summary.body).hash;
      if (summary.replacesSummaryHash) {
        const old = job.blocks.find(
          (b) => b.kind === 'summary' && b.artifactHash === summary.replacesSummaryHash,
        );
        const gap =
          summary.repairGapId &&
          this.store.getRecord<any>('context-gap', this.key(job, summary.repairGapId));
        const restored = summary.sourceReads.map((id) => job.reads.find((r) => r.id === id)!);
        if (
          !old ||
          !gap ||
          !restored.some((r) =>
            old.derivedFrom?.some(
              (s) =>
                s.artifactHash === r.artifactHash &&
                s.offsetBytes < r.offsetBytes + r.lengthBytes &&
                r.offsetBytes < s.offsetBytes + s.lengthBytes,
            ),
          )
        )
          throw new HoraeError(
            'CONTEXT_REPAIR_SOURCE',
            'Repair requires the previous summary, gap and overlapping original range',
          );
        const id = hash([job.id, summaryHash]);
        this.store.putRecord('context-summary-repair', id, {
          id,
          consumer: job.consumer,
          jobId: job.id,
          operationId,
          oldSummaryHash: summary.replacesSummaryHash,
          newSummaryHash: summaryHash,
          gapId: summary.repairGapId,
          restored: restored.map(({ artifactHash, offsetBytes, lengthBytes }) => ({
            artifactHash,
            offsetBytes,
            lengthBytes,
          })),
          calls: job.calls,
          auxiliaryCalls: job.auxiliaryCalls ?? 0,
          operations: this.store
            .listRecords<any>('operation')
            .filter(
              (op) => this.store.getRecord<any>('model-execution', op.id)?.contextJobId === job.id,
            )
            .map(({ id, status, actualCost, reservedCost }) => ({
              id,
              status,
              actualCost: actualCost ?? null,
              reservedCost: reservedCost ?? null,
            })),
          readBytes: job.readBytes,
          status: 'MODEL_PROPOSED_REPAIR',
        });
      }
    }
  }
}
