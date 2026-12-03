import { HoraeError } from '../../contracts/src/index.js';
import type {
  ContextConsumerRef,
  ContextJob,
  ManagerReply,
} from '../../contracts/src/context-management.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { findContextJob, latestQueuedContextJob, readContextReply } from './context-job-reads.js';
import { keyOf, type ConsumerState } from './context-management-state.js';

type Proposal = Extract<ManagerReply, { action: 'PROPOSE' }>;

export function applyConsumerCompaction(
  state: ConsumerState,
  job: ContextJob,
  compaction: Proposal['compaction'],
) {
  if (compaction.mode === 'REBASE') state.rebase++;
  if (compaction.mode !== 'CLEAR') return;
  const hashes = compaction.blockIds.map((id) => {
    const block = job.blocks.find((block) => block.blockId === id);
    if (!block)
      throw new HoraeError('CONTEXT_SOURCE_UNKNOWN', 'Clear action refers to an unknown block.');
    return block.artifactHash;
  });
  state.clearRevision = (state.clearRevision ?? 0) + 1;
  state.clearArtifactHashes = hashes;
  (state.clearActions ??= []).push({ revision: state.clearRevision, artifactHashes: hashes });
}

/** Restore the projection from this consumer's queue admissions and committed publications. */
export function contextConsumerHead(
  store: Store,
  artifacts: ArtifactStore,
  consumer: ContextConsumerRef,
) {
  const key = keyOf(consumer);
  const stored = store.getRecord<ConsumerState>('context-consumer', key);
  const pointed = stored && findContextJob(store, stored.jobId, consumer);
  const job = pointed ?? latestQueuedContextJob(store, consumer);
  if (!job) return;
  const publication =
    stored?.publicationJobId === job.id
      ? job
      : stored?.publicationJobId
        ? findContextJob(store, stored.publicationJobId, consumer)
        : undefined;
  if (stored && pointed && (!stored.publicationJobId || publication))
    return { state: stored, job, publication };

  const state: ConsumerState = {
    jobId: job.id,
    triggerHash: job.triggerHash,
    selectedIds: [],
    rebase: 0,
  };
  const rows = store.db
    .prepare<Array<string | number | null>, { job: string; compaction: string }>(
      `
    SELECT j.json AS job,json_extract(p.json,'$.compaction') AS compaction FROM events e
    JOIN records j ON j.kind='context-job' AND j.id=json_extract(e.json,'$.jobId')
    JOIN records p ON p.kind='context-publication' AND p.id=j.id
    WHERE e.task_id=? AND e.type='ContextManagementState' AND json_extract(e.json,'$.state')='PUBLISHED'
      AND json_extract(j.json,'$.id')=j.id AND json_extract(p.json,'$.jobId')=j.id
      AND json_extract(p.json,'$.proposalHash')=json_extract(j.json,'$.proposalHash')
      AND json_extract(j.json,'$.maintenance') IS NULL AND json_extract(j.json,'$.consumer.taskId')=e.task_id
      AND json_extract(j.json,'$.consumer.runId')=? AND json_extract(j.json,'$.consumer.scopeId') IS ?
      AND json_extract(j.json,'$.consumer.scopeEpoch')=? ORDER BY e.seq
  `,
    )
    .iterate(consumer.taskId, consumer.runId, consumer.scopeId, consumer.scopeEpoch);
  const seen = new Set<string>();
  let latest: ContextJob | undefined;
  for (const row of rows) {
    const published = JSON.parse(row.job) as ContextJob;
    if (seen.has(published.id)) continue;
    seen.add(published.id);
    applyConsumerCompaction(state, published, JSON.parse(row.compaction));
    latest = published;
  }
  if (latest?.proposalHash) {
    state.publicationJobId = latest.id;
    try {
      const reply = readContextReply(artifacts, latest, latest.proposalHash);
      if (reply.action === 'PROPOSE')
        state.selectedIds = reply.selection
          .filter((item) => item.kind === 'SOURCE')
          .map((item) => item.blockId);
    } catch {
      // The preparation path revalidates the proposal and falls back to the original context.
    }
  }
  store.putRecord('context-consumer', key, state);
  return { state, job, publication: latest };
}
