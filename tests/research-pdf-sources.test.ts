import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TaskSchema,
  OperationSchema,
  canonicalJson,
  type Task,
} from '../packages/contracts/src/index.js';
import {
  KnowledgeToolCallSchema,
  type KnowledgeToolResult,
} from '../packages/contracts/src/knowledge.js';
import { KnowledgeToolReceiptSchema } from '../packages/contracts/src/user-knowledge.js';
import {
  ToolCapabilityManifestSchema,
  WorkProposalSchema,
  type UserToolRequest,
  type UserTurnRecord,
  type UserTaskState,
} from '../packages/contracts/src/user-task.js';
import {
  ResearchReadUsageSchema,
  RESEARCH_PDF_ORIGINAL_READ_LIMITS,
  RESEARCH_UNKNOWN_COVERAGE,
  type ResearchSource,
  type ResearchDraft,
  type ResearchAnalysis,
  type ResearchHost,
} from '../packages/contracts/src/research.js';
import { ResearchToolResultSchema } from '../packages/contracts/src/research-tool.js';
import {
  type ParsedPdfDocument,
  PDF_LIMITS,
  PDF_TEXT_SEPARATOR,
} from '../packages/contracts/src/pdf.js';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { KnowledgeCorpus, loadKnowledgeGeneration } from '../packages/knowledge/src/corpus.js';
import { createPdfKnowledgeGeneration } from '../packages/knowledge/src/pdf-generation.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import {
  ResearchSourceResolver,
  RESEARCH_SOURCE_READ_LIMITS,
} from '../packages/kernel/src/research-sources.js';
import { ResearchAuthority } from '../packages/kernel/src/research-state.js';

