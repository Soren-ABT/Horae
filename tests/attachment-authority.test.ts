import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store, ArtifactStore } from '../packages/storage/src/index.js';
import { canonicalJson, TaskSchema, OperationSchema } from '../packages/contracts/src/index.js';
import {
  ToolCapabilityManifestSchema,
  WorkProposalSchema,
} from '../packages/contracts/src/user-task.js';
import { KnowledgeToolReceiptSchema } from '../packages/contracts/src/user-knowledge.js';
import { ResearchSourceResolver } from '../packages/kernel/src/research-sources.js';
import { PDF_KNOWLEDGE_EXTRACTOR } from '../packages/contracts/src/pdf.js';
import {
  KnowledgeGenerationSchema,
  KnowledgeSummarySchema,
  KnowledgeBindingSchema,
} from '../packages/contracts/src/knowledge.js';
import { TaskAttachmentAuthority } from '../packages/kernel/src/attachment-state.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import { validatePreparedSelections } from '../packages/kernel/src/prepared-attachments.js';
import { KnowledgeCorpus, validateKnowledgeResult } from '../packages/knowledge/src/corpus.js';
import { expectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import type {
  AttachmentSelection,
  PreparedAttachmentItem,
} from '../packages/contracts/src/attachments.js';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const fixtures: Array<{ root: string; store: Store }> = [];
afterEach(() => {
  for (const { root, store } of fixtures.splice(0)) {
    store.close();
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-attachment-authority-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'horae-attachment-authority-')),
    store = new Store(root),
    artifacts = new ArtifactStore(root),
    knowledge = new KnowledgeAuthority(store, artifacts);
  fixtures.push({ root, store });
  const task = TaskSchema.parse({
    id: 'task',
    title: 'Attachment scope',
    mode: 'research',
    revision: 1,
    inputVersion: 1,
    contractVersion: 1,
    ownerEpoch: 1,
    authorizationVersion: 1,
    allowedCapabilities: ['model.generate', 'knowledge.read', 'knowledge.search'],
    status: 'READY',
    stopReason: null,
    budgetLimit: 1000,
    budgetUnit: 'fixture',
    spent: 0,
    criteria: [{ id: 'review', description: 'Human delivery', checkerId: 'human.review' }],
    frontier: { summary: '', nextSteps: [], unresolved: [] },
    modelBinding: { provider: 'mock', model: 'fixture', revision: 1 },
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
  });
  store.putRecord('task', task.id, task);
  store.putRecord('user-root', task.id, { taskId: task.id });
  const attachments = new TaskAttachmentAuthority(store, artifacts, {
    task: (taskId) => TaskSchema.parse(store.getRecord('task', taskId)),
    assertOwner: () => {},
  });
  const collection = (id: string, names = ['a.md', 'b.md']) => {
    const documents = names.sort().map((path) => {
      const body = artifacts.put('# ' + path + '\nneedle ' + path);
      return {
        id: hash(path),
        path,
        title: path,
        artifactHash: body.hash,
        size: body.size,
        mediaType: 'text/markdown' as const,
        provenance: 'user-imported-text' as const,
        extractor: 'utf8-identity-v1' as const,
      };
    });
    const generation = KnowledgeGenerationSchema.parse({
      version: 1,
      kind: 'knowledge-generation',
      collectionId: id,
      label: id,
      createdAt: '2026-11-01T00:00:00.000Z',
      previousGenerationHash: null,
      sourceManifestHash: artifacts.put('{}').hash,
      consistency: 'per-file-capture',
      indexVersion: 'unicode-bm25-v1',
      documents,
      totalBytes: documents.reduce((n, d) => n + d.size, 0),
      excludedCount: 0,
      partial: false,
    });
    const generationHash = artifacts.put(canonicalJson(generation)).hash,
      catalog = expectedKnowledgeCatalog(),
      summary = KnowledgeSummarySchema.parse({
        id,
        label: id,
        generationHash,
        previousGenerationHash: null,
        createdAt: generation.createdAt,
        documentCount: documents.length,
        totalBytes: generation.totalBytes,
        excludedCount: 0,
        partial: false,
        profile: catalog.profile,
      }),
      binding = { collectionId: id, generationHash, catalogHash: catalog.catalogHash };
    return { summary, catalog, binding, documents };
  };
  let prepIndex = 0;
  const prepare = (
    source: ReturnType<typeof collection>,
    indices = [0],
    privateCollection = false,
  ) => {
    const requestId = 'prepare-' + ++prepIndex,
      items: PreparedAttachmentItem[] = indices.map((index) => {
        const document = source.documents[index]!;
        return {
          id: 'item-' + index,
          fileName: document.path,
          originalHash: document.artifactHash,
          originalSize: document.size,
          binding: source.binding,
          document,
        };
      });
    const manifestHash = artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'message-attachment-manifest',
        requestId,
        createdAt: '2026-11-01T00:00:00.000Z',
        items,
        failedItems: [],
      }),
    ).hash;
    store.putRecord('prepared-attachment', requestId, { requestId, manifestHash });
    if (privateCollection) {
      knowledge.validateRegistration({ summary: source.summary, catalog: source.catalog });
      const key = source.summary.id + ':' + source.summary.generationHash;
      store.putRecord('attachment-generation-index', key, { requestId, manifestHash });
      store.putRecord('attachment-collection', requestId + ':' + key, {
        requestId,
        manifestHash,
        summary: source.summary,
        catalog: source.catalog,
      });
    } else knowledge.register({ summary: source.summary, catalog: source.catalog });
    return {
      selection: {
        requestId,
        manifestHash,
        selectedItemIds: items.map((item) => item.id).sort(),
      } satisfies AttachmentSelection,
      items,
    };
  };
  const activate = (selection: AttachmentSelection, messageId?: string) =>
    store.transaction(() => {
      task.authorizationVersion++;
      store.putRecord('task', task.id, task);
      attachments.syncAuthorization(task);
      if (messageId)
        store.putRecord('user-message', messageId, {
          id: messageId,
          taskId: task.id,
          role: 'user',
        });
      return attachments.activate(
        task,
        [selection],
        messageId ? { kind: 'MESSAGE', messageId } : { kind: 'ROOT_GOAL' },
      );
    });
  return { root, store, artifacts, task, knowledge, attachments, collection, prepare, activate };
}
describe('message attachment authority and document-scoped retrieval', () => {
  it('verifies a real bounded read receipt from a private masked collection and checks revocation before any CAS read', () => {
    const f = fixture(),
      c = f.collection('private-research'),
      prepared = f.prepare(c, [0], true),
      association = f.activate(prepared.selection),
      binding = f.knowledge.resolveTaskBinding(f.task.id),
      document = c.documents[0]!;
    const call = {
        name: 'knowledge.read' as const,
        arguments: { documentId: document.id, offsetBytes: 0, maxBytes: 4096 },
      },
      proposal = WorkProposalSchema.parse({
        version: 1,
        kind: 'tool',
        message: 'Read the selected attachment.',
        frontier: { summary: 'Read', nextSteps: [], unresolved: [] },
        tool: call,
      }),
      proposalHash = f.artifacts.put(canonicalJson(proposal)).hash;
    const operationId = 'operation',
      turnId = 'turn',
      requestId = 'tool-' + hash(operationId + ':0'),
      argsHash = hash(canonicalJson(call));
    const capability = ToolCapabilityManifestSchema.parse({
        version: 1,
        policyVersion: 'user-tools-v2',
        taskId: f.task.id,
        turnId,
        inputVersion: 1,
        contractVersion: 1,
        authorizationVersion: f.task.authorizationVersion,
        snapshotId: null,
        manifestHash: null,
        workspaceId: null,
        revisionHash: null,
        knowledge: binding,
        allowedTools: ['knowledge.read'],
        schemaHash: '0'.repeat(64),
        remainingCalls: 1000,
        remainingResultBytes: 1000000,
        remainingScannedBytes: 1000000,
      }),
      capabilityHash = f.artifacts.put(canonicalJson(capability)).hash;
    f.store.putRecord(
      'operation',
      operationId,
      OperationSchema.parse({
        id: operationId,
        taskId: f.task.id,
        attemptId: 'model-attempt',
        ownerEpoch: 1,
        authorizationVersion: f.task.authorizationVersion,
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
      }),
    );
    f.store.putRecord('user-run', 'run', {
      id: 'run',
      taskId: f.task.id,
      inputVersion: 1,
      contractVersion: 1,
      state: 'STOPPED',
      reason: 'STEP_LIMIT',
      maxSteps: 1,
      stepsAllocated: 1,
      runtimeOwnerEpoch: 1,
    });
    f.store.putRecord('user-turn', turnId, {
      id: turnId,
      taskId: f.task.id,
      runId: 'run',
      ordinal: 1,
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
    });
    const result = new KnowledgeCorpus(
        f.artifacts.directory,
        binding.generationHash,
        binding.documentIds,
      ).execute(call),
      resultHash = f.artifacts.put(canonicalJson(result)).hash;
    const receipt = KnowledgeToolReceiptSchema.parse({
        version: 1,
        executorVersion: 'builtin-knowledge-mcp-v1',
        requestId,
        attemptId: 'attempt',
        argsHash,
        knowledge: binding,
        resultArtifactHash: resultHash,
      }),
      receiptHash = f.artifacts.put(canonicalJson(receipt)).hash;
    f.store.putRecord('user-tool-request', requestId, {
      id: requestId,
      taskId: f.task.id,
      sourceTurnId: turnId,
      sourceOperationId: operationId,
      sourceProposalHash: proposalHash,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: f.task.authorizationVersion,
      snapshotId: binding.collectionId,
      manifestHash: binding.generationHash,
      capabilityManifestHash: capabilityHash,
      call,
      knowledge: binding,
      argsHash,
      state: 'SUCCEEDED',
      reason: null,
      attemptId: 'attempt',
      attempt: 1,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
      resultArtifactHash: resultHash,
      receiptArtifactHash: receiptHash,
      resultStatus: 'OK',
      consumedByTurn: null,
    });
    const envelope = (detail: unknown) => ({
      revision: 1,
      inputVersion: 1,
      contractVersion: 1,
      ownerEpoch: 1,
      authorizationVersion: f.task.authorizationVersion,
      detail,
    });
    f.store.appendEvent({
      taskId: f.task.id,
      type: 'UserKnowledgeToolReleased',
      payload: envelope({ requestId, attemptId: 'attempt', name: call.name }),
    });
    f.store.appendEvent({
      taskId: f.task.id,
      type: 'UserKnowledgeToolSettled',
      payload: envelope({ requestId, resultArtifactHash: resultHash, status: 'OK', current: true }),
    });
    const source = {
      id: 'source',
      kind: 'KNOWLEDGE' as const,
      toolRequestId: requestId,
      toolReceiptArtifactHash: receiptHash,
      toolResultArtifactHash: resultHash,
      artifactHash: document.artifactHash,
      offsetBytes: 0,
      bytesLength: document.size,
      knowledge: {
        collectionId: binding.collectionId,
        generationHash: binding.generationHash,
        documentId: document.id,
      },
    };
    const resolver = new ResearchSourceResolver(f.store, f.artifacts, f.task);
    expect(resolver.verifySource(source).status).toBe('PASS');
    unlinkSync(f.artifacts.pathFor(prepared.selection.manifestHash));
    expect(
      new ResearchSourceResolver(f.store, f.artifacts, f.task).verifySource(source).status,
    ).toBe('HARNESS_ERROR');
    const spy = vi.spyOn(f.artifacts, 'read');
    f.attachments.revoke(f.task, association.id);
    expect(resolver.verifySource(source).status).toBe('FAIL');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
  it('keeps the primary library and adds an exact private document grant without publishing it', () => {
    const f = fixture(),
      primary = f.collection('library'),
      privateSource = f.collection('private'),
      p = f.prepare(primary),
      a = f.prepare(privateSource, [1], true);
    f.store.putRecord('user-knowledge-grant', f.task.id, {
      taskId: f.task.id,
      ...primary.binding,
      state: 'ACTIVE',
      authorizationVersion: 1,
    });
    f.activate(a.selection);
    const grant = f.knowledge.grant(f.task.id)!;
    grant.authorizationVersion = f.task.authorizationVersion;
    f.store.putRecord('user-knowledge-grant', f.task.id, grant);
    expect(f.knowledge.authorizedBindings(f.task.id)).toEqual(
      expect.arrayContaining([
        primary.binding,
        { ...privateSource.binding, documentIds: [privateSource.documents[1]!.id] },
      ]),
    );
    expect(f.knowledge.list({}).collections.map((item) => item.id)).toEqual(['library']);
    expect(f.knowledge.library({ query: 'private' }).items).toEqual([]);
    const target = {
      collectionId: privateSource.binding.collectionId,
      generationHash: privateSource.binding.generationHash,
    };
    expect(() => f.knowledge.page(target)).toThrow(/not registered/);
    expect(() =>
      f.knowledge.document({
        ...target,
        documentId: privateSource.documents[1]!.id,
        scope: { kind: 'LIBRARY' },
      }),
    ).toThrow(/not registered/);
    expect(
      f.knowledge.document({
        ...target,
        documentId: privateSource.documents[1]!.id,
        scope: {
          kind: 'ATTACHMENT',
          requestId: a.selection.requestId,
          manifestHash: a.selection.manifestHash,
          itemId: 'item-1',
        },
      }),
    ).toBeDefined();
    expect(() => f.knowledge.resolveTaskBinding(f.task.id)).toThrow(/Select one exact/);
    expect(f.attachments.list(f.task.id)[0]!.target).toEqual({ kind: 'ROOT_GOAL' });
    expect(p.selection).toBeDefined();
  });
  it('shrinks back to attached documents after primary revocation and refuses unselected reads', () => {
    const f = fixture(),
      c = f.collection('shared'),
      p = f.prepare(c, [0]);
    f.activate(p.selection);
    f.store.putRecord('user-knowledge-grant', f.task.id, {
      taskId: f.task.id,
      ...c.binding,
      state: 'ACTIVE',
      authorizationVersion: f.task.authorizationVersion,
    });
    expect(f.knowledge.resolveTaskBinding(f.task.id)).toEqual(c.binding);
    const grant = f.knowledge.grant(f.task.id)!;
    grant.state = 'REVOKED';
    f.store.putRecord('user-knowledge-grant', f.task.id, grant);
    expect(f.knowledge.resolveTaskBinding(f.task.id).documentIds).toEqual([c.documents[0]!.id]);
    expect(() =>
      f.knowledge.document({
        collectionId: c.binding.collectionId,
        generationHash: c.binding.generationHash,
        documentId: c.documents[1]!.id,
        scope: {
          kind: 'TASK',
          taskId: f.task.id,
          expectedAuthorizationVersion: f.task.authorizationVersion,
        },
      }),
    ).toThrow(/outside/);
    expect(f.knowledge.bindingAuthorized(f.task.id, c.binding)).toBe(false);
    expect(
      f.knowledge.bindingAuthorized(f.task.id, { ...c.binding, documentIds: [c.documents[0]!.id] }),
    ).toBe(true);
  });
  it('filters before indexing: corrupt unselected body is never read and cannot affect rankings or evidence', () => {
    const f = fixture(),
      c = f.collection('scoped'),
      p = f.prepare(c, [0]);
    f.activate(p.selection);
    unlinkSync(f.artifacts.pathFor(c.documents[1]!.artifactHash));
    const binding = f.knowledge.resolveTaskBinding(f.task.id),
      corpus = new KnowledgeCorpus(
        f.artifacts.directory,
        c.binding.generationHash,
        binding.documentIds,
      );
    const call = {
        name: 'knowledge.search' as const,
        arguments: { query: 'needle', cursor: 0, limit: 20 },
      },
      result = corpus.execute(call);
    expect(result.sourceRefs.map((ref) => ref.documentId)).toEqual([c.documents[0]!.id]);
    expect(result.scannedBytes).toBe(c.documents[0]!.size);
    expect(validateKnowledgeResult(f.root, binding, call, result)).toEqual(result);
    expect(
      corpus.execute({
        name: 'knowledge.read',
        arguments: { documentId: c.documents[1]!.id, offsetBytes: 0, maxBytes: 4096 },
      }).status,
    ).toBe('ERROR');
    expect(
      () => new KnowledgeCorpus(f.artifacts.directory, c.binding.generationHash, [hash('unknown')]),
    ).toThrow(/SCOPE/);
  });
  it('intersects a frozen document mask and never expands it after another message attaches material', () => {
    const f = fixture(),
      c = f.collection('same'),
      first = f.prepare(c, [0]);
    f.activate(first.selection);
    const frozen = f.knowledge.authorizedBindings(f.task.id),
      next = f.prepare(c, [1]);
    f.activate(next.selection, 'message-2');
    expect(f.knowledge.resolveTaskBinding(f.task.id, c.binding).documentIds).toEqual(
      c.documents.map((document) => document.id).sort(),
    );
    expect(
      f.knowledge.resolveTaskBinding(f.task.id, c.binding, undefined, frozen).documentIds,
    ).toEqual([c.documents[0]!.id]);
    expect(() =>
      f.knowledge.resolveTaskBinding(f.task.id, c.binding, c.documents[1]!.id, frozen),
    ).toThrow(/outside/);
  });
  it('keeps association originals immutable and revocation changes access without deleting history', () => {
    const f = fixture(),
      c = f.collection('docs'),
      p = f.prepare(c),
      association = f.activate(p.selection),
      original = f.artifacts.read(association.artifactHash);
    expect(f.attachments.activate(f.task, [p.selection], { kind: 'ROOT_GOAL' }).id).toBe(
      association.id,
    );
    const another = f.prepare(c, [1]);
    expect(() =>
      f.attachments.activate(f.task, [another.selection], { kind: 'ROOT_GOAL' }),
    ).toThrow(/another frozen/);
    f.task.authorizationVersion++;
    f.store.putRecord('task', f.task.id, f.task);
    f.attachments.revoke(f.task, association.id);
    expect(f.knowledge.authorizedBindings(f.task.id)).toEqual([]);
    expect(f.attachments.list(f.task.id)[0]!.state).toBe('REVOKED');
    expect(f.artifacts.read(association.artifactHash)).toEqual(original);
  });
  it('does not parse foreign task metadata or let known unregistered hashes grant access', () => {
    const f = fixture(),
      c = f.collection('orphan');
    f.store.putRecord('task-attachment', 'foreign', { taskId: 'other', bad: 'unparseable' });
    expect(f.attachments.list(f.task.id)).toEqual([]);
    expect(f.knowledge.authorizedBindings(f.task.id)).toEqual([]);
    expect(() => f.knowledge.validateBinding(c.binding)).toThrow(/not registered/);
  });
  it('rejects changed preparation pointers, unknown selected IDs and missing originals before activation', () => {
    const f = fixture(),
      c = f.collection('source'),
      p = f.prepare(c);
    expect(() =>
      validatePreparedSelections(f.store, f.artifacts, [
        { ...p.selection, selectedItemIds: ['missing'] },
      ]),
    ).toThrow(/successful/);
    expect(() =>
      validatePreparedSelections(f.store, f.artifacts, [
        { ...p.selection, manifestHash: 'f'.repeat(64) },
      ]),
    ).toThrow(/exact prepared/);
    unlinkSync(f.artifacts.pathFor(c.documents[0]!.artifactHash));
    expect(() => f.activate(p.selection)).toThrow();
    expect(f.attachments.list(f.task.id)).toEqual([]);
  });
  it('rejects cross-batch byte overflow before any original read, even when individual frozen metadata batches fit', () => {
    const f = fixture(),
      originalHash = 'e'.repeat(64),
      selections: AttachmentSelection[] = [],
      catalog = expectedKnowledgeCatalog();
    for (const [group, count] of [
      [0, 3],
      [1, 2],
    ] as const) {
      const requestId = 'over-cap-' + group,
        aggregate = f.artifacts.put(''),
        documents = Array.from({ length: count }, (_, index) => {
          const path = `${group}-${index}.pdf`;
          return {
            id: hash(path),
            path,
            title: path,
            artifactHash: aggregate.hash,
            size: 0,
            mediaType: 'application/pdf' as const,
            provenance: 'user-imported-pdf' as const,
            extractor: PDF_KNOWLEDGE_EXTRACTOR,
            origin: {
              originalHash,
              originalSize: 16 * 1024 * 1024,
              extractionHash: 'd'.repeat(64),
              pageCount: 1,
              coverage: {
                extractedPages: 0,
                noTextPages: 1,
                failedPages: 0,
                notAttemptedPages: 0,
                limitExceededPages: 0,
                complete: false,
              },
            },
          };
        });
      const inputManifestHash = f.artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'pdf-input-manifest',
          totalBytes: count * 16 * 1024 * 1024,
          files: documents.map((document) => ({
            path: document.path,
            originalHash,
            originalSize: 16 * 1024 * 1024,
          })),
        }),
      ).hash;
      const generation = KnowledgeGenerationSchema.parse({
          version: 2,
          kind: 'knowledge-generation',
          collectionId: requestId,
          label: requestId,
          createdAt: '2026-11-01T00:00:00.000Z',
          previousGenerationHash: null,
          inputManifestHash,
          consistency: 'per-file-capture',
          indexVersion: 'unicode-bm25-v1',
          documents,
          totalBytes: 0,
          excludedCount: 0,
          partial: true,
        }),
        generationHash = f.artifacts.put(canonicalJson(generation)).hash;
      const binding = { collectionId: requestId, generationHash, catalogHash: catalog.catalogHash },
        summary = KnowledgeSummarySchema.parse({
          id: requestId,
          label: requestId,
          generationHash,
          previousGenerationHash: null,
          createdAt: generation.createdAt,
          documentCount: count,
          totalBytes: 0,
          excludedCount: 0,
          partial: true,
          profile: catalog.profile,
        });
      // Deliberately damaged registered metadata: the quota rejection must precede attempts to open its absent original.
      f.store.putRecord('knowledge-collection', requestId + ':' + generationHash, {
        summary,
        catalog,
      });
      const items = documents.map((document, index) => ({
          id: 'item-' + index,
          fileName: document.path,
          originalHash,
          originalSize: 16 * 1024 * 1024,
          binding,
          document,
        })),
        manifestHash = f.artifacts.put(
          canonicalJson({
            version: 1,
            kind: 'message-attachment-manifest',
            requestId,
            createdAt: generation.createdAt,
            items,
            failedItems: [],
          }),
        ).hash;
      f.store.putRecord('prepared-attachment', requestId, { requestId, manifestHash });
      selections.push({ requestId, manifestHash, selectedItemIds: items.map((item) => item.id) });
    }
    const spy = vi.spyOn(f.artifacts, 'read');
    expect(() => f.attachments.validateSelections(f.task.id, selections)).toThrow(
      /aggregate byte allowance/,
    );
    expect(spy.mock.calls.some(([artifactHash]) => artifactHash === originalHash)).toBe(false);
    spy.mockRestore();
    expect(f.attachments.list(f.task.id)).toEqual([]);
  });
  it('catalog pages are exact authorized metadata, cursor changes on revocation and never claim read evidence', () => {
    const f = fixture(),
      c = f.collection('catalog'),
      a = f.prepare(c, [0, 1]);
    const association = f.activate(a.selection);
    const page = f.attachments.catalogPage(f.task.id, { limit: 1 });
    expect(page.total).toBe(2);
    expect(page.assurance).toBe('authorized-metadata-not-read-evidence');
    expect(
      f.attachments.catalogPage(f.task.id, {
        offset: page.nextOffset!,
        limit: 1,
        expectedCatalogHash: page.catalogHash,
      }).items,
    ).toHaveLength(1);
    const before = f.attachments.materialsHash(f.task.id);
    f.task.authorizationVersion++;
    f.store.putRecord('task', f.task.id, f.task);
    f.attachments.revoke(f.task, association.id);
    expect(f.attachments.materialsHash(f.task.id)).not.toBe(before);
    expect(() =>
      f.attachments.catalogPage(f.task.id, { expectedCatalogHash: page.catalogHash }),
    ).toThrow(/changed/);
  });
  it('filters scoped catalog rows before selecting the first sixteen metadata entries', () => {
    const f = fixture(),
      c = f.collection(
        'many',
        Array.from({ length: 20 }, (_, index) => String(index).padStart(2, '0') + '.md'),
      );
    const first = f.prepare(
      c,
      Array.from({ length: 16 }, (_, index) => index),
    );
    f.activate(first.selection);
    const next = f.prepare(c, [16, 17, 18, 19]);
    f.activate(next.selection, 'second');
    const mask = { ...c.binding, documentIds: [c.documents[15]!.id] };
    const page = f.attachments.catalogPage(f.task.id, { limit: 16 }, [mask]);
    expect(page.total).toBe(1);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ documentId: c.documents[15]!.id });
  });
  it('rejects unsorted, duplicate and empty document masks instead of normalizing request identity', () => {
    const f = fixture(),
      c = f.collection('mask');
    expect(KnowledgeBindingSchema.safeParse({ ...c.binding, documentIds: [] }).success).toBe(false);
    expect(
      KnowledgeBindingSchema.safeParse({
        ...c.binding,
        documentIds: [c.documents[0]!.id, c.documents[0]!.id],
      }).success,
    ).toBe(false);
    expect(
      KnowledgeBindingSchema.safeParse({
        ...c.binding,
        documentIds: c.documents
          .map((d) => d.id)
          .sort()
          .reverse(),
      }).success,
    ).toBe(false);
  });
});
