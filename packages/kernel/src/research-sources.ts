import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  TaskSchema,
  OperationSchema,
  canonicalJson,
  HoraeError,
  type Task,
} from '../../contracts/src/index.js';
import {
  ResearchSourceSchema,
  RESEARCH_PDF_ORIGINAL_READ_LIMITS,
  type ResearchSource,
  type ResearchAnalysis,
  type ResearchCheckResolver,
  type ResearchVerification,
  type ResearchReadUsage,
} from '../../contracts/src/research.js';
import {
  ProjectManifestSchema,
  ProjectSnapshotSummarySchema,
  ProjectToolCallSchema,
  ProjectToolResultSchema,
} from '../../contracts/src/project.js';
import {
  KnowledgeGenerationSchema,
  KnowledgeToolCallSchema,
  KnowledgeToolResultSchema,
} from '../../contracts/src/knowledge.js';
import {
  PDF_LIMITS,
  PDF_TEXT_SEPARATOR,
  PdfInputManifestSchema,
  PdfExtractionManifestSchema,
  type PdfOrigin,
  type PdfExtractionManifest,
} from '../../contracts/src/pdf.js';
import { getPdfTextProvenance } from '../../knowledge/src/pdf-generation.js';
import { KnowledgeToolReceiptSchema } from '../../contracts/src/user-knowledge.js';
import {
  ProjectToolReceiptSchema,
  ToolCapabilityManifestSchema,
  WorkProposalSchema,
  type UserToolRequest,
  type UserTurnRecord,
} from '../../contracts/src/user-task.js';
import { checkResearchMetrics } from '../../verification/src/research-data.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import type { ClusterTurn, ClusterScope } from '../../contracts/src/cluster.js';
import type { EvidencePatch } from '../../contracts/src/evidence-view.js';
import type { KnowledgeBinding } from '../../contracts/src/knowledge.js';
import {
  AttachmentAssociationSchema,
  AttachmentManifestSchema,
} from '../../contracts/src/attachments.js';

export const RESEARCH_SOURCE_READ_LIMITS = Object.freeze({
  bytes: 8 * 1024 * 1024,
  artifacts: 128,
  fileBytes: 1024 * 1024,
  catalogBytes: 8 * 1024 * 1024,
});
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
type Status = ResearchVerification['status'];
class SourceError extends Error {
  constructor(
    readonly status: Status,
    message: string,
  ) {
    super(message);
  }
}
function fail(reason: string): never {
  throw new SourceError('FAIL', reason);
}
function inconclusive(reason: string): never {
  throw new SourceError('INCONCLUSIVE', reason);
}
const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
type Range = {
  start: number;
  end: number;
  text: string;
  hashes: string[];
  lines?: { start: number; end: number };
};
type Resolved = {
  verification: ResearchVerification;
  fullSize: number;
  text: string;
  pdf?: boolean;
};
type SourceFile = {
  size: number;
  path: string;
  extraScannedBytes?: number;
  pdf?: { origin: PdfOrigin; manifest: PdfExtractionManifest };
};
export interface RegisteredResearchSource {
  source: ResearchSource;
  label: string;
  readSpan: { startBytes: number; endBytes: number; totalBytes: number; wholeFile: boolean };
}
export interface RegisteredResearchSourcesPage {
  items: RegisteredResearchSource[];
  complete: boolean;
  nextOffset: number | null;
  scannedBytes: number;
  /** Unavailable records were not promoted to a citation or verification PASS. */
  unavailable: Array<{ toolRequestId: string; status: Status; reason: string }>;
}

function versions(
  current: Task,
  value: {
    inputVersion: number;
    contractVersion: number;
    authorizationVersion?: number;
    ownerEpoch?: number;
  },
): boolean {
  return (
    value.inputVersion === current.inputVersion &&
    value.contractVersion === current.contractVersion &&
    (value.authorizationVersion === undefined ||
      value.authorizationVersion === current.authorizationVersion) &&
    (value.ownerEpoch === undefined || value.ownerEpoch === current.ownerEpoch)
  );
}

/** Metadata candidates only. Every returned request still requires receipt/result/content verification. */
export function listCurrentRootResearchReads(store: Store, task: Task): UserToolRequest[] {
  const values = store.listTaskRecords<UserToolRequest>('user-tool-request', task.id, 1001);
  if (values.length > 1000) return [];
  return values.filter((request) => {
    if (
      !request ||
      request.taskId !== task.id ||
      !versions(task, request) ||
      request.authorizationVersion !== task.authorizationVersion ||
      request.state !== 'SUCCEEDED' ||
      request.resultStatus !== 'OK' ||
      request.workspaceId ||
      !request.attemptId ||
      request.attempt < 1 ||
      !request.receiptArtifactHash ||
      !request.resultArtifactHash ||
      !['project.read', 'knowledge.read'].includes(request.call?.name) ||
      !task.allowedCapabilities.includes(request.call.name) ||
      store.getRecord('cluster-tool-scope', request.id)
    )
      return false;
    const turn = store.getRecord<UserTurnRecord>('user-turn', request.sourceTurnId);
    const operation = OperationSchema.safeParse(
      store.getRecord('operation', request.sourceOperationId),
    );
    const run = turn
      ? store.getRecord<{
          id: string;
          taskId: string;
          inputVersion: number;
          contractVersion: number;
          reasoningOnlyWorkUnitId?: string;
        }>('user-run', turn.runId)
      : null;
    return (
      !!turn &&
      turn.id === request.sourceTurnId &&
      turn.taskId === task.id &&
      !!run &&
      run.id === turn.runId &&
      run.taskId === task.id &&
      versions(task, run) &&
      !Object.hasOwn(run, 'reasoningOnlyWorkUnitId') &&
      !Object.hasOwn(turn, 'reasoning') &&
      !Object.hasOwn(turn, 'reasoningAdvisory') &&
      !store.getRecord('cluster-turn', turn.id) &&
      turn.status === 'SETTLED' &&
      turn.operationId === request.sourceOperationId &&
      turn.proposalKind === 'tool' &&
      versions(task, turn) &&
      turn.responseArtifactHash === request.sourceProposalHash &&
      operation.success &&
      operation.data.id === request.sourceOperationId &&
      operation.data.taskId === task.id &&
      versions(task, operation.data) &&
      operation.data.status === 'SUCCEEDED' &&
      operation.data.effectOutcome === 'SUCCEEDED' &&
      operation.data.actualCost !== null &&
      operation.data.capability === 'model.generate' &&
      operation.data.artifactHash === request.sourceProposalHash
    );
  });
}

