import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  type ManagerRead,
  type ContextBlock,
  type ContextJob,
  type ContextReadReceipt,
} from '../../contracts/src/context-management.js';

import { KNOWLEDGE_LIMITS } from '../../contracts/src/knowledge.js';

import type { ClusterScope } from '../../contracts/src/cluster.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { KnowledgeCorpus } from '../../knowledge/src/corpus.js';

import { ObjectAuthority } from './object-state.js';

import { ScopeHistoryAuthority } from './scope-history.js';
import { stageHistory } from './stage-recall.js';
import { contextDigest, readContextRange } from './context-candidates.js';

import { knowledgeDisclosures } from './context-reading.js';

import { memoryUtility } from './memory-selection.js';

import { MemoryQueryAuthority } from './memory-query.js';

import { ContextDocumentAuthority } from './context-documents.js';

import { ContextManagementState } from './context-management-state.js';
import { ContextManagementSearch } from './context-management-search.js';
/** Owns synchronous read dispatch, byte receipts and memory/history delivery. */
export class ContextManagementReads {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private state: Pick<
      ContextManagementState,
      'limits' | 'sourceDirectory' | 'checkKnowledge' | 'charge' | 'put'
    >,
  ) {}
  read(task: Task, job: ContextJob, request: ManagerRead, lastInBatch = true) {
    const limits = this.state.limits(job);
    if (job.readCalls >= limits.maxReadCalls)
      throw new HoraeError('CONTEXT_READ_LIMIT', 'Management read limit reached');
    job.readCalls++;
    switch (request.kind) {
      case 'SOURCE':
        this.source(task, job, request);
        break;
      case 'PDF_PAGE':
        this.pdfPage(task, job, request);
        break;
      case 'CANDIDATE_LIST':
        this.candidateList(task, job, request);
        break;
      case 'KNOWLEDGE_LIST':
        this.knowledgeList(task, job, request);
        break;
      case 'KNOWLEDGE_SEARCH':
        new ContextManagementSearch(this.store, this.artifacts, this.state).read(
          task,
          job,
          request,
          lastInBatch,
        );
        break;
      case 'MEMORY_QUERY':
        this.memoryQuery(task, job, request);
        break;
      default:
        this.history(task, job, request);
    }
    this.state.put(job);
  }
  private add(task: Task, job: ContextJob, block: ContextBlock, offset: number, maxBytes: number) {
    const limits = this.state.limits(job);
    block = this.state.sourceDirectory(task, job).source(block.blockId, block);
    let page;
    let scanned = block.lengthBytes;
    if (block.knowledge) {
      if (offset < block.offsetBytes || offset >= block.offsetBytes + block.lengthBytes)
        throw new HoraeError('CONTEXT_SOURCE_RANGE', 'Read is outside the issued knowledge block');
      const result = new KnowledgeCorpus(
        this.artifacts.directory,
        block.knowledge.generationHash,
        block.knowledge.documentIds,
      ).execute({
        name: 'knowledge.read',
        arguments: {
          documentId: block.knowledge.documentId,
          offsetBytes: offset,
          maxBytes: Math.min(
            maxBytes,
            KNOWLEDGE_LIMITS.readBytes,
            block.offsetBytes + block.lengthBytes - offset,
          ),
        },
      });
      this.state.charge(task, Buffer.byteLength(canonicalJson(result)), result.scannedBytes);
      if (result.payload.kind !== 'read')
        throw new HoraeError('CONTEXT_READ_FAILED', 'Knowledge page could not be read');
      const p = result.payload;
      const disclosure = knowledgeDisclosures(result, this.artifacts)[0];
      if (disclosure?.document) block.document = disclosure.document;
      page = {
        content: p.content,
        offsetBytes: p.offsetBytes,
        lengthBytes: p.bytesRead,
        contentHash: createHash('sha256').update(p.content).digest('hex'),
        nextOffsetBytes:
          p.offsetBytes + p.bytesRead < block.offsetBytes + block.lengthBytes
            ? p.offsetBytes + p.bytesRead
            : null,
      };
      if (p.origin)
        Object.assign(page, {
          provenance: {
            origin: p.origin,
            pdfSpans: p.pdfSpans!,
            includesSyntheticSeparator: p.includesSyntheticSeparator!,
          },
        });
    } else {
      page = readContextRange(this.artifacts, block, offset, maxBytes);
      this.state.charge(task, Buffer.byteLength(canonicalJson(page)), scanned);
    }
    if (job.readBytes + page.lengthBytes > limits.maxReadBytes)
      throw new HoraeError('CONTEXT_READ_LIMIT', 'Management byte limit reached');
    job.readBytes += page.lengthBytes;
    const id =
      'context-read-' +
      contextDigest({
        jobId: job.id,
        blockId: block.blockId,
        artifactHash: block.artifactHash,
        offsetBytes: page.offsetBytes,
        lengthBytes: page.lengthBytes,
      }).slice(0, 48);
    const receipt: ContextReadReceipt = {
      id,
      blockId: block.blockId,
      artifactHash: block.artifactHash,
      ...page,
      ...(block.document ? { document: block.document } : {}),
      ...(block.visual ? { visual: block.visual } : {}),
    };
    if (!job.reads.some((r) => r.id === id)) job.reads.push(receipt);
    this.store.putRecord('context-read-receipt', id, {
      ...receipt,
      jobId: job.id,
      consumer: job.consumer,
      authorizationVersion: job.authorizationVersion,
    });
  }
  private source(task: Task, job: ContextJob, request: Extract<ManagerRead, { kind: 'SOURCE' }>) {
    const limits = this.state.limits(job);

    const block = job.blocks.find(
      (b) => b.blockId === request.blockId && b.artifactHash === request.expectedArtifactHash,
    );
    if (!block)
      throw new HoraeError('CONTEXT_SOURCE_UNKNOWN', 'Read source is outside the issued directory');
    this.add(
      task,
      job,
      block,
      request.offsetBytes,
      Math.min(request.maxBytes, limits.maxReadBytes - job.readBytes),
    );
  }
  private pdfPage(
    task: Task,
    job: ContextJob,
    request: Extract<ManagerRead, { kind: 'PDF_PAGE' }>,
  ) {
    this.state.limits(job);

    const binding = job.knowledgeBindings.find((b) => b.collectionId === request.collectionId);
    if (!binding) throw new HoraeError('KNOWLEDGE_TARGET_REQUIRED', 'Select an issued collection');
    this.state.checkKnowledge(task, job, binding);
    job.feedback = canonicalJson(
      new ContextDocumentAuthority(this.store, this.artifacts).layout(job, request),
    );
    this.state.charge(task, Buffer.byteLength(job.feedback), Buffer.byteLength(job.feedback));
  }
  private candidateList(
    task: Task,
    job: ContextJob,
    request: Extract<ManagerRead, { kind: 'CANDIDATE_LIST' }>,
  ) {
    this.state.limits(job);

    if (request.offset > job.blocks.length)
      throw new HoraeError('CONTEXT_DIRECTORY_RANGE', 'Candidate offset exceeds the directory');
    const page = {
      candidates: job.blocks.slice(request.offset, request.offset + 16),
      total: job.blocks.length,
      nextOffset: request.offset + 16 < job.blocks.length ? request.offset + 16 : null,
    };
    job.feedback = canonicalJson(page);
    this.state.charge(task, Buffer.byteLength(job.feedback), 0);
  }
  private knowledgeList(
    task: Task,
    job: ContextJob,
    request: Extract<ManagerRead, { kind: 'KNOWLEDGE_LIST' }>,
  ) {
    this.state.limits(job);

    const bindings = job.knowledgeBindings.filter(
      (b) => !request.collectionId || b.collectionId === request.collectionId,
    );
    if (bindings.length !== 1)
      throw new HoraeError('KNOWLEDGE_TARGET_REQUIRED', 'Select one issued collectionId');
    const binding = bindings[0]!;
    this.state.checkKnowledge(task, job, binding);
    const corpus = new KnowledgeCorpus(
      this.artifacts.directory,
      binding.generationHash,
      binding.documentIds,
    );
    if (request.offset > corpus.generation.documents.length)
      throw new HoraeError('CONTEXT_DIRECTORY_RANGE', 'Knowledge offset exceeds the directory');
    const directory = corpus.generation.documents
      .slice(request.offset, request.offset + 16)
      .map((doc): ContextBlock => ({
        blockId:
          'document:' +
          contextDigest([binding.collectionId, binding.generationHash, doc.id]).slice(0, 48),
        artifactHash: doc.artifactHash,
        kind: 'knowledge',
        label: doc.path,
        offsetBytes: 0,
        lengthBytes: doc.size,
        required: false,
        knowledge: { ...binding, documentId: doc.id },
        document: {
          documentId: doc.id,
          collectionId: binding.collectionId,
          generationHash: binding.generationHash,
          totalBytes: doc.size,
          ...(doc.mediaType === 'application/pdf'
            ? {
                originalPdfHash: doc.origin.originalHash,
                allPagesHaveText: doc.origin.coverage.complete,
              }
            : {}),
        },
      }));
    job.feedback = canonicalJson({
      directory,
      total: corpus.generation.documents.length,
      nextOffset:
        request.offset + 16 < corpus.generation.documents.length ? request.offset + 16 : null,
    });
    this.state.charge(task, Buffer.byteLength(job.feedback), 0);
    for (const block of directory)
      if (!job.blocks.some((b) => b.blockId === block.blockId)) job.blocks.push(block);
  }
  private memoryQuery(
    task: Task,
    job: ContextJob,
    request: Extract<ManagerRead, { kind: 'MEMORY_QUERY' }>,
  ) {
    const limits = this.state.limits(job);

    const query = {
      query: request.query,
      conditions: request.conditions,
      sourceHashes: request.sourceHashes,
      purpose: request.intent,
      includeArchived: request.includeArchived,
    };
    const memories = new MemoryQueryAuthority(this.store, this.artifacts).result(
      task,
      job,
      request,
    );
    const counterexample = memories.find(
      (m) =>
        m.details?.failureSignals?.length ||
        m.details?.relations?.some((r) => r.kind === 'CONTRADICTS'),
    );
    if (counterexample && request.limit > 1 && memories.indexOf(counterexample) >= request.limit) {
      memories.splice(memories.indexOf(counterexample), 1);
      memories.splice(request.limit - 1, 0, counterexample);
    }
    const dependencyChecks: unknown[] = [];
    for (const memory of memories.slice(0, request.limit))
      for (const previous of memory.dependencies?.conditions ?? []) {
        const target = request.dependencyTargets?.find((t) => t.id === previous.id);
        if (!target) {
          dependencyChecks.push({
            memoryId: memory.id,
            dependency: previous,
            disposition: 'UNRESOLVED',
            action: 'READ_EXISTING',
            reason: 'TARGET_CONDITIONS_REQUIRED',
            createsObservation: false,
          });
          continue;
        }
        let check: ReturnType<ObjectAuthority['assess']>;
        try {
          const objects = new ObjectAuthority(this.store, this.artifacts);
          const size =
            objects.get(
              task,
              job.consumer.scopeId,
              previous.source.objectId,
              previous.source.version,
            ).size +
            objects.get(task, job.consumer.scopeId, target.source.objectId, target.source.version)
              .size;
          if (size > limits.maxReadBytes - job.readBytes) {
            dependencyChecks.push({
              memoryId: memory.id,
              disposition: 'UNRESOLVED',
              action: 'READ_EXISTING',
              reason: 'READ_BUDGET_EXHAUSTED',
              createsObservation: false,
            });
            continue;
          }
          check = objects.assess(task, job.consumer.scopeId, {
            name: 'objects.assess',
            arguments: { previous, target },
          });
        } catch {
          dependencyChecks.push({
            memoryId: memory.id,
            disposition: 'UNRESOLVED',
            action: 'READ_EXISTING',
            reason: 'DEPENDENCY_SOURCE_UNAVAILABLE',
            createsObservation: false,
          });
          continue;
        }
        job.readBytes += check.scannedBytes;
        this.state.charge(task, Buffer.byteLength(canonicalJson(check)), check.scannedBytes);
        dependencyChecks.push({ memoryId: memory.id, ...check.payload });
      }
    job.feedback = canonicalJson({
      matches: memories.length,
      dependencyChecks,
      missing: memories.length
        ? []
        : ['No authorized memory matches the supplied problem and conditions'],
      assessments: memories
        .slice(0, request.limit)
        .map((m) => ({ id: m.id, ...memoryUtility(m, query) })),
    });
    for (const memory of memories.slice(0, request.limit)) {
      const kind = memory.sourceKind;
      const block: ContextBlock = {
        blockId: kind + ':' + memory.id,
        artifactHash: memory.version,
        kind,
        label: memory.key,
        required: false,
        offsetBytes: 0,
        lengthBytes: this.artifacts.read(memory.version).length,
      };
      if (!job.blocks.some((b) => b.blockId === block.blockId)) job.blocks.push(block);
      if (job.readBytes + Math.min(block.lengthBytes, 4096) > limits.maxReadBytes) break;
      this.add(task, job, block, 0, 4096);
    }
  }
  private history(
    task: Task,
    job: ContextJob,
    request: Extract<ManagerRead, { kind: 'HISTORY_LIST' }>,
  ) {
    this.state.limits(job);

    let directory: ContextBlock[] | undefined;
    let nextOffset: number | null = null;
    if (job.consumer.scopeId) {
      const scope = this.store.getRecord<ClusterScope>('cluster-scope', job.consumer.scopeId)!;
      const history = new ScopeHistoryAuthority(this.store, this.artifacts).view(task, scope, {
        history: { kind: request.sourceType, offset: request.offset },
      });
      const entries = history[request.sourceType].entries as Array<{
        id?: string;
        stageId?: string;
        artifactHash: string;
      }>;
      for (const row of entries)
        this.addHistory(job, request.sourceType, row.id ?? row.stageId!, row.artifactHash);
      directory = entries
        .map((row) =>
          job.blocks.find(
            (b) => b.label === (row.id ?? row.stageId) && b.artifactHash === row.artifactHash,
          )!,
        )
        .filter(Boolean);
      nextOffset = history[request.sourceType].nextOffset;
    } else if (request.sourceType === 'stages') {
      const stages = stageHistory(this.store, task).filter(
        (row) => row.recallEligibility === 'AUTHORIZED',
      );
      const page = stages.slice(request.offset, request.offset + 16);
      for (const row of page) this.addHistory(job, 'stages', row.id, row.artifactHash);
      directory = page.map((row) => job.blocks.find((b) => b.blockId === 'stage:' + row.id)!);
      nextOffset = request.offset + 16 < stages.length ? request.offset + 16 : null;
    }
    const kind =
      request.sourceType === 'messages'
        ? 'message'
        : request.sourceType === 'tools'
          ? 'tool'
          : 'stage';
    if (!directory) {
      const all = job.blocks.filter((b) => b.kind === kind);
      directory = all.slice(request.offset, request.offset + 16);
      nextOffset = request.offset + 16 < all.length ? request.offset + 16 : null;
    }
    job.feedback = canonicalJson({ directory, nextOffset });
    this.state.charge(task, Buffer.byteLength(job.feedback), 0);
  }
  private addHistory(job: ContextJob, kind: string, id: string, hash: string) {
    const blockId = `${kind === 'messages' ? 'message' : kind === 'tools' ? 'tool' : 'stage'}:${id}`;
    if (!job.blocks.some((b) => b.blockId === blockId))
      job.blocks.push({
        blockId,
        kind: kind === 'messages' ? 'message' : kind === 'tools' ? 'tool' : 'stage',
        label: id,
        artifactHash: hash,
        offsetBytes: 0,
        lengthBytes: this.artifacts.read(hash).length,
        required: false,
      });
  }
}