const environments: Array<{ directory: string; store: Store }> = [];
const hash = (input: string | Uint8Array) => createHash('sha256').update(input).digest('hex');
afterEach(() => {
  vi.restoreAllMocks();
  for (const { directory, store } of environments.splice(0)) {
    store.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-research-pdf-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
/** Parser outputs are frozen trust-boundary fixtures; actual PDF parsing/SDK execution has its own integration suite. */
function fixture(options: { texts?: string[]; originals?: number; originalBytes?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-research-pdf-')),
    store = new Store(directory),
    artifacts = new ArtifactStore(directory);
  environments.push({ directory, store });
  const texts = options.texts ?? [
    '第一页 中文 evidence\n## Page 900',
    'second physical page needle',
  ];
  const inputs = Array.from({ length: options.originals ?? 1 }, (_, index) => {
    const bytes = Buffer.alloc(options.originalBytes ?? 128, 65 + index);
    bytes.write('%PDF-1.7\n');
    const original = artifacts.put(bytes);
    const parsed: ParsedPdfDocument = {
      version: 1,
      originalHash: original.hash,
      originalSize: original.size,
      extractor: {
        id: 'pdfjs-dist',
        version: '6.4.299',
        profile: 'pdf-text-v1',
        profileHash: hash('profile'),
        resourceHash: hash('resources'),
        normalization: 'pdfjs-items-lf-v1',
      },
      pageCount: texts.length,
      pages: texts.map((text, pageIndex) => ({
        pageIndex,
        status: text ? 'EXTRACTED' : 'NO_TEXT',
        text,
        diagnostics: [],
        pageLabel: pageIndex === 0 ? 'iv' : String(pageIndex + 41),
      })),
      diagnostics: [],
    };
    return {
      originalHash: original.hash,
      originalSize: original.size,
      documentPath: `paper-${index}.pdf`,
      parsed,
    };
  });
  const published = createPdfKnowledgeGeneration(directory, inputs, {
    id: 'papers',
    label: 'Frozen PDF evidence',
  });
  const generation = loadKnowledgeGeneration(directory, published.summary.generationHash),
    catalog = getExpectedKnowledgeCatalog();
  store.putRecord(
    'knowledge-collection',
    generation.collectionId + ':' + published.summary.generationHash,
    { summary: published.summary, catalog },
  );
  const binding = {
    collectionId: generation.collectionId,
    generationHash: published.summary.generationHash,
    catalogHash: catalog.catalogHash,
  };
  const createdAt = '2026-11-01T00:00:00.000Z';
  const task = TaskSchema.parse({
    id: 'task',
    title: 'PDF source boundary',
    mode: 'research',
    revision: 1,
    contractVersion: 1,
    inputVersion: 1,
    ownerEpoch: 1,
    authorizationVersion: 1,
    allowedCapabilities: ['model.generate', 'knowledge.read'],
    status: 'READY',
    stopReason: null,
    budgetLimit: 10000,
    budgetUnit: 'fixture',
    spent: 0,
    criteria: [{ id: 'review', description: 'Human review', checkerId: 'human.review' }],
    frontier: { summary: '', nextSteps: [], unresolved: [] },
    modelBinding: { provider: 'mock', model: 'fixture', revision: 1 },
    createdAt,
    updatedAt: createdAt,
  });
  store.putRecord('task', task.id, task);
  store.putRecord('user-root', task.id, { taskId: task.id });
  const grant = { taskId: task.id, ...binding, authorizationVersion: 1, state: 'ACTIVE' };
  store.putRecord('user-knowledge-grant', task.id, grant);
  let sequence = 0;
  const read = (documentIndex = 0, offsetBytes = 0, maxBytes = 4096) => {
    const index = ++sequence,
      operationId = 'operation-' + index,
      turnId = 'turn-' + index,
      attemptId = 'attempt-' + index;
    const doc = generation.documents[documentIndex]!;
    const call = KnowledgeToolCallSchema.parse({
      name: 'knowledge.read',
      arguments: { documentId: doc.id, offsetBytes, maxBytes },
    });
    const proposalHash = artifacts.put(
      canonicalJson(
        WorkProposalSchema.parse({
          version: 1,
          kind: 'tool',
          message: 'Read the exact authorized PDF-derived span.',
          frontier: { summary: 'Read source', nextSteps: [], unresolved: [] },
          tool: call,
        }),
      ),
    ).hash;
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
          snapshotId: null,
          manifestHash: null,
          allowedTools: ['knowledge.read'],
          knowledge: binding,
          workspaceId: null,
          revisionHash: null,
          schemaHash: '0'.repeat(64),
          remainingCalls: 1000,
          remainingResultBytes: 1000000,
          remainingScannedBytes: 512 * 1024 * 1024,
        }),
      ),
    ).hash;
    const operation = OperationSchema.parse({
      id: operationId,
      taskId: task.id,
      attemptId: 'model-' + index,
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
    const result = new KnowledgeCorpus(artifacts.directory, binding.generationHash).execute(call);
    if (result.status !== 'OK' || result.payload.kind !== 'read')
      throw new Error('fixture read failed');
    const resultHash = artifacts.put(canonicalJson(result)).hash,
      requestId = 'tool-' + hash(operationId + ':0'),
      argsHash = hash(canonicalJson(call));
    const receipt = KnowledgeToolReceiptSchema.parse({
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
      snapshotId: binding.collectionId,
      manifestHash: binding.generationHash,
      capabilityManifestHash: capabilityHash,
      call,
      knowledge: binding,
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
    const event = (detail: unknown) => ({
      revision: task.revision,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      ownerEpoch: 1,
      detail,
    });
    store.appendEvent({
      taskId: task.id,
      type: 'UserKnowledgeToolReleased',
      payload: event({ requestId, attemptId }),
    });
    store.appendEvent({
      taskId: task.id,
      type: 'UserKnowledgeToolSettled',
      payload: event({
        requestId,
        resultArtifactHash: resultHash,
        status: 'OK',
        current: true,
        ...binding,
      }),
    });
    const source: ResearchSource = {
      id: 'source-' + index,
      kind: 'KNOWLEDGE',
      toolRequestId: requestId,
      toolReceiptArtifactHash: receiptHash,
      toolResultArtifactHash: resultHash,
      artifactHash: doc.artifactHash,
      offsetBytes,
      bytesLength: Math.min(
        result.payload.bytesRead,
        published.manifests[documentIndex]!.manifest.pages.find(
          (p) => p.startBytes <= offsetBytes && p.endBytes > offsetBytes,
        )?.endBytes! - offsetBytes,
      ),
      knowledge: {
        collectionId: binding.collectionId,
        generationHash: binding.generationHash,
        documentId: doc.id,
      },
    };
    return { source, result, receipt, request, turn, operation };
  };
  const resolver = (limits: ConstructorParameters<typeof ResearchSourceResolver>[3] = {}) =>
    new ResearchSourceResolver(store, artifacts, store.getRecord<Task>('task', task.id)!, limits);
  const rewrite = (
    record: ReturnType<typeof read>,
    change: (result: KnowledgeToolResult) => void,
  ) => {
    const result = structuredClone(record.result);
    change(result);
    const resultArtifactHash = artifacts.put(canonicalJson(result)).hash;
    const receiptArtifactHash = artifacts.put(
      canonicalJson({ ...record.receipt, resultArtifactHash }),
    ).hash;
    store.putRecord('user-tool-request', record.request.id, {
      ...record.request,
      resultArtifactHash,
      receiptArtifactHash,
    });
    store.appendEvent({
      taskId: task.id,
      type: 'UserKnowledgeToolSettled',
      payload: {
        detail: { requestId: record.request.id, resultArtifactHash, status: 'OK', current: true },
      },
    });
    return {
      ...record.source,
      toolResultArtifactHash: resultArtifactHash,
      toolReceiptArtifactHash: receiptArtifactHash,
    };
  };
  const authoritySnapshot = () =>
    canonicalJson({
      records: store.db.prepare('SELECT kind,id,json FROM records ORDER BY kind,id').all(),
      events: store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
      receipts: store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    });
  return {
    directory,
    store,
    artifacts,
    inputs,
    task,
    grant,
    binding,
    generation,
    published,
    read,
    resolver,
    rewrite,
    authoritySnapshot,
  };
}

describe('PDF to Metis source-integrity verification', () => {
  it('verifies actual root-read Chinese bytes, frozen original SHA and physical page zero without scientific PASS', () => {
    const f = fixture(),
      record = f.read(),
      resolver = f.resolver(),
      before = f.authoritySnapshot();
    const source = { ...record.source, bytesLength: 9, quoteHash: hash('第一页') };
    const result = resolver.verifySource(source);
    expect(result).toMatchObject({
      status: 'PASS',
      observed: {
        text: '第一页',
        contentHash: hash('第一页'),
        pdf: {
          originalHash: f.inputs[0]!.originalHash,
          extractionHash: f.published.manifests[0]!.extractionHash,
          pageCount: 2,
          spans: [{ pageIndex: 0, startBytes: 0, endBytes: 9, pageStartBytes: 0, pageEndBytes: 9 }],
        },
      },
    });
    expect(result.reason).toContain('source integrity only');
    expect(result.reason).toContain('scientific conclusions were not checked');
    const pageHash = f.published.manifests[0]!.manifest.pages[0]!.textArtifactHash!;
    expect(result.scopeArtifactHashes).toEqual(
      expect.arrayContaining([
        f.inputs[0]!.originalHash,
        f.published.manifests[0]!.extractionHash,
        pageHash,
        record.source.artifactHash,
        f.binding.generationHash,
      ]),
    );
    expect(resolver.stats()).toMatchObject({
      pdfOriginalBytes: f.inputs[0]!.originalSize,
      pdfOriginalReads: 1,
    });
    expect(f.authoritySnapshot()).toBe(before);
  });
  it('maps the second physical page from actual text ranges rather than displayed labels or headings', () => {
    const f = fixture(),
      page = f.published.manifests[0]!.manifest.pages[1]!,
      record = f.read(0, page.startBytes);
    const result = f.resolver().verifySource(record.source);
    expect(result).toMatchObject({
      status: 'PASS',
      observed: { pdf: { spans: [{ pageIndex: 1, pageStartBytes: 0 }] } },
    });
    expect(result.observed?.pdf).not.toHaveProperty('pageLabel');
  });
  it('refuses synthetic-only and cross-page quotations while retaining a valid subspan of the same read', () => {
    const f = fixture(),
      record = f.read(),
      first = f.published.manifests[0]!.manifest.pages[0]!,
      resolver = f.resolver();
    expect(
      resolver.verifySource({
        ...record.source,
        offsetBytes: first.endBytes,
        bytesLength: Buffer.byteLength(PDF_TEXT_SEPARATOR),
      }).status,
    ).toBe('FAIL');
    expect(
      resolver.verifySource({ ...record.source, offsetBytes: first.endBytes - 1, bytesLength: 5 })
        .status,
    ).toBe('FAIL');
    expect(resolver.stats()).not.toHaveProperty('pdfOriginalReads');
    expect(resolver.verifySource({ ...record.source, bytesLength: 9 }).status).toBe('PASS');
  });
  it('allows a small citation from a derived file larger than the legacy 1MiB bound with raw I/O separately metered', () => {
    const f = fixture({
        texts: ['x'.repeat(1024 * 1024), 'y'.repeat(800000)],
        originalBytes: PDF_LIMITS.originalBytes,
      }),
      record = f.read();
    const resolver = f.resolver(),
      result = resolver.verifySource({ ...record.source, bytesLength: 12 });
    expect(result.status).toBe('PASS');
    expect(f.generation.documents[0]!.size).toBeGreaterThan(RESEARCH_SOURCE_READ_LIMITS.fileBytes);
    expect(resolver.stats().scannedBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(resolver.stats()).toMatchObject({
      pdfOriginalBytes: 16 * 1024 * 1024,
      pdfOriginalReads: 1,
    });
  });
  it('caches a successful original by hash once per check across several quotations and independent source descriptors', () => {
    const f = fixture(),
      record = f.read(),
      resolver = f.resolver(),
      spy = vi.spyOn(f.artifacts, 'read');
    for (let index = 0; index < 12; index++)
      expect(
        resolver.verifySource({ ...record.source, id: `citation-${index}`, bytesLength: 9 }).status,
      ).toBe('PASS');
    expect(spy.mock.calls.filter(([value]) => value === f.inputs[0]!.originalHash)).toHaveLength(1);
    expect(resolver.stats().pdfOriginalReads).toBe(1);
    const independent = f.resolver();
    expect(independent.verifySource({ ...record.source, bytesLength: 9 }).status).toBe('PASS');
    expect(spy.mock.calls.filter(([value]) => value === f.inputs[0]!.originalHash)).toHaveLength(2);
  });
  it.each(['bytes', 'reads'])(
    'enforces a tightened independent PDF %s allocation without enlarging the legacy text budget',
    (limit) => {
      const f = fixture({ originals: 2 }),
        first = f.read(0),
        second = f.read(1),
        resolver = f.resolver(
          limit === 'bytes' ? { maxPdfOriginalBytes: 128 } : { maxPdfOriginalReads: 1 },
        );
      expect(resolver.verifySource(first.source).status).toBe('PASS');
      expect(resolver.verifySource(second.source).status).toBe('INCONCLUSIVE');
      expect(resolver.stats()).toMatchObject({ pdfOriginalBytes: 128, pdfOriginalReads: 1 });
      expect(resolver.stats().scannedBytes).toBeLessThanOrEqual(RESEARCH_SOURCE_READ_LIMITS.bytes);
      expect(() =>
        f.resolver({ maxPdfOriginalBytes: RESEARCH_PDF_ORIGINAL_READ_LIMITS.bytes + 1 }),
      ).toThrow('INVALID_RESEARCH_PDF_READ_BUDGET');
      expect(() =>
        f.resolver({ maxPdfOriginalReads: RESEARCH_PDF_ORIGINAL_READ_LIMITS.reads + 1 }),
      ).toThrow('INVALID_RESEARCH_PDF_READ_BUDGET');
      expect(f.resolver({ maxPdfOriginalReads: 0 }).verifySource(first.source).status).toBe(
        'INCONCLUSIVE',
      );
    },
  );
  it.each(['missing', 'corrupt'])(
    'negative-caches %s original attempts and retains reserved usage, never scientific refutation',
    (kind) => {
      const f = fixture(),
        record = f.read(),
        path = join(f.artifacts.directory, f.inputs[0]!.originalHash);
      if (kind === 'missing') unlinkSync(path);
      else writeFileSync(path, 'corrupt original');
      const resolver = f.resolver(),
        spy = vi.spyOn(f.artifacts, 'read');
      for (let index = 0; index < 128; index++)
        expect(resolver.verifySource({ ...record.source, id: `failed-${index}` }).status).toBe(
          'HARNESS_ERROR',
        );
      expect(spy.mock.calls.filter(([value]) => value === f.inputs[0]!.originalHash)).toHaveLength(
        1,
      );
      expect(resolver.stats()).toMatchObject({ pdfOriginalBytes: 128, pdfOriginalReads: 1 });
    },
  );
  it.each(['raw', 'page', 'aggregate', 'extraction', 'input'])(
    'rejects corrupt frozen %s material as HARNESS_ERROR',
    (kind) => {
      const f = fixture(),
        record = f.read(),
        manifest = f.published.manifests[0]!,
        generation = f.generation;
      if (generation.version !== 2) throw new Error('fixture');
      const victim =
        kind === 'raw'
          ? f.inputs[0]!.originalHash
          : kind === 'page'
            ? manifest.manifest.pages[0]!.textArtifactHash!
            : kind === 'aggregate'
              ? record.source.artifactHash
              : kind === 'extraction'
                ? manifest.extractionHash
                : generation.inputManifestHash;
      writeFileSync(join(f.artifacts.directory, victim), 'corrupt frozen artifact');
      expect(f.resolver().verifySource(record.source).status).toBe('HARNESS_ERROR');
    },
  );
  it.each(['revoked', 'version', 'reasoning', 'cluster', 'unknown-op'])(
    'does not promote %s sources or read original bytes',
    (kind) => {
      const f = fixture(),
        record = f.read();
      if (kind === 'revoked')
        f.store.putRecord('user-knowledge-grant', f.task.id, { ...f.grant, state: 'REVOKED' });
      if (kind === 'version')
        f.store.putRecord('user-knowledge-grant', f.task.id, {
          ...f.grant,
          authorizationVersion: 2,
        });
      if (kind === 'reasoning')
        f.store.putRecord('user-turn', record.turn.id, {
          ...record.turn,
          reasoning: { workUnitId: 'private' },
        });
      if (kind === 'cluster')
        f.store.putRecord('cluster-tool-scope', record.request.id, { scopeId: 'child' });
      if (kind === 'unknown-op')
        f.store.putRecord('operation', record.operation.id, {
          ...record.operation,
          actualCost: null,
        });
      const resolver = f.resolver(),
        spy = vi.spyOn(f.artifacts, 'read');
      expect(resolver.verifySource(record.source).status).toBe('FAIL');
      expect(spy.mock.calls.some(([value]) => value === f.inputs[0]!.originalHash)).toBe(false);
      expect(resolver.stats()).not.toHaveProperty('pdfOriginalBytes');
    },
  );
  it('rejects a model-supplied physical page field and forged read page metadata despite valid CAS hashes', () => {
    const f = fixture(),
      record = f.read(),
      resolver = f.resolver();
    expect(
      resolver.verifySource({ ...record.source, physicalPage: 42 } as ResearchSource).status,
    ).toBe('FAIL');
    const forged = f.rewrite(record, (result) => {
      if (result.payload.kind !== 'read') throw new Error('fixture');
      result.payload.pdfSpans![0]!.pageIndex = 1;
      result.sourceRefs[0]!.pdfSpans![0]!.pageIndex = 1;
    });
    expect(f.resolver().verifySource(forged).status).toBe('FAIL');
  });
  it('rechecks current authorization even after a cached PDF PASS and never borrows the raw budget for text', () => {
    const f = fixture(),
      record = f.read(),
      resolver = f.resolver();
    expect(resolver.verifySource(record.source).status).toBe('PASS');
    f.store.putRecord('user-knowledge-grant', f.task.id, { ...f.grant, state: 'REVOKED' });
    const spy = vi.spyOn(f.artifacts, 'read');
    expect(resolver.verifySource(record.source).status).toBe('FAIL');
    expect(spy).not.toHaveBeenCalled();
    f.store.putRecord('user-knowledge-grant', f.task.id, f.grant);
    const textExhausted = f.resolver({ maxReadBytes: 0 });
    expect(textExhausted.verifySource(record.source).status).toBe('INCONCLUSIVE');
    expect(textExhausted.stats()).toEqual({ scannedBytes: 0, physicalReads: 0 });
  });
  it('does not accept apparently valid paired JSON extracted from a PDF as original observations', () => {
    const json = canonicalJson({
      version: 1,
      kind: 'paired-observations',
      rows: [{ id: 'a', baseline: 3, candidate: 2 }],
    });
    const f = fixture({ texts: [json] }),
      record = f.read(),
      resolver = f.resolver();
    expect(resolver.verifySource(record.source).status).toBe('PASS');
    const analysis: ResearchAnalysis = {
      id: 'metrics',
      kind: 'paired-metrics-v1',
      dataSourceId: record.source.id,
      protocol: { metric: 'MEAN_PAIRED_DIFFERENCE', missing: 'REJECT' },
      reported: { n: 1, baselineMean: 3, candidateMean: 2, meanDifference: -1 },
    };
    expect(resolver.verifyAnalysis(analysis, [record.source])).toMatchObject({
      status: 'INCONCLUSIVE',
      reason: expect.stringContaining('original JSON data file'),
    });
  });
  it('actor-built source choices exclude synthetic bytes and do not assert raw-integrity PASS', () => {
    const f = fixture(),
      record = f.read(),
      resolver = f.resolver(),
      before = f.authoritySnapshot();
    const roster = resolver.listRegisteredSources();
    expect(roster.items).toHaveLength(1);
    expect(roster.items[0]!.label).toContain('PDF物理页 1');
    expect(roster.items[0]!.source.bytesLength).toBe(
      f.published.manifests[0]!.manifest.pages[0]!.textBytes,
    );
    expect(roster.items[0]!.source.offsetBytes).toBe(0);
    expect(resolver.stats()).not.toHaveProperty('pdfOriginalReads');
    expect(f.resolver().verifySource(roster.items[0]!.source).status).toBe('PASS');
    expect(f.authoritySnapshot()).toBe(before);
    expect(record.result.payload.kind).toBe('read');
  });
  it('stores strict physical-page observations and independent raw-read usage in check and final limited-delivery receipts', () => {
    const f = fixture(),
      record = f.read();
    const candidateHash = f.artifacts.put(
      canonicalJson(
        WorkProposalSchema.parse({
          version: 1,
          kind: 'candidate',
          message: 'A scoped report with limitations.',
          frontier: { summary: 'Report', nextSteps: [], unresolved: [] },
        }),
      ),
    ).hash;
    const candidate = {
      turnId: 'candidate-turn',
      artifactHash: candidateHash,
      inputVersion: 1,
      contractVersion: 1,
    };
    const host: ResearchHost = {
      task: () => f.store.getRecord<Task>('task', f.task.id)!,
      state: () => ({ candidate }) as UserTaskState,
      quiescent: () => null,
      save: (task, event, payload) => {
        task.revision++;
        f.store.putRecord('task', task.id, task);
        f.store.appendEvent({ taskId: task.id, type: event, payload });
      },
      createResolver: (task) => new ResearchSourceResolver(f.store, f.artifacts, task),
    };
    const authority = new ResearchAuthority(f.store, f.artifacts, host);
    let view = authority.enable({
      taskId: f.task.id,
      expectedRevision: host.task(f.task.id).revision,
      reason: 'User explicitly requires source provenance.',
    });
    const draft: ResearchDraft = {
      title: 'Scoped PDF report',
      claims: [
        {
          id: 'claim',
          revision: 1,
          text: 'A declared literature claim, not mechanically proven.',
          type: 'LITERATURE',
          scope: 'This frozen source',
          assumptions: [],
          dependsOn: [],
          required: true,
        },
      ],
      sources: [record.source],
      analyses: [],
      links: [
        {
          id: 'link',
          claimId: 'claim',
          evidence: { kind: 'SOURCE', sourceId: record.source.id },
          relation: 'SUPPORTS',
          rationale: 'User-declared relation; semantic support not checked.',
        },
      ],
      unresolved: [],
    };
    view = authority.propose({
      taskId: f.task.id,
      expectedRevision: host.task(f.task.id).revision,
      expectedPolicyRevision: view.policy!.revision,
      dossierId: 'dossier',
      expectedDossierRevision: 0,
      draft,
    });
    const ref = {
      id: view.dossier!.id,
      revision: view.dossier!.revision,
      artifactHash: view.dossier!.artifactHash,
    };
    view = authority.check({
      taskId: f.task.id,
      expectedRevision: host.task(f.task.id).revision,
      expectedPolicyRevision: view.policy!.revision,
      dossier: ref,
    });
    expect(view.check).toMatchObject({
      deliveryEligible: true,
      usage: { pdfOriginalBytes: 128, pdfOriginalReads: 1 },
      items: expect.arrayContaining([
        expect.objectContaining({
          targetKind: 'SOURCE',
          observed: expect.objectContaining({
            pdf: expect.objectContaining({ spans: [expect.objectContaining({ pageIndex: 0 })] }),
          }),
        }),
        expect.objectContaining({
          targetKind: 'CLAIM',
          coverage: 'REQUIRED_EVIDENCE_PRESENT',
          status: 'PASS',
        }),
      ]),
    });
    expect(view.check!.items[0]!.observed).not.toHaveProperty('text');
    expect(view.check!.unknownCoverage).toEqual(RESEARCH_UNKNOWN_COVERAGE);
    const receipt = authority.verifyDelivery(host.task(f.task.id), candidate, {
      policyRevision: view.policy!.revision,
      dossier: ref,
      checkId: view.check!.id,
      acknowledgedUnknownCoverage: [...RESEARCH_UNKNOWN_COVERAGE],
      acknowledgedUnresolvedIds: [],
      acknowledgedHypothesisIds: [],
    });
    expect(receipt).toMatchObject({
      assurance: 'human-reviewed-delivery-with-limited-check-coverage',
      verificationUsage: { pdfOriginalBytes: 128, pdfOriginalReads: 1 },
    });
    expect(host.task(f.task.id).status).toBe('READY');
  });
  it('strictly bounds optional raw statistics without silently changing old two-field usage', () => {
    expect(ResearchReadUsageSchema.parse({ scannedBytes: 7, physicalReads: 2 })).toEqual({
      scannedBytes: 7,
      physicalReads: 2,
    });
    for (const raw of [
      { pdfOriginalBytes: 1 },
      { pdfOriginalReads: 1 },
      { pdfOriginalBytes: 64 * 1024 * 1024 + 1, pdfOriginalReads: 1 },
      { pdfOriginalBytes: 1, pdfOriginalReads: 65 },
      { pdfOriginalBytes: -1, pdfOriginalReads: 1 },
    ])
      expect(
        ResearchReadUsageSchema.safeParse({ scannedBytes: 0, physicalReads: 0, ...raw }).success,
      ).toBe(false);
    const result = {
      taskId: 'task',
      research: { policyRevision: 1, policyArtifactHash: hash('policy') },
      status: 'ERROR',
      scannedBytes: 1,
      physicalReads: 1,
      pdfOriginalBytes: 128,
      pdfOriginalReads: 1,
      payload: { kind: 'error', code: 'BROKEN', message: 'No conclusion' },
    };
    expect(ResearchToolResultSchema.parse(result)).toEqual(result);
    expect(
      ResearchToolResultSchema.safeParse({ ...result, scannedBytes: 8 * 1024 * 1024 + 1 }).success,
    ).toBe(false);
  });
});