/** Construct once per check. Cached reads, source checks and numeric checks share one hard budget. */
export class ResearchSourceResolver implements ResearchCheckResolver {
  private remaining: number;
  private readonly maximumBytes: number;
  private readonly maximumReads: number;
  private reads = 0;
  private cache = new Map<string, Buffer>();
  private failedReads = new Map<string, SourceError>();
  private catalogs = new Map<string, unknown>();
  private ranges = new Map<string, Range>();
  private readonly maximumOriginalBytes: number;
  private readonly maximumOriginalReads: number;
  private remainingOriginalBytes: number;
  private originalReads = 0;
  private originals = new Map<string, Buffer>();
  private failedOriginals = new Map<string, SourceError>();
  constructor(
    private readonly store: Store,
    private readonly artifacts: ArtifactStore,
    private readonly task: Task,
    options: {
      maxReadBytes?: number;
      maxArtifactReads?: number;
      maxPdfOriginalBytes?: number;
      maxPdfOriginalReads?: number;
    } = {},
  ) {
    const bytes = options.maxReadBytes ?? RESEARCH_SOURCE_READ_LIMITS.bytes,
      reads = options.maxArtifactReads ?? RESEARCH_SOURCE_READ_LIMITS.artifacts;
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > RESEARCH_SOURCE_READ_LIMITS.bytes ||
      !Number.isSafeInteger(reads) ||
      reads < 0 ||
      reads > RESEARCH_SOURCE_READ_LIMITS.artifacts
    )
      throw new Error('INVALID_RESEARCH_READ_BUDGET');
    this.maximumBytes = bytes;
    this.remaining = bytes;
    this.maximumReads = reads;
    const originalBytes = options.maxPdfOriginalBytes ?? RESEARCH_PDF_ORIGINAL_READ_LIMITS.bytes,
      originalReads = options.maxPdfOriginalReads ?? RESEARCH_PDF_ORIGINAL_READ_LIMITS.reads;
    if (
      !Number.isSafeInteger(originalBytes) ||
      originalBytes < 0 ||
      originalBytes > RESEARCH_PDF_ORIGINAL_READ_LIMITS.bytes ||
      !Number.isSafeInteger(originalReads) ||
      originalReads < 0 ||
      originalReads > RESEARCH_PDF_ORIGINAL_READ_LIMITS.reads
    )
      throw new Error('INVALID_RESEARCH_PDF_READ_BUDGET');
    this.maximumOriginalBytes = originalBytes;
    this.remainingOriginalBytes = originalBytes;
    this.maximumOriginalReads = originalReads;
  }
  stats(): ResearchReadUsage {
    return {
      scannedBytes: this.maximumBytes - this.remaining,
      physicalReads: this.reads,
      ...(this.originalReads
        ? {
            pdfOriginalBytes: this.maximumOriginalBytes - this.remainingOriginalBytes,
            pdfOriginalReads: this.originalReads,
          }
        : {}),
    };
  }
  get scannedBytes(): number {
    return this.stats().scannedBytes;
  }

  private current(source: ResearchSource): Task {
    const result = TaskSchema.safeParse(this.store.getRecord('task', this.task.id));
    const root = this.store.getRecord<{ taskId: string }>('user-root', this.task.id);
    if (
      !result.success ||
      result.data.id !== this.task.id ||
      root?.taskId !== this.task.id ||
      !versions(result.data, this.task)
    )
      fail('The task authority changed or is not a registered current root task.');
    const task = result.data;
    if (task.status === 'CANCELLED')
      fail('Cancelled task sources cannot gain current evidence coverage.');
    if (source.kind === 'PROJECT') {
      const grant = this.store.getRecord<{
        taskId: string;
        state: string;
        authorizationVersion: number;
        snapshotId: string;
        manifestHash: string;
        policyVersion: string;
      }>('user-project-grant', task.id);
      if (
        !grant ||
        grant.taskId !== task.id ||
        grant.state !== 'ACTIVE' ||
        grant.authorizationVersion !== task.authorizationVersion ||
        grant.policyVersion !== 'project-readonly-v1' ||
        grant.snapshotId !== source.project.snapshotId ||
        grant.manifestHash !== source.project.manifestHash ||
        !task.allowedCapabilities.includes('project.read')
      )
        fail('The current task does not authorize this immutable project source.');
    } else {
      if (!task.allowedCapabilities.includes('knowledge.read'))
        fail('The current task does not authorize knowledge reads.');
      try {
        new KnowledgeAuthority(this.store, this.artifacts).resolveTaskBinding(
          task.id,
          source.knowledge,
          source.knowledge.documentId,
        );
      } catch (error) {
        if (
          error instanceof HoraeError &&
          ['KNOWLEDGE_SCOPE_DENIED', 'KNOWLEDGE_TARGET_REQUIRED'].includes(error.code)
        )
          fail('The current task does not authorize this immutable knowledge document.');
        throw error;
      }
    }
    return task;
  }
  private read(hashValue: string, maximum: number, scope: Set<string>, catalog = false): Buffer {
    const cached = this.cache.get(hashValue);
    if (cached) {
      if (cached.length > maximum)
        throw new SourceError(
          'HARNESS_ERROR',
          'A registered artifact exceeds its type-specific bound.',
        );
      scope.add(hashValue);
      return cached;
    }
    const failureKey = hashValue + ':' + maximum;
    const previousFailure = this.failedReads.get(failureKey);
    if (previousFailure) throw previousFailure;
    if (this.reads >= this.maximumReads || this.remaining === 0)
      inconclusive(
        'The fixed per-check source read budget is exhausted; no additional source coverage was established.',
      );
    const limit = Math.min(maximum, this.remaining);
    // Reserve before I/O. A failed hash check or over-bound read must not become
    // unmetered work that can be retried for every source in the dossier.
    this.reads++;
    this.remaining -= limit;
    let bytes: Buffer;
    try {
      bytes = this.artifacts.read(hashValue, limit);
    } catch (error) {
      const failure =
        error instanceof Error &&
        error.message === 'ARTIFACT_TOO_LARGE_OR_INVALID' &&
        (catalog || limit < maximum)
          ? new SourceError(
              'INCONCLUSIVE',
              'The catalog or source cannot fit the remaining bounded check budget.',
            )
          : new SourceError(
              'HARNESS_ERROR',
              'A registered artifact could not be read within its bound and verified by content hash.',
            );
      this.failedReads.set(failureKey, failure);
      throw failure;
    }
    this.remaining += limit - bytes.length;
    this.cache.set(hashValue, bytes);
    scope.add(hashValue);
    return bytes;
  }
  private json(hashValue: string, maximum: number, scope: Set<string>, catalog = false): unknown {
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        this.read(hashValue, maximum, scope, catalog),
      ),
    );
  }
  private original(hashValue: string, size: number, scope: Set<string>): Buffer {
    const cached = this.originals.get(hashValue);
    if (cached) {
      if (cached.length !== size)
        throw new SourceError(
          'HARNESS_ERROR',
          'PDF original byte size differs from its frozen registration.',
        );
      scope.add(hashValue);
      return cached;
    }
    const failure = this.failedOriginals.get(hashValue);
    if (failure) throw failure;
    if (size > this.remainingOriginalBytes || this.originalReads >= this.maximumOriginalReads)
      inconclusive(
        'The independent per-check PDF original read allocation is exhausted; original integrity was not established.',
      );
    this.originalReads++;
    this.remainingOriginalBytes -= size;
    try {
      const bytes = this.artifacts.read(hashValue, size);
      if (bytes.length !== size) throw new Error('PDF_ORIGINAL_SIZE_MISMATCH');
      this.originals.set(hashValue, bytes);
      scope.add(hashValue);
      return bytes;
    } catch {
      const error = new SourceError(
        'HARNESS_ERROR',
        'The frozen original PDF is unavailable, corrupt or differs from its registered byte bound.',
      );
      this.failedOriginals.set(hashValue, error);
      throw error;
    }
  }
  private sourceFile(source: ResearchSource, scope: Set<string>): SourceFile {
    const task = this.task;
    if (source.kind === 'PROJECT') {
      const summary = ProjectSnapshotSummarySchema.parse(
        this.store.getRecord('project-snapshot', source.project.snapshotId),
      );
      if (
        summary.id !== source.project.snapshotId ||
        summary.manifestHash !== source.project.manifestHash
      )
        fail('The project source does not match its registered immutable snapshot.');
      let manifest = this.catalogs.get(summary.manifestHash) as
        z.infer<typeof ProjectManifestSchema> | undefined;
      if (!manifest) {
        manifest = ProjectManifestSchema.parse(
          this.json(summary.manifestHash, RESEARCH_SOURCE_READ_LIMITS.catalogBytes, scope, true),
        );
        this.catalogs.set(summary.manifestHash, manifest);
      }
      scope.add(summary.manifestHash);
      if (
        manifest.createdAt !== summary.createdAt ||
        manifest.entries.length !== summary.fileCount ||
        manifest.totalBytes !== summary.totalBytes ||
        manifest.excludedCount !== summary.excludedCount ||
        manifest.partial !== summary.partial ||
        manifest.policyVersion !== summary.policyVersion
      )
        throw new SourceError(
          'HARNESS_ERROR',
          'Registered project metadata does not match its immutable manifest.',
        );
      const file = manifest.entries.find((entry) => entry.path === source.project.path);
      if (!file || file.artifactHash !== source.artifactHash)
        fail('The cited file/hash is not a member of the authorized snapshot.');
      return { size: file.size, path: file.path };
    }
    const primary = new KnowledgeAuthority(this.store, this.artifacts).grant(task.id);
    if (!(
      primary?.state === 'ACTIVE' &&
      primary.authorizationVersion === task.authorizationVersion &&
      primary.collectionId === source.knowledge.collectionId &&
      primary.generationHash === source.knowledge.generationHash
    )) {
      const association = this.store
        .listTaskRecords<unknown>('task-attachment', task.id, 2002)
        .map((record) => AttachmentAssociationSchema.parse(record))
        .find(
          (entry) =>
            entry.state === 'ACTIVE' &&
            entry.authorizationVersion === task.authorizationVersion &&
            entry.items.some(
              (item) =>
                item.binding.collectionId === source.knowledge.collectionId &&
                item.binding.generationHash === source.knowledge.generationHash &&
                item.document.id === source.knowledge.documentId,
            ),
        );
      if (!association) fail('No current attachment association authorizes this document.');
      const original = this.json(association.artifactHash, 128 * 1024, scope);
      if (
        !equal(original, {
          version: 1,
          taskId: task.id,
          target: association.target,
          selections: association.selections,
          items: association.items,
          createdAt: association.createdAt,
        })
      )
        throw new SourceError(
          'HARNESS_ERROR',
          'The attachment authority record differs from its frozen original.',
        );
      let found = false;
      for (const selection of association.selections) {
        const marker = this.store.getRecord<{ requestId: string; manifestHash: string }>(
          'prepared-attachment',
          selection.requestId,
        );
        if (
          !marker ||
          marker.requestId !== selection.requestId ||
          marker.manifestHash !== selection.manifestHash
        )
          throw new SourceError('HARNESS_ERROR', 'Prepared attachment publication is unavailable.');
        const manifest = AttachmentManifestSchema.parse(
          this.json(selection.manifestHash, 128 * 1024, scope),
        );
        if (manifest.requestId !== selection.requestId)
          throw new SourceError('HARNESS_ERROR', 'Prepared attachment manifest identity differs.');
        const item = manifest.items.find(
          (item) =>
            selection.selectedItemIds.includes(item.id) &&
            item.binding.collectionId === source.knowledge.collectionId &&
            item.binding.generationHash === source.knowledge.generationHash &&
            item.document.id === source.knowledge.documentId,
        );
        if (item && association.items.some((entry) => equal(entry, item))) found = true;
      }
      if (!found)
        throw new SourceError(
          'HARNESS_ERROR',
          'The source is not covered by the frozen selected attachment items.',
        );
    }
    const summary = new KnowledgeAuthority(this.store, this.artifacts).summary(
      source.knowledge.collectionId,
      source.knowledge.generationHash,
      true,
    );
    if (
      summary.id !== source.knowledge.collectionId ||
      summary.generationHash !== source.knowledge.generationHash
    )
      fail('The knowledge registry or fixed tool catalog does not match this source.');
    let generation = this.catalogs.get(summary.generationHash) as
      z.infer<typeof KnowledgeGenerationSchema> | undefined;
    if (!generation) {
      generation = KnowledgeGenerationSchema.parse(
        this.json(summary.generationHash, RESEARCH_SOURCE_READ_LIMITS.catalogBytes, scope, true),
      );
      this.catalogs.set(summary.generationHash, generation);
    }
    scope.add(summary.generationHash);
    if (
      generation.collectionId !== summary.id ||
      generation.label !== summary.label ||
      generation.createdAt !== summary.createdAt ||
      generation.previousGenerationHash !== summary.previousGenerationHash ||
      generation.documents.length !== summary.documentCount ||
      generation.totalBytes !== summary.totalBytes ||
      generation.excludedCount !== summary.excludedCount ||
      generation.partial !== summary.partial ||
      generation.documents.some((document) => document.id !== hash(document.path))
    )
      throw new SourceError(
        'HARNESS_ERROR',
        'Registered knowledge metadata does not match its immutable generation.',
      );
    const file = generation.documents.find(
      (document) => document.id === source.knowledge.documentId,
    );
    if (!file || file.artifactHash !== source.artifactHash)
      fail('The cited document/hash is not a member of the authorized generation.');
    let extraScannedBytes = 0;
    if (generation.version === 2) {
      const input = PdfInputManifestSchema.parse(
        this.json(generation.inputManifestHash, PDF_LIMITS.inputManifestBytes, scope),
      );
      const pdfs = generation.documents.filter(
        (document) => document.mediaType === 'application/pdf',
      );
      if (
        !equal(
          input.files,
          pdfs.map((document) => ({
            path: document.path,
            originalHash: document.origin.originalHash,
            originalSize: document.origin.originalSize,
          })),
        )
      )
        throw new SourceError(
          'HARNESS_ERROR',
          'PDF input registration differs from the immutable generation.',
        );
      extraScannedBytes += this.cache.get(generation.inputManifestHash)!.length;
    }
    if (file.mediaType === 'application/pdf') {
      if (generation.version !== 2)
        fail('PDF sources require a registered v2 knowledge generation.');
      const manifest = PdfExtractionManifestSchema.parse(
        this.json(file.origin.extractionHash, PDF_LIMITS.manifestBytes, scope),
      );
      if (
        manifest.originalHash !== file.origin.originalHash ||
        manifest.originalSize !== file.origin.originalSize ||
        manifest.pageCount !== file.origin.pageCount ||
        !equal(manifest.coverage, file.origin.coverage) ||
        manifest.aggregateHash !== file.artifactHash ||
        manifest.aggregateBytes !== file.size ||
        hash(canonicalJson(manifest)) !== file.origin.extractionHash
      )
        throw new SourceError(
          'HARNESS_ERROR',
          'The PDF extraction manifest does not match its registered text and original identity.',
        );
      extraScannedBytes += this.cache.get(file.origin.extractionHash)!.length;
      return {
        size: file.size,
        path: file.path,
        extraScannedBytes,
        pdf: { origin: file.origin, manifest },
      };
    }
    return {
      size: file.size,
      path: file.path,
      ...(extraScannedBytes ? { extraScannedBytes } : {}),
    };
  }
  private acceptedScopeRead(
    request: UserToolRequest,
    task: Task,
    source?: ResearchSource,
  ): ClusterTurn | null {
    const mapping = this.store.getRecord<{ scopeId: string; scopeEpoch: number; planId: string }>(
      'cluster-tool-scope',
      request.id,
    );
    if (
      !mapping ||
      request.taskId !== task.id ||
      !versions(task, request) ||
      request.state !== 'SUCCEEDED' ||
      request.resultStatus !== 'OK' ||
      !request.attemptId ||
      !request.receiptArtifactHash ||
      !request.resultArtifactHash ||
      request.attempt < 1 ||
      !task.allowedCapabilities.includes(request.call.name)
    )
      return null;
    const turn = this.store.getRecord<ClusterTurn>('cluster-turn', request.sourceTurnId);
    const worker = this.store.getRecord<ClusterScope>('cluster-scope', mapping.scopeId);
    const operation = OperationSchema.safeParse(
      this.store.getRecord('operation', request.sourceOperationId),
    );
    if (
      !turn ||
      !worker ||
      turn.scopeId !== mapping.scopeId ||
      turn.scopeEpoch !== mapping.scopeEpoch ||
      turn.planId !== mapping.planId ||
      worker.taskId !== task.id ||
      turn.taskId !== task.id ||
      !turn.observed ||
      !versions(task, turn) ||
      turn.operationId !== request.sourceOperationId ||
      turn.responseArtifactHash !== request.sourceProposalHash ||
      !operation.success ||
      operation.data.taskId !== task.id ||
      !versions(task, operation.data) ||
      operation.data.status !== 'SUCCEEDED' ||
      operation.data.effectOutcome !== 'SUCCEEDED' ||
      operation.data.actualCost === null ||
      operation.data.artifactHash !== request.sourceProposalHash ||
      operation.data.capability !== 'model.generate'
    )
      return null;
    for (const receipt of this.store.listRecords<{
      taskId: string;
      patchId: string;
      patchArtifactHash: string;
    }>('evidence-patch-acceptance')) {
      if (receipt.taskId !== task.id) continue;
      const patch = this.store.getRecord<EvidencePatch>('evidence-patch', receipt.patchId);
      if (!patch || patch.scopeId !== worker.id || patch.artifactHash !== receipt.patchArtifactHash)
        continue;
      const { artifactHash, ...body } = patch;
      if (this.artifacts.read(artifactHash).toString('utf8') !== canonicalJson(body)) continue;
      if (
        patch.patch.upsertSources?.some(
          (candidate) =>
            this.sameSource(request, candidate) &&
            (!source ||
              (candidate.artifactHash === source.artifactHash &&
                candidate.kind === source.kind &&
                equal(
                  candidate.kind === 'PROJECT' ? candidate.project : candidate.knowledge,
                  source.kind === 'PROJECT' ? source.project : source.knowledge,
                ))),
        )
      )
        return turn;
    }
    return null;
  }
  private currentReads(task: Task, source?: ResearchSource): UserToolRequest[] {
    const root = listCurrentRootResearchReads(this.store, task);
    const accepted = this.store
      .listTaskRecords<UserToolRequest>('user-tool-request', task.id, 1001)
      .filter((r) => this.acceptedScopeRead(r, task, source));
    return [...root, ...accepted];
  }
  private sameSource(request: UserToolRequest, source: ResearchSource): boolean {
    return source.kind === 'PROJECT'
      ? request.call?.name === 'project.read' &&
          !request.workspaceId &&
          !request.knowledge &&
          request.snapshotId === source.project.snapshotId &&
          request.manifestHash === source.project.manifestHash &&
          request.call.arguments.path === source.project.path
      : request.call?.name === 'knowledge.read' &&
          request.knowledge?.collectionId === source.knowledge.collectionId &&
          request.knowledge.generationHash === source.knowledge.generationHash &&
          request.snapshotId === source.knowledge.collectionId &&
          request.manifestHash === source.knowledge.generationHash &&
          request.call.arguments.documentId === source.knowledge.documentId;
  }
  private range(
    request: UserToolRequest,
    source: ResearchSource,
    task: Task,
    file: SourceFile,
    scope: Set<string>,
  ): Range {
    const { size, path } = file;
    const proof = new Set<string>();
    if (
      !this.currentReads(task, source).some((candidate) => candidate.id === request.id) ||
      !this.sameSource(request, source)
    )
      fail('The cited read is neither a current root read nor a root-accepted worker source.');
    const key = canonicalJson([
      request,
      source.kind,
      source.artifactHash,
      source.kind === 'PROJECT' ? source.project : source.knowledge,
    ]);
    const cached = this.ranges.get(key);
    if (cached) {
      for (const value of cached.hashes) scope.add(value);
      return cached;
    }
    const scoped = this.acceptedScopeRead(request, task, source);
    const turn = scoped ?? this.store.getRecord<UserTurnRecord>('user-turn', request.sourceTurnId)!;
    if (scoped) {
      const expected =
        'cluster-tool-' +
        hash(
          canonicalJson(
            (request.batchIndex ?? 0) === 0
              ? { turnId: turn.id }
              : { turnId: turn.id, callIndex: request.batchIndex },
          ),
        );
      if (request.id !== expected)
        fail('The tool request was not issued for this worker operation.');
      const context = this.json(scoped.contextArtifactHash, 2 * 1024 * 1024, proof) as {
        packet: { allowedTools: string[] };
      };
      if (!context.packet.allowedTools.includes(request.call.name))
        fail('Worker tool was absent from its issued context');
    } else {
      if (
        request.id !==
        'tool-' + hash(request.sourceOperationId + ':' + (request.batchIndex ?? 0))
      )
        fail('The tool request was not issued for this root operation.');
      if ((turn as UserTurnRecord).capabilityManifestHash !== request.capabilityManifestHash)
        fail('The source turn capability identity does not match its tool request.');
    }
    const capability = ToolCapabilityManifestSchema.parse(
      this.json(request.capabilityManifestHash, 1024 * 1024, proof),
    );
    if (
      capability.taskId !== task.id ||
      capability.turnId !== turn.id ||
      !versions(task, capability) ||
      !capability.allowedTools.includes(request.call.name as 'project.read' | 'knowledge.read')
    )
      fail('The frozen capability did not authorize this source read.');
    let validKnowledgeScope = true;
    if (source.kind === 'KNOWLEDGE') {
      const frozen =
        (capability as typeof capability & { knowledgeBindings?: KnowledgeBinding[] })
          .knowledgeBindings ?? (capability.knowledge ? [capability.knowledge] : []);
      try {
        const resolved = new KnowledgeAuthority(this.store, this.artifacts).resolveTaskBinding(
          task.id,
          source.knowledge,
          source.knowledge.documentId,
          frozen,
        );
        validKnowledgeScope =
          !!request.knowledge &&
          request.knowledge.collectionId === resolved.collectionId &&
          request.knowledge.generationHash === resolved.generationHash &&
          request.knowledge.catalogHash === resolved.catalogHash &&
          (resolved.documentIds === undefined ||
            (request.knowledge.documentIds !== undefined &&
              request.knowledge.documentIds.every((id) => resolved.documentIds!.includes(id)))) &&
          (!request.knowledge.documentIds ||
            request.knowledge.documentIds.includes(source.knowledge.documentId));
      } catch {
        validKnowledgeScope = false;
      }
    }
    if (
      source.kind === 'PROJECT'
        ? capability.snapshotId !== source.project.snapshotId ||
          capability.manifestHash !== source.project.manifestHash
        : !validKnowledgeScope
    )
      fail('The frozen capability refers to another immutable source.');
    const proposal = WorkProposalSchema.parse(this.json(request.sourceProposalHash, 65536, proof));
    if (
      proposal.kind !== 'tool' ||
      !equal(
        [proposal.tool, ...(proposal.toolBatch ?? [])][request.batchIndex ?? 0],
        request.call,
      ) ||
      hash(canonicalJson(request.call)) !== request.argsHash
    )
      fail('The actual source proposal and read arguments do not match the issued tool request.');
    const released = this.store.db
      .prepare(
        "SELECT 1 FROM events WHERE task_id=? AND type=? AND json_extract(json,'$.detail.requestId')=? AND json_extract(json,'$.detail.attemptId')=? LIMIT 1",
      )
      .get(
        task.id,
        source.kind === 'PROJECT' ? 'UserToolReleased' : 'UserKnowledgeToolReleased',
        request.id,
        request.attemptId,
      );
    if (!released) fail('The read attempt has no matching actor release event.');
    const settled =
      source.kind === 'PROJECT'
        ? this.store.db
            .prepare(
              "SELECT 1 FROM events WHERE task_id=? AND type='UserToolResultRecorded' AND json_extract(json,'$.requestId')=? AND json_extract(json,'$.attemptId')=? AND json_extract(json,'$.resultArtifactHash')=? AND json_extract(json,'$.status')='OK' AND json_extract(json,'$.historical')=0 LIMIT 1",
            )
            .get(task.id, request.id, request.attemptId, request.resultArtifactHash)
        : this.store.db
            .prepare(
              "SELECT 1 FROM events WHERE task_id=? AND type='UserKnowledgeToolSettled' AND json_extract(json,'$.detail.requestId')=? AND json_extract(json,'$.detail.resultArtifactHash')=? AND json_extract(json,'$.detail.status')='OK' AND json_extract(json,'$.detail.current')=1 LIMIT 1",
            )
            .get(task.id, request.id, request.resultArtifactHash);
    if (!settled) fail('The successful source result has no matching actor settlement event.');
    let range: Range;
    if (source.kind === 'PROJECT') {
      const call = ProjectToolCallSchema.parse(request.call);
      const receipt = ProjectToolReceiptSchema.parse(
        this.json(request.receiptArtifactHash!, 512 * 1024, proof),
      );
      if (
        call.name !== 'project.read' ||
        receipt.requestId !== request.id ||
        receipt.attemptId !== request.attemptId ||
        receipt.argsHash !== request.argsHash ||
        receipt.snapshotId !== request.snapshotId ||
        receipt.manifestHash !== request.manifestHash ||
        receipt.resultArtifactHash !== request.resultArtifactHash
      )
        fail('The project receipt does not match the actual issued read attempt.');
      const result = ProjectToolResultSchema.parse(
        this.json(request.resultArtifactHash!, 32768, proof),
      );
      if (
        result.status !== 'OK' ||
        result.snapshotId !== source.project.snapshotId ||
        result.manifestHash !== source.project.manifestHash ||
        result.payload.kind !== 'read' ||
        result.payload.path !== path ||
        result.payload.offsetBytes !== call.arguments.offsetBytes ||
        result.payload.bytesRead > call.arguments.maxBytes ||
        result.scannedBytes !== size + (file.extraScannedBytes ?? 0)
      )
        fail('The project result does not describe this successful bounded read.');
      const payload = result.payload;
      if (payload.kind !== 'read') fail('A successful text read is required.');
      if (
        result.sourceRefs.length !== 1 ||
        !equal(result.sourceRefs[0], {
          path,
          artifactHash: source.artifactHash,
          offsetBytes: payload.offsetBytes,
          lengthBytes: payload.bytesRead,
        }) ||
        Buffer.byteLength(payload.text) !== payload.bytesRead ||
        payload.offsetBytes + payload.bytesRead > size ||
        result.truncated !== payload.offsetBytes + payload.bytesRead < size ||
        result.nextOffsetBytes !==
          (result.truncated ? payload.offsetBytes + payload.bytesRead : null) ||
        result.nextCursor !== null
      )
        fail('The project result source range or bytes are inconsistent.');
      range = {
        start: payload.offsetBytes,
        end: payload.offsetBytes + payload.bytesRead,
        text: payload.text,
        hashes: [],
      };
    } else {
      const call = KnowledgeToolCallSchema.parse(request.call);
      const receipt = KnowledgeToolReceiptSchema.parse(
        this.json(request.receiptArtifactHash!, 8192, proof),
      );
      if (
        call.name !== 'knowledge.read' ||
        receipt.requestId !== request.id ||
        receipt.attemptId !== request.attemptId ||
        receipt.argsHash !== request.argsHash ||
        !equal(receipt.knowledge, request.knowledge) ||
        receipt.resultArtifactHash !== request.resultArtifactHash
      )
        fail('The knowledge receipt does not match the actual issued read attempt.');
      const result = KnowledgeToolResultSchema.parse(
        this.json(request.resultArtifactHash!, 32768, proof),
      );
      if (
        result.status !== 'OK' ||
        result.collectionId !== source.knowledge.collectionId ||
        result.generationHash !== source.knowledge.generationHash ||
        result.payload.kind !== 'read' ||
        result.payload.path !== path ||
        result.payload.documentId !== source.knowledge.documentId ||
        result.payload.artifactHash !== source.artifactHash ||
        result.payload.offsetBytes !== call.arguments.offsetBytes ||
        result.payload.bytesRead > call.arguments.maxBytes ||
        result.payload.totalBytes !== size ||
        result.scannedBytes !== size + (file.extraScannedBytes ?? 0)
      )
        fail('The knowledge result does not describe this successful bounded read.');
      const payload = result.payload;
      if (payload.kind !== 'read') fail('A successful text read is required.');
      const pdf = file.pdf
        ? getPdfTextProvenance(
            file.pdf.manifest,
            file.pdf.origin,
            payload.offsetBytes,
            payload.bytesRead,
          )
        : {};
      const claimedPdf = {
        ...(payload.origin === undefined ? {} : { origin: payload.origin }),
        ...(payload.pdfSpans === undefined ? {} : { pdfSpans: payload.pdfSpans }),
        ...(payload.includesSyntheticSeparator === undefined
          ? {}
          : { includesSyntheticSeparator: payload.includesSyntheticSeparator }),
      };
      if (
        !equal(pdf, claimedPdf) ||
        result.sourceRefs.length !== 1 ||
        !equal(result.sourceRefs[0], {
          documentId: source.knowledge.documentId,
          path,
          artifactHash: source.artifactHash,
          offsetBytes: payload.offsetBytes,
          bytesRead: payload.bytesRead,
          startLine: payload.startLine,
          endLine: payload.endLine,
          ...pdf,
        }) ||
        Buffer.byteLength(payload.content) !== payload.bytesRead ||
        payload.offsetBytes + payload.bytesRead > size ||
        result.truncated !== payload.offsetBytes + payload.bytesRead < size ||
        result.nextOffsetBytes !==
          (result.truncated ? payload.offsetBytes + payload.bytesRead : null) ||
        result.nextCursor !== null
      )
        fail('The knowledge result source range or bytes are inconsistent.');
      range = {
        start: payload.offsetBytes,
        end: payload.offsetBytes + payload.bytesRead,
        text: payload.content,
        hashes: [],
        lines: { start: payload.startLine, end: payload.endLine },
      };
    }
    range.hashes = [...proof];
    this.ranges.set(key, range);
    for (const value of proof) scope.add(value);
    return range;
  }
  private cover(
    source: ResearchSource,
    task: Task,
    file: SourceFile,
    primary: UserToolRequest,
    scope: Set<string>,
  ): Range[] {
    const used = [this.range(primary, source, task, file, scope)];
    const remaining = this.currentReads(task, source).filter(
      (request) => request.id !== primary.id && this.sameSource(request, source),
    );
    let cursor = source.offsetBytes;
    while (cursor < source.offsetBytes + source.bytesLength) {
      const covered = used.reduce(
        (end, range) => (range.start <= cursor && range.end > end ? range.end : end),
        cursor,
      );
      if (covered > cursor) {
        cursor = covered;
        continue;
      }
      const next = remaining
        .filter(
          (request) =>
            'offsetBytes' in request.call.arguments &&
            'maxBytes' in request.call.arguments &&
            Number(request.call.arguments.offsetBytes) <= cursor &&
            Number(request.call.arguments.offsetBytes) + Number(request.call.arguments.maxBytes) >
              cursor,
        )
        .sort(
          (a, b) =>
            Number((b.call.arguments as { offsetBytes: number }).offsetBytes) -
            Number((a.call.arguments as { offsetBytes: number }).offsetBytes),
        )[0];
      if (!next)
        fail('The requested span is not fully covered by actual successful current root reads.');
      remaining.splice(remaining.indexOf(next), 1);
      used.push(this.range(next, source, task, file, scope));
    }
    return used;
  }
  private pdfQuote(file: SourceFile, bytes: Buffer, source: ResearchSource, scope: Set<string>) {
    if (!file.pdf) return undefined;
    const { manifest, origin } = file.pdf;
    let cursor = 0,
      extracted = 0;
    for (const page of manifest.pages) {
      if (page.status !== 'EXTRACTED') continue;
      if (extracted++ > 0) {
        const separator = Buffer.from(PDF_TEXT_SEPARATOR, 'utf8');
        if (!bytes.subarray(cursor, cursor + separator.length).equals(separator))
          throw new SourceError(
            'HARNESS_ERROR',
            'The frozen PDF aggregate separator differs from its extraction mapping.',
          );
        cursor += separator.length;
      }
      const part = bytes.subarray(page.startBytes, page.endBytes);
      if (
        page.startBytes !== cursor ||
        part.length !== page.textBytes ||
        hash(part) !== page.textArtifactHash
      )
        throw new SourceError(
          'HARNESS_ERROR',
          'The frozen PDF page text differs from its aggregate mapping.',
        );
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(part);
      if (!text.trim() || text.includes('\r') || text.includes('\0'))
        throw new SourceError(
          'HARNESS_ERROR',
          'The PDF page text no longer matches its normalized extraction profile.',
        );
      cursor = page.endBytes;
    }
    if (cursor !== bytes.length)
      throw new SourceError('HARNESS_ERROR', 'PDF aggregate text has unmapped bytes.');
    const provenance = getPdfTextProvenance(
      manifest,
      origin,
      source.offsetBytes,
      source.bytesLength,
    );
    if (provenance.includesSyntheticSeparator || !provenance.pdfSpans.length)
      fail(
        'The citation crosses generated PDF page separators; cite an actual physical-page text span instead.',
      );
    for (const span of provenance.pdfSpans) {
      const page = manifest.pages[span.pageIndex]!;
      const pageBytes = this.read(span.pageTextHash, page.textBytes, scope);
      if (
        pageBytes.length !== page.textBytes ||
        !pageBytes.equals(bytes.subarray(page.startBytes, page.endBytes))
      )
        throw new SourceError(
          'HARNESS_ERROR',
          'The frozen physical-page text artifact differs from its aggregate.',
        );
    }
    this.original(origin.originalHash, origin.originalSize, scope);
    return {
      originalHash: origin.originalHash,
      extractionHash: origin.extractionHash,
      pageCount: origin.pageCount,
      spans: provenance.pdfSpans,
    };
  }
  private resolve(raw: ResearchSource): Resolved {
    const scope = new Set<string>();
    let isPdf = false;
    try {
      const parsed = ResearchSourceSchema.safeParse(raw);
      if (!parsed.success)
        fail('The requested citation descriptor is invalid or contains unsupported fields.');
      const source = parsed.data,
        task = this.current(source);
      const file = this.sourceFile(source, scope);
      isPdf = !!file.pdf;
      if (
        source.offsetBytes + source.bytesLength > file.size ||
        !Number.isSafeInteger(source.offsetBytes + source.bytesLength)
      )
        fail('The requested source span is outside the registered file.');
      const primary = this.store.getRecord<UserToolRequest>(
        'user-tool-request',
        source.toolRequestId,
      );
      if (
        !primary ||
        primary.receiptArtifactHash !== source.toolReceiptArtifactHash ||
        primary.resultArtifactHash !== source.toolResultArtifactHash
      )
        fail('The primary source receipt/result identity is not registered to that tool request.');
      const used = this.cover(source, task, file, primary, scope);
      if (this.remaining < file.size && !this.cache.has(source.artifactHash))
        inconclusive('The complete source cannot fit the remaining bounded check budget.');
      const bytes = this.read(source.artifactHash, file.size, scope);
      if (bytes.length !== file.size)
        throw new SourceError(
          'HARNESS_ERROR',
          'The immutable source byte size does not match registration.',
        );
      const full = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      if (full.includes('\0'))
        inconclusive('Binary source material is not supported by this UTF-8 citation checker.');
      const boundary = (position: number) =>
        position === bytes.length || (bytes[position]! & 0xc0) !== 0x80;
      if (!boundary(source.offsetBytes) || !boundary(source.offsetBytes + source.bytesLength))
        fail('Citation byte offsets must fall on complete UTF-8 character boundaries.');
      for (const range of used) {
        if (!boundary(range.start) || !boundary(range.end))
          fail('The recorded read range splits a UTF-8 character.');
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
          bytes.subarray(range.start, range.end),
        );
        if (text !== range.text)
          fail('The actual read result text differs from the immutable source bytes.');
        const startLine = bytes.subarray(0, range.start).toString('utf8').split('\n').length;
        if (
          range.lines &&
          (range.lines.start !== startLine ||
            range.lines.end !== startLine + (text.match(/\n/g)?.length ?? 0))
        )
          fail('The recorded knowledge line mapping differs from actual UTF-8 text lines.');
      }
      const span = bytes.subarray(source.offsetBytes, source.offsetBytes + source.bytesLength);
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(span),
        contentHash = hash(span);
      if (source.quoteHash && source.quoteHash !== contentHash)
        fail('The claimed quotation hash differs from the actual source span.');
      const pdf = this.pdfQuote(file, bytes, source, scope);
      const startLine = bytes.subarray(0, source.offsetBytes).toString('utf8').split('\n').length;
      const verification: ResearchVerification = {
        status: 'PASS',
        reason: pdf
          ? 'The actual root-read derived text, registered physical-page mapping and original PDF content hash match. Coverage is source integrity only; extraction accuracy, visual correspondence, semantics and scientific conclusions were not checked.'
          : 'The registered UTF-8 span matches actual current root reads. Coverage is source integrity only; text line numbers are not PDF pages and semantic support was not checked.',
        scopeArtifactHashes: [...scope].sort(),
        observed: {
          contentHash,
          startLine,
          endLine: startLine + (text.match(/\n/g)?.length ?? 0),
          size: span.length,
          text,
          ...(pdf ? { pdf } : {}),
        },
      };
      return { verification, fullSize: file.size, text, ...(isPdf ? { pdf: true } : {}) };
    } catch (error) {
      return {
        verification: {
          status: error instanceof SourceError ? error.status : 'HARNESS_ERROR',
          reason:
            error instanceof SourceError
              ? error.message
              : 'Registered source artifacts or receipts could not be independently verified; no scientific conclusion follows.',
          scopeArtifactHashes: [...scope].sort(),
        },
        fullSize: 0,
        text: '',
        ...(isPdf ? { pdf: true } : {}),
      };
    }
  }
  verifySource(source: ResearchSource): ResearchVerification {
    return this.resolve(source).verification;
  }
  verifyAnalysis(analysis: ResearchAnalysis, sources: ResearchSource[]): ResearchVerification {
    const found = sources.filter((source) => source.id === analysis.dataSourceId);
    if (found.length !== 1)
      return {
        status: 'INCONCLUSIVE',
        reason:
          'Exactly one registered complete data source is required for numeric recomputation.',
        scopeArtifactHashes: [],
      };
    const source = found[0]!,
      result = this.resolve(source),
      verification = result.verification;
    if (result.pdf)
      return {
        status: verification.status === 'HARNESS_ERROR' ? 'HARNESS_ERROR' : 'INCONCLUSIVE',
        reason:
          'PDF extraction is derived text, not a registered original paired-observations dataset; numeric recomputation requires an independently supplied original JSON data file.',
        scopeArtifactHashes: verification.scopeArtifactHashes,
      };
    if (verification.status !== 'PASS')
      return {
        ...verification,
        reason: 'Data source verification did not pass: ' + verification.reason,
      };
    if (source.offsetBytes !== 0 || source.bytesLength !== result.fullSize)
      return {
        status: 'INCONCLUSIVE',
        reason:
          'Numeric recomputation requires the complete frozen data file and actual read coverage of every byte, not a page or quotation.',
        scopeArtifactHashes: verification.scopeArtifactHashes,
      };
    const {
      coverage: _coverage,
      studyValidity: _studyValidity,
      ...checked
    } = checkResearchMetrics(result.text, analysis);
    return {
      ...checked,
      scopeArtifactHashes: verification.scopeArtifactHashes,
    };
  }
  /** Bounded actor-built roster of actual read records. It is not a source-integrity PASS. */
  listRegisteredSources(
    options: { offset?: number; limit?: number } = {},
  ): RegisteredResearchSourcesPage {
    const offset = options.offset ?? 0,
      limit = options.limit ?? 16;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 32
    )
      throw new Error('INVALID_RESEARCH_SOURCE_CURSOR');
    const requests = this.currentReads(this.task).sort((a, b) => a.id.localeCompare(b.id));
    if (offset > requests.length) throw new Error('INVALID_RESEARCH_SOURCE_CURSOR');
    const items: RegisteredResearchSource[] = [],
      unavailable: RegisteredResearchSourcesPage['unavailable'] = [];
    let index = offset,
      scanned = 0;
    while (index < requests.length && items.length < limit && scanned < 64) {
      const request = requests[index]!,
        scope = new Set<string>();
      scanned++;
      try {
        const common = {
          id: 'source-' + hash(request.id),
          toolRequestId: request.id,
          toolReceiptArtifactHash: request.receiptArtifactHash!,
          toolResultArtifactHash: request.resultArtifactHash!,
          artifactHash: '0'.repeat(64),
          offsetBytes: 0,
          bytesLength: 1,
        };
        let source: ResearchSource;
        if (request.call.name === 'project.read')
          source = {
            ...common,
            kind: 'PROJECT',
            project: {
              snapshotId: request.snapshotId,
              manifestHash: request.manifestHash,
              path: request.call.arguments.path,
            },
          };
        else if (request.call.name === 'knowledge.read' && request.knowledge)
          source = {
            ...common,
            kind: 'KNOWLEDGE',
            knowledge: {
              collectionId: request.knowledge.collectionId,
              generationHash: request.knowledge.generationHash,
              documentId: request.call.arguments.documentId,
            },
          };
        else fail('Only registered root text reads can appear in the source roster.');
        const task = this.current(source);
        if (source.kind === 'PROJECT') {
          const result = ProjectToolResultSchema.parse(
            this.json(request.resultArtifactHash!, 32768, scope),
          );
          if (
            result.status !== 'OK' ||
            result.payload.kind !== 'read' ||
            result.sourceRefs.length !== 1
          )
            fail('The source roster requires an actual successful read result.');
          source = {
            ...source,
            artifactHash: result.sourceRefs[0]!.artifactHash,
            offsetBytes: result.payload.offsetBytes,
            bytesLength: result.payload.bytesRead,
          };
        } else {
          const result = KnowledgeToolResultSchema.parse(
            this.json(request.resultArtifactHash!, 32768, scope),
          );
          if (result.status !== 'OK' || result.payload.kind !== 'read')
            fail('The source roster requires an actual successful read result.');
          source = {
            ...source,
            artifactHash: result.payload.artifactHash,
            offsetBytes: result.payload.offsetBytes,
            bytesLength: result.payload.bytesRead,
          };
        }
        if (source.bytesLength === 0) {
          index++;
          continue;
        }
        const file = this.sourceFile(source, scope);
        this.range(request, source, task, file, scope);
        if (file.pdf) {
          const span = getPdfTextProvenance(
            file.pdf.manifest,
            file.pdf.origin,
            source.offsetBytes,
            source.bytesLength,
          ).pdfSpans[0];
          if (!span) {
            index++;
            continue;
          }
          source = {
            ...source,
            offsetBytes: span.startBytes,
            bytesLength: span.endBytes - span.startBytes,
          };
        }
        const first = requests.find((candidate) => this.sameSource(candidate, source));
        // One item per request keeps the continuation indexed by actual root read
        // records. The first record prefers the useful complete-file option when
        // all its byte intervals are covered by independently checked receipts.
        if (
          first?.id === request.id &&
          !file.pdf &&
          file.size > 0 &&
          file.size <= 65536 &&
          (source.offsetBytes !== 0 || source.bytesLength !== file.size)
        ) {
          const whole = {
            ...source,
            id: 'source-' + hash('whole:' + request.id),
            offsetBytes: 0,
            bytesLength: file.size,
          };
          try {
            this.cover(whole, task, file, request, scope);
            source = whole;
          } catch (error) {
            if (!(error instanceof SourceError) || error.status !== 'FAIL') throw error;
          }
        }
        source = {
          ...source,
          id: 'source-' + hash(canonicalJson([request.id, source.offsetBytes, source.bytesLength])),
        };
        const wholeFile = source.offsetBytes === 0 && source.bytesLength === file.size;
        items.push({
          source,
          label:
            file.path +
            (file.pdf
              ? ' · PDF物理页 ' +
                (getPdfTextProvenance(
                  file.pdf.manifest,
                  file.pdf.origin,
                  source.offsetBytes,
                  source.bytesLength,
                ).pdfSpans[0]!.pageIndex +
                  1)
              : '') +
            (wholeFile ? ' · 完整读取记录' : ' · 已读取片段'),
          readSpan: {
            startBytes: source.offsetBytes,
            endBytes: source.offsetBytes + source.bytesLength,
            totalBytes: file.size,
            wholeFile,
          },
        });
        index++;
      } catch (error) {
        const status = error instanceof SourceError ? error.status : 'HARNESS_ERROR';
        if (status === 'INCONCLUSIVE' && index > offset) break; // Retry this record with the next page's fresh bounded resolver.
        unavailable.push({
          toolRequestId: request.id,
          status,
          reason:
            error instanceof SourceError
              ? error.message
              : 'Registered source metadata could not be independently read.',
        });
        index++;
        if (status === 'INCONCLUSIVE') break;
      }
    }
    return {
      items,
      complete: index >= requests.length,
      nextOffset: index < requests.length ? index : null,
      scannedBytes: this.scannedBytes,
      unavailable,
    };
  }
}
