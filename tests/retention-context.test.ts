import { describe, it, expect, afterEach } from 'vitest';
import { retentionContextFixture } from './helpers/retention-context-fixture.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import { ContextManagementAuthority } from '../packages/kernel/src/context-management.js';
import {
  CompactionAuthority,
  compactionCoverage,
  compactionRestore,
  deterministicCompactionProvider,
} from '../packages/kernel/src/compaction.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  createKnowledgeGeneration,
  loadKnowledgeGeneration,
} from '../packages/knowledge/src/corpus.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { ContextRetrievalAuthority } from '../packages/kernel/src/context-retrieval.js';
import { ReadingPlanAuthority } from '../packages/kernel/src/reading-plan.js';
import { unlinkSync } from 'node:fs';

const fixtures: ReturnType<typeof retentionContextFixture>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.artifacts.close();
    f.close();
  }
});
function fixture() {
  const f = retentionContextFixture();
  fixtures.push(f);
  return f;
}
function knowledge(f: ReturnType<typeof fixture>) {
  const original = f.artifacts.put(
      'Measured source alpha beta gamma. Preserve units and original evidence.',
    ),
    createdAt = new Date().toISOString();
  const manifestHash = f.artifacts.put(
    canonicalJson({
      version: 1,
      kind: 'project-snapshot',
      policyVersion: 'project-readonly-v1',
      createdAt,
      consistency: 'per-file-capture',
      entries: [{ path: 'evidence.txt', artifactHash: original.hash, size: original.size }],
      totalBytes: original.size,
      excludedCount: 0,
      partial: false,
      exclusions: [],
    }),
  ).hash;
  const snapshot = {
    id: 'retention-source',
    label: 'Retained source',
    manifestHash,
    createdAt,
    fileCount: 1,
    totalBytes: original.size,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1' as const,
  };
  f.engine.projectRegister(snapshot);
  const summary = createKnowledgeGeneration(f.directory, snapshot, {
    id: 'retention-library',
    label: 'Retained library',
  });
  f.engine.knowledgeRegister({ summary, catalog: getExpectedKnowledgeCatalog() });
  f.engine.userPause({ taskId: f.taskId, expectedRevision: f.task().revision });
  f.engine.userBindKnowledge({
    taskId: f.taskId,
    expectedRevision: f.task().revision,
    collectionId: summary.id,
    generationHash: summary.generationHash,
  });
  f.engine.userStart({ taskId: f.taskId, expectedRevision: f.task().revision, maxSteps: 4 });
  return {
    summary,
    original,
    generation: loadKnowledgeGeneration(f.directory, summary.generationHash),
  };
}
describe('context owner reference closure', () => {
  it('follows real hybrid index/vector/search and sequential reading writers, and blocks a missing retained vector', () => {
    const f = fixture(),
      source = knowledge(f),
      manager = new ContextManagementAuthority(f.store, f.artifacts);
    const queued = f.next(),
      job = manager.get(queued.contextJobId!),
      binding = job.knowledgeBindings[0]!;
    const plans = new ReadingPlanAuthority(f.store, f.artifacts);
    plans.start(f.task(), job, {
      action: 'START',
      collectionId: source.summary.id,
      documentId: source.generation.documents[0]!.id,
      visual: 'AUTO',
      purpose: 'Verify all original source text',
    });
    const retrieval = new ContextRetrievalAuthority(f.store, f.artifacts),
      search = {
        kind: 'KNOWLEDGE_SEARCH' as const,
        mode: 'HYBRID' as const,
        query: 'alpha',
        limit: 4,
        purpose: 'Check original measured value',
      };
    const index = retrieval.prepare(f.task(), job, binding, search)!;
    expect(index.kind).toBe('EMBED_INDEX');
    retrieval.accept(job, index, 'retention-embedding-index', {
      vectors: index.metadata.blockIds.map(() => [0.6, 0.8]),
    });
    const query = retrieval.prepare(f.task(), job, binding, search)!;
    expect(query.kind).toBe('EMBED_QUERY');
    retrieval.accept(job, query, 'retention-embedding-query', { vectors: [[0.8, 0.6]] });
    expect(retrieval.result(job, binding, search).hits.length).toBeGreaterThan(0);
    const latest = f.next();
    let issued = f.engine.contextNext({
      taskId: f.taskId,
      jobId: latest.contextJobId!,
      ownerEpoch: f.task().ownerEpoch,
    });
    for (let n = 0; !issued.execution && n < 20; n++)
      issued = f.engine.contextNext({
        taskId: f.taskId,
        jobId: latest.contextJobId!,
        ownerEpoch: f.task().ownerEpoch,
      });
    expect(issued.execution).toBeTruthy();
    f.finish(issued.execution!, {
      version: 1,
      jobId: issued.job.id,
      snapshotHash: issued.job.snapshotHash,
      action: 'NO_CHANGE',
      reason: 'All original ranges remain accessible',
    });
    const report = planArtifactRetention(f.store, f.artifacts);
    expect(report.blockers).toEqual([]);
    const vector = f.store.listRecords<{ vectorHash: string }>('context-semantic-vector')[0]!;
    const published = f.store.listRecords<{ planPages: string[]; manifestHash: string }>(
      'context-semantic-index',
    )[0]!;
    const { packed } = JSON.parse(f.artifacts.read(published.manifestHash).toString('utf8'));
    const cached = f.store.listRecords<{ result: { queryVectorHash: string } }>(
      'context-hybrid-result',
    )[0]!;
    const segments = source.generation.sparseIndex!.segments.map((s) => s.hash);
    expect(segments.length).toBeGreaterThan(0);
    expect(packed).toHaveLength(1);
    expect(report.retained.map((r) => r.hash)).toEqual(
      expect.arrayContaining([
        vector.vectorHash,
        source.original.hash,
        published.manifestHash,
        cached.result.queryVectorHash,
        ...published.planPages,
        ...packed,
        ...segments,
      ]),
    );
    unlinkSync(f.artifacts.pathFor(vector.vectorHash));
    const missing = planArtifactRetention(f.store, f.artifacts);
    expect(missing.status).toBe('BLOCKED');
    expect(missing.orphanCandidates).toEqual([]);
  });
  it('retains real manager publication and receipts, blocks pending work, and recognizes only a real orphan after solver settlement', () => {
    const f = fixture(),
      prepared = f.next(),
      manager = new ContextManagementAuthority(f.store, f.artifacts);
    expect(prepared.contextJobId).toBeTruthy();
    expect(
      planArtifactRetention(f.store, f.artifacts).blockers.some((b) =>
        b.code.startsWith('UNSETTLED_CONTEXT_JOB'),
      ),
    ).toBe(true);
    const issued = f.engine.contextNext({
      taskId: f.taskId,
      jobId: prepared.contextJobId!,
      ownerEpoch: f.task().ownerEpoch,
    });
    expect(issued.execution).toBeTruthy();
    f.finish(issued.execution!, {
      version: 1,
      jobId: issued.job.id,
      snapshotHash: issued.job.snapshotHash,
      action: 'PROPOSE',
      selection: [],
      summaries: [],
      gaps: [],
      memoryUpdates: [],
      compaction: { mode: 'KEEP' },
      reason: 'Use exact required evidence',
    });
    expect(manager.get(issued.job.id).state).toBe('PUBLISHED');
    const solver = f.next();
    expect(solver.execution).toBeTruthy();
    f.finish(solver.execution!, {
      version: 1,
      kind: 'candidate',
      message: 'Complete checked result',
      frontier: { summary: 'Delivered', nextSteps: [], unresolved: [] },
    });
    const orphan = f.artifacts.put('not referred to by the manager or any immutable receipt');
    const report = planArtifactRetention(f.store, f.artifacts);
    expect(report.blockers).toEqual([]);
    expect(report.status).toBe('READY');
    expect(report.orphanCandidates).toContainEqual({ hash: orphan.hash, bytes: orphan.size });
    expect(report.retained.map((r) => r.hash)).toContain(manager.get(issued.job.id).proposalHash);
  });
  it('retains real compaction narrative and original pointers without treating restore digests as artifact addresses', () => {
    const f = fixture(),
      authority = new CompactionAuthority(f.store, f.artifacts);
    const original = f.artifacts.put('complete original before narrative pruning');
    const source = {
      id: 'retired-source',
      kind: 'tool',
      artifactHash: original.hash,
      exposure: 'CONTENT',
      turnId: 'turn-old',
    };
    let record = authority.begin({
      sessionId: 'retention-session',
      taskId: f.taskId,
      consumerKey: 'root',
      trigger: 'MANUAL',
      baseRevision: 1,
      from: 0,
      to: 1,
      shadowed: [{ seq: 0, turnId: 'turn-old' }],
    });
    const summary = deterministicCompactionProvider.summarize({
      sessionId: record.sessionId,
      trigger: 'MANUAL',
      from: 0,
      to: 1,
      turns: [
        {
          seq: 0,
          turnId: 'turn-old',
          operationId: 'operation-old',
          prompt: 'Use the retained source',
          observations: [
            {
              callId: 'call-old',
              name: 'workspace.read',
              failed: false,
              artifactHash: original.hash,
              content: 'original text',
            },
          ],
        },
      ],
      todo: null,
    });
    record = authority.summary(record, {
      summary,
      coverage: compactionCoverage({
        retainedTurns: 0,
        retainedSources: [],
        discarded: [source],
        referencedHashes: [original.hash],
      }),
      restore: compactionRestore({
        instructions: 'Preserve sources',
        packet: null,
        toolNames: ['workspace.read'],
        retainedSources: [],
      }),
    });
    authority.end(record);
    const report = planArtifactRetention(f.store, f.artifacts);
    expect(report.blockers).toEqual([]);
    expect(report.retained.map((r) => r.hash)).toEqual(
      expect.arrayContaining([original.hash, record.summaryHash]),
    );
    const raw = JSON.parse(f.artifacts.read(record.summaryHash!).toString());
    f.store.putRecord('future-context-format', 'future', {
      artifactHash: f.artifacts.put(canonicalJson({ ...raw, version: 99 })).hash,
    });
    expect(planArtifactRetention(f.store, f.artifacts).status).toBe('BLOCKED');
  });
});
