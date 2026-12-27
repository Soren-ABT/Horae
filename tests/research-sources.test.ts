import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { TaskSchema, OperationSchema, canonicalJson } from '../packages/contracts/src/index.js';
import {
  ProjectManifestSchema,
  ProjectSnapshotSummarySchema,
  ProjectToolCallSchema,
} from '../packages/contracts/src/project.js';
import {
  KnowledgeGenerationSchema,
  KnowledgeSummarySchema,
  KnowledgeToolCallSchema,
} from '../packages/contracts/src/knowledge.js';
import {
  ToolCapabilityManifestSchema,
  WorkProposalSchema,
  ProjectToolReceiptSchema,
  type UserToolRequest,
  type UserTurnRecord,
} from '../packages/contracts/src/user-task.js';
import { KnowledgeToolReceiptSchema } from '../packages/contracts/src/user-knowledge.js';
import type { ResearchSource, ResearchAnalysis } from '../packages/contracts/src/research.js';
import { executeProjectTool } from '../packages/projects/src/index.js';
import { KnowledgeCorpus } from '../packages/knowledge/src/corpus.js';
import { expectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { recordScopedProjectRead } from '../packages/kernel/src/scoped-project-receipt.js';
import { EvidenceViewAuthority } from '../packages/kernel/src/evidence-view-state.js';
import type { ClusterScope, ClusterTurn } from '../packages/contracts/src/cluster.js';
import {
  ResearchSourceResolver,
  listCurrentRootResearchReads,
  RESEARCH_SOURCE_READ_LIMITS,
} from '../packages/kernel/src/research-sources.js';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const fixtures: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const { directory, store } of fixtures.splice(0)) {
    store.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-research-source-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function fixture(text = '开头\n' + '普通行\n'.repeat(600) + 'TAIL 引文\n') {
  const directory = mkdtempSync(join(tmpdir(), 'horae-research-source-')),
    store = new Store(directory),
    artifacts = new ArtifactStore(directory);
  fixtures.push({ directory, store });
  const createdAt = '2026-11-01T00:00:00.000Z';
  const body = artifacts.put(text),
    path = 'paper.md',
    documentId = hash(path),
    catalog = expectedKnowledgeCatalog();
  const task = TaskSchema.parse({
    id: 'task',
    title: 'Source boundary fixture',
    mode: 'research',
    revision: 1,
    contractVersion: 1,
    inputVersion: 1,
    ownerEpoch: 1,
    authorizationVersion: 1,
    allowedCapabilities: ['model.generate', 'project.read', 'knowledge.read'],
    status: 'READY',
    stopReason: null,
    budgetLimit: 10000,
    budgetUnit: 'fixture',
    spent: 0,
    criteria: [{ id: 'review', description: 'Human delivery review', checkerId: 'human.review' }],
    frontier: { summary: '', nextSteps: [], unresolved: [] },
    modelBinding: { provider: 'mock', model: 'fixture', revision: 1 },
    createdAt,
    updatedAt: createdAt,
  });
  store.putRecord('task', task.id, task);
  store.putRecord('user-root', task.id, {
    taskId: task.id,
    goal: 'Check immutable source integrity.',
  });
  const manifest = ProjectManifestSchema.parse({
    version: 1,
    kind: 'project-snapshot',
    policyVersion: 'project-readonly-v1',
    createdAt,
    consistency: 'per-file-capture',
    entries: [
      { path: 'duplicate.md', artifactHash: body.hash, size: body.size },
      { path, artifactHash: body.hash, size: body.size },
    ],
    totalBytes: 2 * body.size,
    excludedCount: 0,
    partial: false,
    exclusions: [],
  });
  const summary = ProjectSnapshotSummarySchema.parse({
    id: 'snapshot',
    label: 'Snapshot',
    manifestHash: artifacts.put(canonicalJson(manifest)).hash,
    createdAt,
    fileCount: 2,
    totalBytes: manifest.totalBytes,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1',
  });
  store.putRecord('project-snapshot', summary.id, summary);
  store.putRecord('user-project-grant', task.id, {
    taskId: task.id,
    snapshotId: summary.id,
    manifestHash: summary.manifestHash,
    authorizationVersion: task.authorizationVersion,
    state: 'ACTIVE',
    policyVersion: 'project-readonly-v1',
  });
  const generation = KnowledgeGenerationSchema.parse({
    version: 1,
    kind: 'knowledge-generation',
    collectionId: 'knowledge',
    label: 'Imported text',
    createdAt,
    previousGenerationHash: null,
    sourceManifestHash: summary.manifestHash,
    consistency: 'per-file-capture',
    indexVersion: 'unicode-bm25-v1',
    documents: [
      {
        id: documentId,
        path,
        title: 'Paper',
        artifactHash: body.hash,
        size: body.size,
        mediaType: 'text/markdown',
        provenance: 'user-imported-text',
        extractor: 'utf8-identity-v1',
      },
    ],
    totalBytes: body.size,
    excludedCount: 0,
    partial: false,
  });
  const generationHash = artifacts.put(canonicalJson(generation)).hash;
  const knowledgeSummary = KnowledgeSummarySchema.parse({
    id: generation.collectionId,
    label: generation.label,
    generationHash,
    previousGenerationHash: null,
    createdAt,
    documentCount: 1,
    totalBytes: body.size,
    excludedCount: 0,
    partial: false,
    profile: catalog.profile,
  });
  const binding = {
    collectionId: generation.collectionId,
    generationHash,
    catalogHash: catalog.catalogHash,
  };
  store.putRecord('knowledge-collection', generation.collectionId + ':' + generationHash, {
    summary: knowledgeSummary,
    catalog,
  });
  store.putRecord('user-knowledge-grant', task.id, {
    taskId: task.id,
    ...binding,
    authorizationVersion: task.authorizationVersion,
    state: 'ACTIVE',
  });
  let sequence = 0;
  const read = (
    kind: 'PROJECT' | 'KNOWLEDGE' = 'PROJECT',
    offsetBytes = 0,
    maxBytes = kind === 'PROJECT' ? 16384 : 4096,
  ) => {
    const index = ++sequence,
      operationId = 'operation-' + index,
      turnId = 'turn-' + index,
      attemptId = 'attempt-' + index;
    const call =
      kind === 'PROJECT'
        ? ProjectToolCallSchema.parse({
            name: 'project.read',
            arguments: { path, offsetBytes, maxBytes },
          })
        : KnowledgeToolCallSchema.parse({
            name: 'knowledge.read',
            arguments: { documentId, offsetBytes, maxBytes },
          });
    const proposal = WorkProposalSchema.parse({
      version: 1,
      kind: 'tool',
      message: 'Read the registered source.',
      frontier: { summary: 'Read', nextSteps: [], unresolved: [] },
      tool: call,
    });
    const proposalHash = artifacts.put(canonicalJson(proposal)).hash;
    const capabilityHash = artifacts.put(
      canonicalJson(
        ToolCapabilityManifestSchema.parse({
          version: 1,
          policyVersion: 'user-tools-v2',
          taskId: task.id,
          turnId,
          inputVersion: 1,
          contractVersion: 1,
          authorizationVersion: 1,
          snapshotId: summary.id,
          manifestHash: summary.manifestHash,
          allowedTools: ['project.read', 'knowledge.read'],
          knowledge: binding,
          workspaceId: null,
          revisionHash: null,
          schemaHash: '0'.repeat(64),
          remainingCalls: 1000,
          remainingResultBytes: 1000000,
          remainingScannedBytes: 1000000,
        }),
      ),
    ).hash;
    const operation = OperationSchema.parse({
      id: operationId,
      taskId: task.id,
      attemptId: 'model-attempt-' + index,
      ownerEpoch: 1,
      authorizationVersion: 1,
      inputVersion: 1,
      contractVersion: 1,
      capability: 'model.generate',
      resourceKey: turnId,
      reserve: 10,
      actualCost: 10,
      status: 'SUCCEEDED',
      effectOutcome: 'SUCCEEDED',
      arguments: {},
      replayPolicy: 'NEVER',
      artifactHash: proposalHash,
    });
    const turn: UserTurnRecord = {
      id: turnId,
      taskId: task.id,
      runId: 'run',
      ordinal: index,
      turnKey: turnId,
      inputVersion: 1,
      contractVersion: 1,
      operationId,
      status: 'SETTLED',
      contextArtifactHash: '0'.repeat(64),
      requestArtifactHash: '0'.repeat(64),
      responseArtifactHash: proposalHash,
      proposalKind: 'tool',
      capabilityManifestHash: capabilityHash,
    };
    store.putRecord('operation', operationId, operation);
    store.putRecord('user-turn', turnId, turn);
    store.putRecord('user-run', 'run', {
      id: 'run',
      taskId: task.id,
      inputVersion: 1,
      contractVersion: 1,
      state: 'STOPPED',
      reason: 'STEP_LIMIT',
      maxSteps: 100,
      stepsAllocated: index,
      runtimeOwnerEpoch: 1,
    });
    const result =
      kind === 'PROJECT'
        ? executeProjectTool(
            directory,
            summary,
            call as ReturnType<typeof ProjectToolCallSchema.parse>,
          )
        : new KnowledgeCorpus(artifacts.directory, generationHash).execute(
            call as ReturnType<typeof KnowledgeToolCallSchema.parse>,
          );
    expect(result.status).toBe('OK');
    expect(result.payload.kind).toBe('read');
    const resultHash = artifacts.put(canonicalJson(result)).hash,
      requestId = 'tool-' + hash(operationId + ':0'),
      argsHash = hash(canonicalJson(call));
    const receipt =
      kind === 'PROJECT'
        ? ProjectToolReceiptSchema.parse({
            version: 1,
            executorVersion: 'project-readonly-v1',
            requestId,
            attemptId,
            argsHash,
            snapshotId: summary.id,
            manifestHash: summary.manifestHash,
            resultArtifactHash: resultHash,
          })
        : KnowledgeToolReceiptSchema.parse({
            version: 1,
            executorVersion: 'builtin-knowledge-mcp-v1',
            requestId,
            attemptId,
            argsHash,
            knowledge: binding,
            resultArtifactHash: resultHash,
          });
    const receiptHash = artifacts.put(canonicalJson(receipt)).hash;
    const request: UserToolRequest = {
      id: requestId,
      taskId: task.id,
      sourceTurnId: turnId,
      sourceOperationId: operationId,
      sourceProposalHash: proposalHash,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      snapshotId: kind === 'PROJECT' ? summary.id : binding.collectionId,
      manifestHash: kind === 'PROJECT' ? summary.manifestHash : generationHash,
      capabilityManifestHash: capabilityHash,
      call,
      ...(kind === 'KNOWLEDGE' ? { knowledge: binding } : {}),
      argsHash,
      state: 'SUCCEEDED',
      reason: null,
      attemptId,
      attempt: 1,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
      resultArtifactHash: resultHash,
      receiptArtifactHash: receiptHash,
      resultStatus: 'OK',
      consumedByTurn: null,
    };
    store.putRecord('user-tool-request', requestId, request);
    const eventEnvelope = (detail: unknown) => ({
      revision: task.revision,
      contractVersion: task.contractVersion,
      inputVersion: task.inputVersion,
      ownerEpoch: task.ownerEpoch,
      authorizationVersion: task.authorizationVersion,
      detail,
    });
    store.appendEvent({
      taskId: task.id,
      type: kind === 'PROJECT' ? 'UserToolReleased' : 'UserKnowledgeToolReleased',
      payload: eventEnvelope({ requestId, attemptId, name: call.name }),
    });
    store.appendEvent({
      taskId: task.id,
      type: kind === 'PROJECT' ? 'UserToolResultRecorded' : 'UserKnowledgeToolSettled',
      payload:
        kind === 'PROJECT'
          ? {
              requestId,
              attemptId,
              resultArtifactHash: resultHash,
              status: 'OK',
              historical: false,
            }
          : eventEnvelope({
              requestId,
              resultArtifactHash: resultHash,
              status: 'OK',
              current: true,
              ...binding,
            }),
    });
    const bytesRead = result.payload.kind === 'read' ? result.payload.bytesRead : 0;
    const source: ResearchSource = {
      id: 'source-' + index,
      kind,
      toolRequestId: requestId,
      toolReceiptArtifactHash: receiptHash,
      toolResultArtifactHash: resultHash,
      artifactHash: body.hash,
      offsetBytes,
      bytesLength: bytesRead,
      ...(kind === 'PROJECT'
        ? { project: { snapshotId: summary.id, manifestHash: summary.manifestHash, path } }
        : { knowledge: { collectionId: binding.collectionId, generationHash, documentId } }),
    } as ResearchSource;
    return { request, operation, turn, receipt, result, source };
  };
  const resolver = (options: ConstructorParameters<typeof ResearchSourceResolver>[3] = {}) =>
    new ResearchSourceResolver(store, artifacts, task, options);
  const authority = () => ({
    records: store.db.prepare('SELECT kind,id,json FROM records ORDER BY kind,id').all(),
    events: store.events(),
    receipts: store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
  });
  return {
    directory,
    store,
    artifacts,
    task,
    body,
    text,
    path,
    summary,
    generationHash,
    binding,
    read,
    resolver,
    authority,
  };
}

describe('current-root research source integrity', () => {
  it('accepts exact worker read proofs only after root patch acceptance and rejects a forged operation identity', () => {
    const f = fixture('Measured evidence\n'),
      root = f.read();
    f.task.allowedCapabilities.push('research.read', 'research.patch');
    f.store.putRecord('task', f.task.id, f.task);
    const scope = { id: 'worker', taskId: f.task.id, planId: 'plan', epoch: 1 } as ClusterScope;
    const turn = {
      ...root.turn,
      scopeId: scope.id,
      scopeEpoch: 1,
      planId: scope.planId,
      authorizationVersion: 1,
      observed: true,
      contextArtifactHash: f.artifacts.put(
        canonicalJson({ packet: { allowedTools: ['project.read'] } }),
      ).hash,
    } as unknown as ClusterTurn;
    f.store.putRecord('cluster-scope', scope.id, scope);
    f.store.putRecord('cluster-turn', turn.id, turn);
    const requestId = 'cluster-tool-' + hash(canonicalJson({ turnId: turn.id }));
    const receipt = recordScopedProjectRead(
      f.store,
      f.artifacts,
      f.task,
      scope,
      turn,
      requestId,
      root.operation.artifactHash!,
      root.request.call,
      root.result,
      {
        callsAllocated: 0,
        resultBytesUsed: 0,
        resultBytesReserved: 0,
        scannedBytesUsed: 0,
        scannedBytesReserved: 0,
      } as any,
    );
    const source = {
      ...root.source,
      id: 'worker:source',
      toolRequestId: requestId,
      toolReceiptArtifactHash: receipt.receiptArtifactHash,
    };
    expect(f.resolver().verifySource(source).status).not.toBe('PASS');
    const draft = {
        title: 'Research',
        claims: [],
        sources: [],
        analyses: [],
        links: [],
        unresolved: [],
      },
      dossier = {
        id: 'dossier',
        revision: 1,
        artifactHash: f.artifacts.put(canonicalJson({ draft })).hash,
      };
    f.store.putRecord('research-current', f.task.id, dossier);
    f.store.putRecord('research-policy', f.task.id, { revision: 1 });
    const authority = new EvidenceViewAuthority(f.store, f.artifacts),
      view = authority.issue(f.task, scope, {
        viewId: 'source-view',
        scopeId: scope.id,
        dossier,
        selection: {},
        editableKinds: ['sources'],
        allowNewKinds: ['sources'],
      });
    authority.execute(f.task, scope, turn, {
      name: 'research.patch.propose',
      arguments: {
        patchId: 'source-patch',
        viewId: view.viewId,
        viewHash: view.viewHash,
        baseDossierRevision: 1,
        readSet: [],
        patch: { upsertSources: [source] },
        reason: 'Return the measured source',
        counterexamples: [],
        unresolved: [],
      },
    });
    expect(f.resolver().verifySource(source).status).not.toBe('PASS');
    authority.accept(f.task, 'source-patch', dossier, { kind: 'USER' }, () => ({ dossier }) as any);
    expect(f.resolver().verifySource(source)).toMatchObject({
      status: 'PASS',
      observed: { text: 'Measured evidence\n' },
    });
    expect(listCurrentRootResearchReads(f.store, f.task).map((r) => r.id)).not.toContain(requestId);
    f.store.putRecord('operation', root.operation.id, {
      ...root.operation,
      taskId: 'foreign-task',
    });
    expect(f.resolver().verifySource(source).status).not.toBe('PASS');
  });
  it('checks actual project text past 4096 bytes, calculates UTF-8 quotation hash and text lines, without writing authority', () => {
    const f = fixture(),
      read = f.read(),
      offset = Buffer.from(f.text).indexOf('TAIL'),
      quote = 'TAIL 引文\n';
    const source = {
      ...read.source,
      offsetBytes: offset,
      bytesLength: Buffer.byteLength(quote),
      quoteHash: hash(quote),
    };
    const before = f.authority(),
      checked = f.resolver().verifySource(source);
    expect(offset).toBeGreaterThan(4096);
    expect(checked.status).toBe('PASS');
    expect(checked.observed).toEqual({
      contentHash: hash(quote),
      startLine: 602,
      endLine: 603,
      size: Buffer.byteLength(quote),
      text: quote,
    });
    expect(checked.reason).toContain('source integrity only');
    expect(checked.reason).toContain('not PDF pages');
    expect(checked.scopeArtifactHashes).toEqual(
      expect.arrayContaining([
        f.body.hash,
        f.summary.manifestHash,
        read.source.toolReceiptArtifactHash,
        read.source.toolResultArtifactHash,
      ]),
    );
    expect(f.authority()).toEqual(before);
  });
  it('verifies actual knowledge generation, catalog, receipt, payload and computed lines', () => {
    const f = fixture(),
      first = f.read('KNOWLEDGE', 0),
      second = f.read('KNOWLEDGE', 4096),
      offset = Buffer.from(f.text).indexOf('TAIL');
    const source = {
      ...second.source,
      offsetBytes: offset,
      bytesLength: Buffer.byteLength('TAIL 引文\n'),
    };
    const checked = f.resolver().verifySource(source);
    expect(checked.status).toBe('PASS');
    expect(checked.observed?.startLine).toBe(602);
    expect(checked.scopeArtifactHashes).toContain(f.generationHash);
    expect(checked.scopeArtifactHashes).not.toContain(first.source.toolReceiptArtifactHash);
  });
  it('unites several actually successful reads for a complete JSON data file and independently recomputes it', () => {
    const text = JSON.stringify({
      version: 1,
      kind: 'paired-observations',
      rows: Array.from({ length: 700 }, (_, id) => ({ id: String(id), baseline: 2, candidate: 1 })),
    });
    const f = fixture(text),
      reads = [f.read('PROJECT', 0, 16384)];
    for (let offset = reads[0]!.source.bytesLength; offset < Buffer.byteLength(text);) {
      const item = f.read('PROJECT', offset, 16384);
      reads.push(item);
      offset += item.source.bytesLength;
    }
    expect(reads.length).toBeGreaterThan(1);
    const source = { ...reads[0]!.source, offsetBytes: 0, bytesLength: Buffer.byteLength(text) };
    const analysis: ResearchAnalysis = {
      id: 'analysis',
      kind: 'paired-metrics-v1',
      dataSourceId: source.id,
      protocol: { metric: 'MEAN_PAIRED_DIFFERENCE', missing: 'REJECT' },
      reported: { n: 700, baselineMean: 2, candidateMean: 1, meanDifference: -1 },
    };
    const resolver = f.resolver(),
      before = f.authority(),
      result = resolver.verifyAnalysis(analysis, [source]);
    expect(result.status).toBe('PASS');
    expect(result.recomputed?.meanDifference).toBe(-1);
    expect(Object.keys(result).sort()).toEqual(
      [
        'checkerVersion',
        'reason',
        'recomputed',
        'scopeArtifactHashes',
        'status',
        'tolerance',
      ].sort(),
    );
    for (const read of reads)
      expect(result.scopeArtifactHashes).toContain(read.source.toolReceiptArtifactHash);
    expect(f.authority()).toEqual(before);
    const stats = resolver.stats();
    expect(stats.scannedBytes).toBeLessThanOrEqual(RESEARCH_SOURCE_READ_LIMITS.bytes);
    expect(resolver.verifySource(source).status).toBe('PASS');
    expect(resolver.stats()).toEqual(stats);
  });
  it('recomputes both group weightings from one full, registered source and preserves the read receipt', () => {
    const f = fixture(
      JSON.stringify({
        version: 1,
        kind: 'grouped-accuracy',
        rows: [
          { id: '-2dB', n: 100, baselineCorrect: 60, candidateCorrect: 70 },
          { id: '6dB', n: 900, baselineCorrect: 846, candidateCorrect: 810 },
        ],
      }),
    );
    const { source } = f.read('PROJECT', 0, 16384);
    const analysis: ResearchAnalysis = {
      id: 'accuracy',
      kind: 'grouped-accuracy-v1',
      dataSourceId: source.id,
      protocol: { metric: 'EQUAL_GROUP_ACCURACY', missing: 'REJECT' },
      reported: { n: 2, baselineMean: 77, candidateMean: 80, meanDifference: 3 },
    };
    const result = f.resolver().verifyAnalysis(analysis, [source]);
    expect(result).toMatchObject({
      status: 'PASS',
      checkerVersion: 'grouped-accuracy-v1/1',
      recomputed: {
        grouped: {
          directionChanges: true,
          samples: 1000,
          equalGroup: { meanDifference: expect.closeTo(3) },
          pooled: { meanDifference: expect.closeTo(-2.6) },
        },
      },
    });
    expect(result.scopeArtifactHashes).toContain(source.toolReceiptArtifactHash);
    expect(
      f.resolver().verifyAnalysis(analysis, [{ ...source, bytesLength: source.bytesLength - 1 }])
        .status,
    ).not.toBe('PASS');
  });
  it('does not substitute a read page for an unread data file or leave a gap between read windows', () => {
    const f = fixture('x'.repeat(40000)),
      read = f.read('PROJECT', 0, 16384);
    f.read('PROJECT', 20000, 16384);
    expect(f.resolver().verifySource({ ...read.source, bytesLength: 30000 }).status).toBe('FAIL');
    const analysis: ResearchAnalysis = {
      id: 'analysis',
      kind: 'paired-metrics-v1',
      dataSourceId: read.source.id,
      protocol: { metric: 'MEAN_PAIRED_DIFFERENCE', missing: 'REJECT' },
      reported: { n: 1, baselineMean: 1, candidateMean: 1, meanDifference: 0 },
    };
    expect(f.resolver().verifyAnalysis(analysis, [read.source]).status).toBe('INCONCLUSIVE');
  });
  it('rejects a source by authorization before reading any external artifact, including after a cached PASS', () => {
    const f = fixture(),
      read = f.read(),
      resolver = f.resolver();
    expect(resolver.verifySource(read.source).status).toBe('PASS');
    const grant = f.store.getRecord<Record<string, unknown>>('user-project-grant', f.task.id)!;
    f.store.putRecord('user-project-grant', f.task.id, { ...grant, state: 'REVOKED' });
    const spy = vi.spyOn(f.artifacts, 'read');
    expect(resolver.verifySource(read.source).status).toBe('FAIL');
    expect(spy).not.toHaveBeenCalled();
    expect(f.resolver().verifySource(read.source).status).toBe('FAIL');
    expect(spy).not.toHaveBeenCalled();
  });
  it.each(['inputVersion', 'contractVersion', 'authorizationVersion', 'ownerEpoch'] as const)(
    'rejects stale source operation %s',
    (field) => {
      const f = fixture(),
        read = f.read();
      f.store.putRecord('operation', read.operation.id, { ...read.operation, [field]: 2 });
      expect(f.resolver().verifySource(read.source).status).toBe('FAIL');
    },
  );
  it.each(['UNKNOWN', 'FAILED', 'DISPATCHED'] as const)(
    'rejects a %s source operation and never promotes uncertain billing',
    (status) => {
      const f = fixture(),
        read = f.read();
      f.store.putRecord('operation', read.operation.id, {
        ...read.operation,
        status,
        actualCost: status === 'UNKNOWN' ? null : 10,
      });
      expect(f.resolver().verifySource(read.source).status).toBe('FAIL');
    },
  );
  it('rejects cross-task, local reasoning and cluster reads even when all hashes are known', () => {
    const f = fixture(),
      read = f.read();
    f.store.putRecord('user-tool-request', read.request.id, { ...read.request, taskId: 'other' });
    expect(f.resolver().verifySource(read.source).status).toBe('FAIL');
    f.store.putRecord('user-tool-request', read.request.id, read.request);
    f.store.putRecord('user-turn', read.turn.id, {
      ...read.turn,
      reasoning: { workUnitId: 'local' },
    });
    expect(f.resolver().verifySource(read.source).status).toBe('FAIL');
    f.store.putRecord('user-turn', read.turn.id, read.turn);
    f.store.putRecord('cluster-tool-scope', read.request.id, { taskId: f.task.id });
    expect(f.resolver().verifySource(read.source).status).toBe('FAIL');
    expect(listCurrentRootResearchReads(f.store, f.task)).toHaveLength(0);
  });
  it('rejects a changed current task, fake quote hash, unknown file, wrong byte boundary and unread range', () => {
    const f = fixture(),
      read = f.read('PROJECT', 0, 16384),
      resolver = f.resolver();
    expect(resolver.verifySource({ ...read.source, quoteHash: '0'.repeat(64) }).status).toBe(
      'FAIL',
    );
    expect(resolver.verifySource({ ...read.source, offsetBytes: 1, bytesLength: 1 }).status).toBe(
      'FAIL',
    );
    expect(
      resolver.verifySource({ ...read.source, offsetBytes: f.body.size, bytesLength: 1 }).status,
    ).toBe('FAIL');
    expect(resolver.verifySource({ ...read.source, artifactHash: '0'.repeat(64) }).status).toBe(
      'FAIL',
    );
    const project = read.source.kind === 'PROJECT' ? read.source.project : null;
    expect(
      resolver.verifySource({
        ...read.source,
        project: { ...project!, path: 'duplicate.md' },
      } as ResearchSource).status,
    ).toBe('FAIL');
    expect(resolver.verifySource(read.source).status).toBe('PASS');
    f.store.putRecord('task', f.task.id, { ...f.task, ownerEpoch: 2 });
    expect(resolver.verifySource(read.source).status).toBe('FAIL');
  });
  it('classifies missing/corrupt immutable bodies and corrupt receipts as HARNESS_ERROR, not scientific negative evidence', () => {
    for (const target of ['body', 'receipt', 'manifest'] as const) {
      const f = fixture(),
        read = f.read(),
        artifact =
          target === 'body'
            ? f.body.hash
            : target === 'receipt'
              ? read.source.toolReceiptArtifactHash
              : f.summary.manifestHash;
      writeFileSync(f.artifacts.pathFor(artifact), 'CORRUPT');
      expect(f.resolver().verifySource(read.source).status).toBe('HARNESS_ERROR');
    }
    const f = fixture(),
      read = f.read();
    unlinkSync(f.artifacts.pathFor(f.body.hash));
    expect(f.resolver().verifySource(read.source).status).toBe('HARNESS_ERROR');
  });
  it('does not trust caller receipt hashes, a forged attempt or missing actor release/settlement', () => {
    const f = fixture(),
      read = f.read();
    expect(
      f.resolver().verifySource({ ...read.source, toolReceiptArtifactHash: '0'.repeat(64) }).status,
    ).toBe('FAIL');
    const badReceipt = f.artifacts.put(
      canonicalJson({ ...read.receipt, attemptId: 'forged-attempt' }),
    ).hash;
    f.store.putRecord('user-tool-request', read.request.id, {
      ...read.request,
      receiptArtifactHash: badReceipt,
    });
    expect(
      f.resolver().verifySource({ ...read.source, toolReceiptArtifactHash: badReceipt }).status,
    ).toBe('FAIL');
    f.store.putRecord('user-tool-request', read.request.id, read.request);
    f.store.db.prepare("DELETE FROM events WHERE type='UserToolReleased'").run();
    expect(f.resolver().verifySource(read.source).status).toBe('FAIL');
    f.store.appendEvent({
      taskId: f.task.id,
      type: 'UserToolReleased',
      payload: {
        requestId: read.request.id,
        attemptId: read.request.attemptId,
        name: 'project.read',
      },
    });
    expect(f.resolver().verifySource(read.source).status).toBe('FAIL');
  });
  it('rejects correctly hashed but false result text and a capability that did not allow the read', () => {
    const f = fixture('REAL'),
      read = f.read();
    const result = { ...read.result, payload: { ...read.result.payload, text: 'FAKE' } };
    const resultHash = f.artifacts.put(canonicalJson(result)).hash;
    const receiptHash = f.artifacts.put(
      canonicalJson({ ...read.receipt, resultArtifactHash: resultHash }),
    ).hash;
    f.store.putRecord('user-tool-request', read.request.id, {
      ...read.request,
      resultArtifactHash: resultHash,
      receiptArtifactHash: receiptHash,
    });
    f.store.appendEvent({
      taskId: f.task.id,
      type: 'UserToolResultRecorded',
      payload: {
        requestId: read.request.id,
        attemptId: read.request.attemptId,
        resultArtifactHash: resultHash,
        status: 'OK',
        historical: false,
      },
    });
    expect(
      f.resolver().verifySource({
        ...read.source,
        toolReceiptArtifactHash: receiptHash,
        toolResultArtifactHash: resultHash,
      }).status,
    ).toBe('FAIL');
    f.store.putRecord('user-tool-request', read.request.id, read.request);
    const capability = JSON.parse(
      f.artifacts.read(read.request.capabilityManifestHash).toString('utf8'),
    );
    const capabilityHash = f.artifacts.put(canonicalJson({ ...capability, allowedTools: [] })).hash;
    f.store.putRecord('user-tool-request', read.request.id, {
      ...read.request,
      capabilityManifestHash: capabilityHash,
    });
    f.store.putRecord('user-turn', read.turn.id, {
      ...read.turn,
      capabilityManifestHash: capabilityHash,
    });
    expect(f.resolver().verifySource(read.source).status).toBe('FAIL');
  });
  it('shares a hard physical read budget across source and analysis checks without silently passing remaining items', () => {
    const f = fixture(),
      read = f.read(),
      resolver = f.resolver({ maxArtifactReads: 1 });
    expect(resolver.verifySource(read.source).status).toBe('INCONCLUSIVE');
    const stats = resolver.stats();
    expect(stats.physicalReads).toBe(1);
    expect(resolver.verifySource({ ...read.source, id: 'second' }).status).toBe('INCONCLUSIVE');
    expect(resolver.stats()).toEqual(stats);
    expect(() => f.resolver({ maxReadBytes: RESEARCH_SOURCE_READ_LIMITS.bytes + 1 })).toThrow(
      'INVALID_RESEARCH_READ_BUDGET',
    );
    expect(f.resolver({ maxReadBytes: 0 }).verifySource(read.source).status).toBe('INCONCLUSIVE');
  });
  it('charges failed physical reads before I/O and caches corruption instead of retrying it for every item', () => {
    const f = fixture(),
      read = f.read(),
      resolver = f.resolver();
    writeFileSync(f.artifacts.pathFor(f.summary.manifestHash), 'CORRUPT');
    const spy = vi.spyOn(f.artifacts, 'read');
    expect(resolver.verifySource(read.source).status).toBe('HARNESS_ERROR');
    expect(resolver.stats()).toEqual({
      scannedBytes: RESEARCH_SOURCE_READ_LIMITS.bytes,
      physicalReads: 1,
    });
    for (let index = 0; index < 128; index++)
      expect(resolver.verifySource({ ...read.source, id: 'repeat-' + index }).status).toBe(
        'HARNESS_ERROR',
      );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(resolver.stats().physicalReads).toBeLessThanOrEqual(
      RESEARCH_SOURCE_READ_LIMITS.artifacts,
    );
  });
  it('verifies a UTF-8 page union using inspected windows, including a short last page', () => {
    const text = '0123456789汉字abc';
    const f = fixture(text);
    const first = f.read('PROJECT', 0, 11);
    const second = f.read('PROJECT', 10, 4);
    const third = f.read('PROJECT', 13, 11);
    expect(
      [first, second, third].map((r) => [r.source.bytesLength, r.result.scannedBytes]),
    ).toEqual([
      [10, 19],
      [3, 5],
      [6, 6],
    ]);
    const full = { ...first.source, bytesLength: Buffer.byteLength(text) };
    expect(f.resolver().verifySource(full).status).toBe('PASS');
    expect(f.resolver().listRegisteredSources().items[0]?.readSpan.wholeFile).toBe(true);
  });
  it.each([
    [0, 12, 'FAIL'],
    [10, 3, 'FAIL'],
    [10, 4, 'FAIL'],
    [10, 6, 'FAIL'],
    [10, 19, 'PASS'],
  ] as const)(
    'checks the scan count on a resealed receipt (offset %i, scanned %i)',
    (offset, scannedBytes, expected) => {
      const f = fixture('0123456789汉字abc');
      const first = f.read('PROJECT', 0, 11);
      const r = offset ? f.read('PROJECT', offset, 4) : first;
      const resultArtifactHash = f.artifacts.put(canonicalJson({ ...r.result, scannedBytes })).hash;
      const receiptArtifactHash = f.artifacts.put(
        canonicalJson({ ...r.receipt, resultArtifactHash }),
      ).hash;
      f.store.putRecord('user-tool-request', r.request.id, {
        ...r.request,
        resultArtifactHash,
        receiptArtifactHash,
      });
      f.store.appendEvent({
        taskId: f.task.id,
        type: 'UserToolResultRecorded',
        payload: {
          requestId: r.request.id,
          attemptId: r.request.attemptId,
          resultArtifactHash,
          status: 'OK',
          historical: false,
        },
      });
      const source = {
        ...r.source,
        toolReceiptArtifactHash: receiptArtifactHash,
        toolResultArtifactHash: resultArtifactHash,
      };
      expect(f.resolver().verifySource(source).status).toBe(expected);
    },
  );
  it('builds a whole-file roster option only from complete actual read unions and never reads the source body for listing', () => {
    const f = fixture('x'.repeat(30000)),
      first = f.read('PROJECT', 0, 16384);
    f.read('PROJECT', 16384, 16384);
    const spy = vi.spyOn(f.artifacts, 'read'),
      resolver = f.resolver(),
      before = f.authority();
    const page = resolver.listRegisteredSources({ limit: 1 });
    expect(page.complete).toBe(false);
    expect(page.nextOffset).toBe(1);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]!.readSpan).toEqual({
      startBytes: 0,
      endBytes: 30000,
      totalBytes: 30000,
      wholeFile: true,
    });
    expect(page.items[0]!.source.offsetBytes).toBe(0);
    expect(page.items[0]!.source.bytesLength).toBe(30000);
    expect(page.items[0]!.label).toContain('完整读取记录');
    expect(page.unavailable).toHaveLength(0);
    expect(spy.mock.calls.some(([value]) => value === f.body.hash)).toBe(false);
    expect(f.authority()).toEqual(before);
    const rest = resolver.listRegisteredSources({ offset: page.nextOffset!, limit: 1 });
    expect(rest.complete).toBe(true);
    expect(rest.nextOffset).toBeNull();
    expect(f.resolver().verifySource(page.items[0]!.source).status).toBe('PASS');
    expect(first.source.bytesLength).toBe(16384);
  });
  it('does not invent a whole-file roster option for a gap or disclose even receipt metadata after revocation', () => {
    const f = fixture('x'.repeat(500));
    f.read('PROJECT', 0, 100);
    f.read('PROJECT', 200, 100);
    const page = f.resolver().listRegisteredSources();
    expect(page.complete).toBe(true);
    expect(page.items).toHaveLength(2);
    expect(page.items.every((item) => !item.readSpan.wholeFile)).toBe(true);
    const grant = f.store.getRecord<Record<string, unknown>>('user-project-grant', f.task.id)!;
    f.store.putRecord('user-project-grant', f.task.id, { ...grant, state: 'REVOKED' });
    const spy = vi.spyOn(f.artifacts, 'read');
    const revoked = f.resolver().listRegisteredSources();
    expect(revoked.items).toHaveLength(0);
    expect(revoked.unavailable.every((item) => item.status === 'FAIL')).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });
  it('reports incomplete bounded roster work with a progressing continuation instead of a fabricated exact empty total', () => {
    const f = fixture('x'.repeat(500));
    f.read('PROJECT', 0, 100);
    f.read('PROJECT', 200, 100);
    const resolver = f.resolver({ maxArtifactReads: 1 }),
      page = resolver.listRegisteredSources();
    expect(page.complete).toBe(false);
    expect(page.nextOffset).toBe(1);
    expect(page.items).toHaveLength(0);
    expect(page.unavailable[0]!.status).toBe('INCONCLUSIVE');
    expect(resolver.stats().physicalReads).toBe(1);
    expect(() => f.resolver().listRegisteredSources({ offset: -1 })).toThrow(
      'INVALID_RESEARCH_SOURCE_CURSOR',
    );
  });
});
