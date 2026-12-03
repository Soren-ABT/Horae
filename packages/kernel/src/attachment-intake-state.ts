import { createHash, randomUUID } from 'node:crypto';
import { win32 } from 'node:path';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  ATTACHMENT_LIMITS,
  AttachmentManifestSchema,
  AttachmentPreparationSchema,
  GetAttachmentPreparationInputSchema,
  ControlAttachmentPreparationInputSchema,
  type AttachmentPreparation,
} from '../../contracts/src/attachments.js';
import {
  BeginAttachmentIntakeInputSchema,
  FromRegisteredAttachmentIntakeInputSchema,
  ClaimAttachmentIntakeInputSchema,
  CaptureAttachmentIntakeInputSchema,
  StartAttachmentParserInputSchema,
  ParsedAttachmentIntakeInputSchema,
  FailAttachmentIntakeSourceInputSchema,
  CompleteAttachmentIntakeInputSchema,
  SettleAttachmentIntakeInputSchema,
  ResumeAttachmentIntakeInputSchema,
  AttachmentRegisteredDocumentSchema,
  attachmentCollectionKey,
  type AttachmentIntakeAttempt,
  type AttachmentIntakeAttemptSource,
  type AttachmentRegistration,
} from '../../contracts/src/attachment-intake-internal.js';
import {
  canStartPdfParser,
  type PdfImportProcessIdentity,
} from '../../contracts/src/pdf-import-internal.js';
import {
  KnowledgeGenerationSchema,
  type KnowledgeSummary,
  type KnowledgeDocument,
} from '../../contracts/src/knowledge.js';
import { ProjectManifestSchema } from '../../contracts/src/project.js';
import { ParsedPdfDocumentSchema, PDF_LIMITS } from '../../contracts/src/pdf.js';
import { classifyAttachmentFile, validateDocumentSelection } from '../../documents/src/capture.js';
export { classifyAttachmentFile } from '../../documents/src/capture.js';
import {
  attachmentPrivateCollectionId,
  validateAttachmentText,
} from '../../knowledge/src/attachment-generation.js';
import {
  matchesParsedPdfPage,
  validatePdfKnowledgeDocument,
} from '../../knowledge/src/pdf-generation.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { ListAttachmentIntakesInputSchema } from '../../contracts/src/attachment-intake-internal.js';
import { recoverableImports } from './task-recovery-queries.js';

export const ATTACHMENT_INTAKE_RECORD_KIND = 'attachment-intake';
const OWNER = 'attachment-intake-owner';
const TERMINAL = new Set(['READY', 'PARTIAL', 'FAILED', 'CANCELLED']);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
interface Source extends AttachmentIntakeAttemptSource {
  captured: { originalHash: string; originalSize: number; volume: number; fileId: string } | null;
  diagnostics: string[];
  registered?: zRegistered;
}
type zRegistered = ReturnType<typeof AttachmentRegisteredDocumentSchema.parse>;
interface IntakeRecord {
  requestId: string;
  intentHash: string;
  revision: number;
  state: AttachmentPreparation['state'];
  createdAt: string;
  updatedAt: string;
  sources: Source[];
  profileHash: string;
  resourceHash: string;
  attempts: number;
  attemptId: string | null;
  ownerEpoch: number;
  activeProcess: { index: number; identity: PdfImportProcessIdentity } | null;
  exitUnconfirmed: boolean;
  cancelRequested: boolean;
  diagnostics: string[];
  manifestHash: string | null;
  registrationHash: string | null;
}
export interface AttachmentIntakeAuthorityOptions {
  ownerEpoch: number;
  validateRegistration: (raw: { summary: KnowledgeSummary; catalog: unknown }) => KnowledgeSummary;
  /** Must resolve an actually registered public library document, never a bare CAS hash. */
  resolveRegisteredDocument: (target: {
    collectionId: string;
    generationHash: string;
    documentId: string;
  }) => unknown;
}
/** Private material preparation; creates no Task, grant, Run, bill or global library collection. */
export class AttachmentIntakeAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private options: AttachmentIntakeAuthorityOptions,
  ) {
    if (!Number.isSafeInteger(options.ownerEpoch) || options.ownerEpoch < 1)
      throw new Error('INVALID_ATTACHMENT_OWNER_EPOCH');
  }
  private write<T>(job: () => T): T {
    return this.store.transaction(() => {
      const prior = this.store.getRecord<{ ownerEpoch: number }>(OWNER, 'current');
      if (prior && prior.ownerEpoch > this.options.ownerEpoch)
        fail('ATTACHMENT_OWNER_STALE', 'This preparation owner has been superseded');
      if (!prior || prior.ownerEpoch < this.options.ownerEpoch)
        this.store.putRecord(OWNER, 'current', { ownerEpoch: this.options.ownerEpoch });
      return job();
    });
  }
  private record(id: string): IntakeRecord {
    const r = this.store.getRecord<IntakeRecord>(ATTACHMENT_INTAKE_RECORD_KIND, id);
    if (!r || r.requestId !== id)
      fail('ATTACHMENT_NOT_FOUND', 'Attachment preparation is not registered');
    return r;
  }
  private current(r: IntakeRecord): void {
    if (r.ownerEpoch !== this.options.ownerEpoch)
      fail('ATTACHMENT_OWNER_STALE', 'Recover the previous preparation owner first');
  }
  private version(r: IntakeRecord, revision: number): void {
    if (r.revision !== revision)
      fail('ATTACHMENT_VERSION_CONFLICT', 'Attachment preparation changed');
  }
  private fence(r: IntakeRecord, f: { attemptId: string; ownerEpoch: number }): void {
    this.current(r);
    if (r.attemptId !== f.attemptId || r.ownerEpoch !== f.ownerEpoch)
      fail('ATTACHMENT_ATTEMPT_STALE', 'This result belongs to another attempt');
  }
  private running(r: IntakeRecord): void {
    if (!['CAPTURING', 'PREPARING'].includes(r.state) || r.cancelRequested)
      fail('ATTACHMENT_NOT_RUNNING', 'Preparation no longer accepts results');
  }
  private source(r: IntakeRecord, index: number): Source {
    const s = r.sources[index];
    if (!s || s.index !== index)
      fail('ATTACHMENT_SOURCE_MISMATCH', 'Source is not in this preparation');
    return s;
  }
  private save(r: IntakeRecord, type: string): AttachmentPreparation {
    r.revision++;
    r.updatedAt = new Date().toISOString();
    this.store.putRecord(ATTACHMENT_INTAKE_RECORD_KIND, r.requestId, r);
    this.store.appendEvent({
      taskId: null,
      type,
      payload: {
        requestId: r.requestId,
        revision: r.revision,
        state: r.state,
        attemptId: r.attemptId,
        ownerEpoch: r.ownerEpoch,
      },
    });
    return this.view(r);
  }
  private view(r: IntakeRecord): AttachmentPreparation {
    const diagnostic = (s: string) =>
      /[A-Za-z]:[\\/]|\\\\/.test(s)
        ? 'A private filesystem diagnostic was recorded; local paths are withheld.'
        : s;
    const manifest = r.manifestHash
      ? AttachmentManifestSchema.parse(
          JSON.parse(this.artifacts.read(r.manifestHash, 256 * 1024).toString('utf8')),
        )
      : null;
    return AttachmentPreparationSchema.parse({
      requestId: r.requestId,
      revision: r.revision,
      state: r.state,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      items: r.sources.map((s) => ({
        id: s.id,
        fileName: s.fileName,
        kind: s.kind,
        state: s.failed
          ? 'FAILED'
          : manifest?.items.some((i) => i.id === s.id)
            ? 'READY'
            : s.captured
              ? 'CAPTURED'
              : 'PENDING',
        diagnostics: s.diagnostics.map(diagnostic),
        ...(s.captured
          ? { originalHash: s.captured.originalHash, originalSize: s.captured.originalSize }
          : {}),
      })),
      attempts: r.attempts,
      manifestHash: r.manifestHash,
      manifest,
      diagnostics: r.diagnostics.map(diagnostic),
      allowedActions: {
        cancel: !TERMINAL.has(r.state) && r.state !== 'CANCELLING',
        resume:
          r.state === 'RECOVERY_REQUIRED' &&
          !r.cancelRequested &&
          r.attempts < ATTACHMENT_LIMITS.attempts &&
          (!r.exitUnconfirmed || r.activeProcess !== null),
      },
    });
  }
  private create(
    requestId: string,
    intentHash: string,
    sources: Source[],
    profileHash: string,
    resourceHash: string,
  ): IntakeRecord {
    const now = new Date().toISOString();
    return {
      requestId,
      intentHash,
      sources,
      profileHash,
      resourceHash,
      createdAt: now,
      updatedAt: now,
      revision: 0,
      state: 'CAPTURING',
      attempts: 0,
      attemptId: null,
      ownerEpoch: this.options.ownerEpoch,
      activeProcess: null,
      exitUnconfirmed: false,
      cancelRequested: false,
      diagnostics: [],
      manifestHash: null,
      registrationHash: null,
    };
  }
  begin(raw: unknown): AttachmentPreparation {
    const input = BeginAttachmentIntakeInputSchema.parse(raw),
      paths = validateDocumentSelection(input.filePaths);
    const intentHash = sha(
      canonicalJson({
        filePaths: paths.map((p) => p.toLowerCase()),
        profileHash: input.profileHash,
        resourceHash: input.resourceHash,
      }),
    );
    return this.write(() => {
      const old = this.store.getRecord<IntakeRecord>(
        ATTACHMENT_INTAKE_RECORD_KIND,
        input.requestId,
      );
      if (old) {
        if (old.intentHash !== intentHash)
          fail('ATTACHMENT_ID_CONFLICT', 'Request identity has another frozen selection');
        return this.view(old);
      }
      const sources = paths.map((sourcePath, index): Source => {
        const fileName = win32.basename(sourcePath),
          kind = classifyAttachmentFile(fileName);
        return {
          index,
          id: sha(`${input.requestId}:${index}`),
          fileName,
          documentPath: `${String(index + 1).padStart(2, '0')}/${fileName}`,
          kind,
          failed: kind === 'UNSUPPORTED',
          sourcePath,
          captured: null,
          diagnostics: kind === 'UNSUPPORTED' ? ['ATTACHMENT_TYPE_UNSUPPORTED'] : [],
        };
      });
      return this.save(
        this.create(input.requestId, intentHash, sources, input.profileHash, input.resourceHash),
        'AttachmentPreparationCreated',
      );
    });
  }
  fromRegistered(raw: unknown): AttachmentPreparation {
    const input = FromRegisteredAttachmentIntakeInputSchema.parse(raw),
      intentHash = sha(canonicalJson(input.documents));
    return this.write(() => {
      const old = this.store.getRecord<IntakeRecord>(
        ATTACHMENT_INTAKE_RECORD_KIND,
        input.requestId,
      );
      if (old) {
        if (old.intentHash !== intentHash)
          fail('ATTACHMENT_ID_CONFLICT', 'Request identity has another frozen selection');
        return this.view(old);
      }
      const sources = input.documents.map((target, index): Source => {
        const registered = AttachmentRegisteredDocumentSchema.parse(
          this.options.resolveRegisteredDocument(target),
        );
        if (
          registered.summary.id !== target.collectionId ||
          registered.summary.generationHash !== target.generationHash ||
          registered.document.id !== target.documentId
        )
          fail(
            'ATTACHMENT_REGISTERED_MISMATCH',
            'Registered source differs from the selected document',
          );
        const generation = KnowledgeGenerationSchema.parse(
          JSON.parse(this.artifacts.read(target.generationHash, 4 * 1024 * 1024).toString('utf8')),
        );
        if (
          generation.collectionId !== target.collectionId ||
          !same(
            generation.documents.find((d) => d.id === target.documentId) ?? null,
            registered.document,
          )
        )
          fail(
            'ATTACHMENT_REGISTERED_MISMATCH',
            'Selected document differs from its immutable generation',
          );
        const d = registered.document,
          originalHash = d.mediaType === 'application/pdf' ? d.origin.originalHash : d.artifactHash,
          originalSize = d.mediaType === 'application/pdf' ? d.origin.originalSize : d.size;
        return {
          index,
          id: sha(`${input.requestId}:${index}`),
          fileName: win32.basename(d.path),
          documentPath: d.path,
          kind: 'REGISTERED',
          failed: false,
          captured: { originalHash, originalSize, volume: 0, fileId: '0000000000000000' },
          registered,
          diagnostics: [],
        };
      });
      const r = this.create(input.requestId, intentHash, sources, '0'.repeat(64), '0'.repeat(64));
      return this.publish(r, []);
    });
  }
  get(raw: unknown): AttachmentPreparation | null {
    const { requestId } = GetAttachmentPreparationInputSchema.parse(raw),
      r = this.store.getRecord<IntakeRecord>(ATTACHMENT_INTAKE_RECORD_KIND, requestId);
    return r ? this.view(r) : null;
  }
  list(raw: unknown = {}): {
    items: AttachmentPreparation[];
    total: number;
    nextOffset: number | null;
  } {
    const { offset, limit } = ListAttachmentIntakesInputSchema.parse(raw);
    const records = this.store
      .listRecords<IntakeRecord>(ATTACHMENT_INTAKE_RECORD_KIND)
      .sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || a.requestId.localeCompare(b.requestId),
      );
    const end = Math.min(records.length, offset + limit);
    return {
      items: records.slice(offset, end).map((r) => this.view(r)),
      total: records.length,
      nextOffset: end < records.length ? end : null,
    };
  }
  inspect(raw: unknown): AttachmentIntakeAttempt {
    const r = this.record(GetAttachmentPreparationInputSchema.parse(raw).requestId);
    return {
      requestId: r.requestId,
      revision: r.revision,
      ownerEpoch: r.ownerEpoch,
      attemptId: r.attemptId,
      profileHash: r.profileHash,
      resourceHash: r.resourceHash,
      activeProcess: r.activeProcess,
      exitUnconfirmed: r.exitUnconfirmed,
      sources: r.sources.map((s) => ({
        index: s.index,
        id: s.id,
        fileName: s.fileName,
        documentPath: s.documentPath,
        kind: s.kind,
        failed: s.failed,
        ...(s.captured
          ? { originalHash: s.captured.originalHash, originalSize: s.captured.originalSize }
          : s.sourcePath
            ? { sourcePath: s.sourcePath }
            : {}),
        ...(s.parsedArtifactHash ? { parsedArtifactHash: s.parsedArtifactHash } : {}),
      })),
    };
  }
  claim(raw: unknown): AttachmentIntakeAttempt & { attemptId: string } {
    const i = ClaimAttachmentIntakeInputSchema.parse(raw);
    return this.write(() => {
      const r = this.record(i.requestId);
      this.current(r);
      this.version(r, i.expectedRevision);
      this.profile(r, i);
      if (
        !['CAPTURING', 'PREPARING'].includes(r.state) ||
        r.attemptId ||
        r.activeProcess ||
        r.exitUnconfirmed ||
        r.cancelRequested
      )
        fail(
          'ATTACHMENT_NOT_CLAIMABLE',
          'Explicitly recover a quiescent preparation before another attempt',
        );
      if (r.attempts >= ATTACHMENT_LIMITS.attempts)
        fail('ATTACHMENT_ATTEMPT_LIMIT', 'Preparation attempts exhausted');
      this.verifyFrozen(r);
      r.attemptId = randomUUID();
      r.attempts++;
      this.save(r, 'AttachmentPreparationClaimed');
      return this.inspect({ requestId: i.requestId }) as AttachmentIntakeAttempt & {
        attemptId: string;
      };
    });
  }
  private profile(r: IntakeRecord, i: { profileHash: string; resourceHash: string }): void {
    if (r.profileHash !== i.profileHash || r.resourceHash !== i.resourceHash)
      fail('ATTACHMENT_PROFILE_CHANGED', 'The frozen PDF parser profile changed');
  }
  captured(raw: unknown): AttachmentPreparation {
    const i = CaptureAttachmentIntakeInputSchema.parse(raw);
    return this.write(() => {
      const r = this.record(i.requestId);
      this.fence(r, i);
      this.running(r);
      const s = this.source(r, i.index);
      const value = {
        originalHash: i.originalHash,
        originalSize: i.originalSize,
        volume: i.volume,
        fileId: i.fileId.toLowerCase(),
      };
      if (s.captured) {
        if (!same(s.captured, value))
          fail('ATTACHMENT_CAPTURE_CONFLICT', 'A frozen original cannot be replaced');
        return this.view(r);
      }
      if (s.failed || !['TEXT', 'PDF'].includes(s.kind) || r.activeProcess)
        fail('ATTACHMENT_CAPTURE_ORDER', 'This source cannot capture an original');
      const max = s.kind === 'TEXT' ? ATTACHMENT_LIMITS.textFileBytes : PDF_LIMITS.originalBytes;
      if (
        i.originalSize > max ||
        (s.kind === 'PDF' && i.originalSize === 0) ||
        this.artifacts.read(i.originalHash, max).length !== i.originalSize
      )
        fail('ATTACHMENT_ORIGINAL_MISMATCH', 'Original size differs from its frozen file');
      if (
        r.sources.some((x) => x.captured?.volume === i.volume && x.captured.fileId === value.fileId)
      )
        fail('ATTACHMENT_DUPLICATE_FILE', 'Two selections identify the same native file');
      if (
        r.sources.reduce((n, x) => n + (x.captured?.originalSize ?? 0), 0) + i.originalSize >
        ATTACHMENT_LIMITS.originalBatchBytes
      )
        fail('ATTACHMENT_BATCH_LIMIT', 'Captured originals exceed the batch allowance');
      s.captured = value;
      delete s.sourcePath;
      if (s.kind === 'TEXT') validateAttachmentText(this.artifacts.read(i.originalHash, max));
      if (r.sources.every((x) => x.failed || x.captured)) r.state = 'PREPARING';
      return this.save(r, 'AttachmentOriginalCaptured');
    });
  }
  parserStarted(raw: unknown): AttachmentPreparation {
    const i = StartAttachmentParserInputSchema.parse(raw);
    return this.write(() => {
      const r = this.record(i.requestId);
      this.fence(r, i);
      this.running(r);
      const s = this.source(r, i.index);
      if (
        !canStartPdfParser(r.activeProcess, i) ||
        r.sources.some((x) => !x.failed && !x.captured) ||
        !s.captured ||
        s.failed ||
        s.kind !== 'PDF' ||
        s.parsedArtifactHash
      )
        fail('ATTACHMENT_PARSER_ORDER', 'Only one selected captured PDF may enter the parser');
      if (win32.normalize(i.identity.executablePath) !== i.identity.executablePath)
        fail('ATTACHMENT_PROCESS_IDENTITY', 'Parser image is not canonical');
      this.verifyOriginal(s);
      r.activeProcess = { index: i.index, identity: i.identity };
      r.exitUnconfirmed = true;
      r.state = 'PREPARING';
      return this.save(r, 'AttachmentParserStarted');
    });
  }
  private parsedValue(r: IntakeRecord, s: Source, hash: string) {
    const p = ParsedPdfDocumentSchema.parse(
      JSON.parse(this.artifacts.read(hash, 32 * 1024 * 1024).toString('utf8')),
    );
    if (
      !s.captured ||
      p.originalHash !== s.captured.originalHash ||
      p.originalSize !== s.captured.originalSize ||
      p.extractor.profileHash !== r.profileHash ||
      p.extractor.resourceHash !== r.resourceHash
    )
      fail('ATTACHMENT_PARSED_MISMATCH', 'Parsed result differs from frozen original or profile');
    return p;
  }
  parsed(raw: unknown): AttachmentPreparation {
    const i = ParsedAttachmentIntakeInputSchema.parse(raw);
    return this.write(() => {
      const r = this.record(i.requestId);
      this.fence(r, i);
      this.running(r);
      const s = this.source(r, i.index);
      if (s.parsedArtifactHash) {
        if (s.parsedArtifactHash !== i.parsedArtifactHash)
          fail('ATTACHMENT_PARSED_CONFLICT', 'A completed parser result cannot be replaced');
        return this.view(r);
      }
      if (s.failed || r.activeProcess?.index !== i.index)
        fail('ATTACHMENT_PROCESS_IDENTITY', 'No matching parser is active');
      this.verifyOriginal(s);
      this.parsedValue(r, s, i.parsedArtifactHash);
      s.parsedArtifactHash = i.parsedArtifactHash;
      r.activeProcess = null;
      r.exitUnconfirmed = false;
      return this.save(r, 'AttachmentPdfParsed');
    });
  }
  sourceFailed(raw: unknown): AttachmentPreparation {
    const i = FailAttachmentIntakeSourceInputSchema.parse(raw);
    return this.write(() => {
      const r = this.record(i.requestId);
      this.fence(r, i);
      this.running(r);
      const s = this.source(r, i.index);
      if (
        r.activeProcess &&
        (r.activeProcess.index !== i.index ||
          !i.identity ||
          !same(r.activeProcess.identity, i.identity))
      )
        fail('ATTACHMENT_PROCESS_IDENTITY', 'A source failure cannot close another parser');
      if (s.parsedArtifactHash || s.registered)
        fail('ATTACHMENT_SOURCE_SETTLED', 'A completed source cannot later fail');
      s.failed = true;
      s.diagnostics = i.diagnostics;
      if (r.activeProcess) {
        r.activeProcess = null;
        r.exitUnconfirmed = false;
      }
      if (r.sources.every((x) => x.failed || x.captured)) r.state = 'PREPARING';
      return this.save(r, 'AttachmentSourceFailed');
    });
  }
  private verifyOriginal(s: Source): void {
    if (
      !s.captured ||
      this.artifacts.read(s.captured.originalHash, ATTACHMENT_LIMITS.originalFileBytes).length !==
        s.captured.originalSize
    )
      fail('ATTACHMENT_ORIGINAL_MISMATCH', 'Frozen original is unavailable or changed');
  }
  private verifyFrozen(r: IntakeRecord): void {
    for (const s of r.sources) {
      if (s.captured) this.verifyOriginal(s);
      if (s.parsedArtifactHash) this.parsedValue(r, s, s.parsedArtifactHash);
    }
  }
  complete(raw: unknown): AttachmentPreparation {
    const i = CompleteAttachmentIntakeInputSchema.parse(raw);
    return this.write(() => {
      const r = this.record(i.requestId);
      this.fence(r, i);
      if (['READY', 'PARTIAL'].includes(r.state)) {
        if (r.registrationHash !== sha(canonicalJson(i.registrations)))
          fail('ATTACHMENT_PUBLICATION_CONFLICT', 'Published materials are immutable');
        return this.view(r);
      }
      this.running(r);
      return this.publish(r, i.registrations);
    });
  }
  private publish(
    r: IntakeRecord,
    registrations: Array<{ summary: KnowledgeSummary; catalog: unknown }>,
  ): AttachmentPreparation {
    if (
      r.activeProcess ||
      r.exitUnconfirmed ||
      r.sources.some(
        (s) => !s.failed && (!s.captured || (s.kind === 'PDF' && !s.parsedArtifactHash)),
      )
    )
      fail(
        'ATTACHMENT_INCOMPLETE',
        'Every selected source must settle and every parser must confirm exit before publication',
      );
    this.verifyFrozen(r);
    const ready = r.sources.filter((s) => !s.failed);
    if (!ready.length) {
      r.state = 'FAILED';
      r.diagnostics = ['No selected file is readable.'];
      return this.save(r, 'AttachmentPreparationFailed');
    }
    const registered = registrations.map((entry) => {
      const summary = this.options.validateRegistration(entry);
      if (!same(summary, entry.summary))
        fail('ATTACHMENT_REGISTRATION_MISMATCH', 'Validated summary differs');
      const generation = KnowledgeGenerationSchema.parse(
        JSON.parse(this.artifacts.read(summary.generationHash, 4 * 1024 * 1024).toString('utf8')),
      );
      const kind = generation.version === 1 ? 'TEXT' : 'PDF';
      const expected = ready.filter((s) => s.kind === kind);
      if (
        summary.id !== attachmentPrivateCollectionId(r.requestId, kind) ||
        generation.previousGenerationHash !== null ||
        generation.excludedCount !== 0 ||
        generation.documents.length !== expected.length ||
        !expected.length
      )
        fail(
          'ATTACHMENT_GENERATION_MISMATCH',
          'Private generation does not represent the selected source group',
        );
      if (generation.version === 1) {
        const manifest = ProjectManifestSchema.parse(
          JSON.parse(
            this.artifacts.read(generation.sourceManifestHash, 4 * 1024 * 1024).toString('utf8'),
          ),
        );
        const expectedEntries = expected
          .map((s) => ({
            path: s.documentPath,
            artifactHash: s.captured!.originalHash,
            size: s.captured!.originalSize,
          }))
          .sort((a, b) => (a.path < b.path ? -1 : 1));
        if (!same(manifest.entries, expectedEntries))
          fail(
            'ATTACHMENT_INPUT_MISMATCH',
            'Text source manifest differs from the captured originals',
          );
      }
      for (const s of expected) {
        const d = generation.documents.find((d) => d.path === s.documentPath);
        if (!d || d.id !== sha(s.documentPath) || d.title !== s.fileName)
          fail('ATTACHMENT_DOCUMENT_MISMATCH', 'Document identity differs from selected source');
        this.verifyDocument(r, s, d);
      }
      return { ...entry, summary, generation };
    });
    const expectedGroups = new Set(ready.filter((s) => s.kind !== 'REGISTERED').map((s) => s.kind));
    if (
      registered.length !== expectedGroups.size ||
      new Set(registered.map((v) => v.summary.id)).size !== registered.length
    )
      fail('ATTACHMENT_GENERATION_MISMATCH', 'Missing or duplicate private generation');
    const items = ready.map((s) => {
      const entry =
        s.registered ??
        registered.find(
          (v) =>
            v.summary.id === attachmentPrivateCollectionId(r.requestId, s.kind as 'TEXT' | 'PDF'),
        );
      if (!entry) fail('ATTACHMENT_REGISTRATION_MISMATCH', 'Source has no exact registration');
      if (s.registered) {
        const validated = this.options.validateRegistration(s.registered);
        if (!same(validated, s.registered.summary))
          fail('ATTACHMENT_REGISTERED_MISMATCH', 'Registered source changed');
      }
      const document =
        s.registered?.document ??
        ('generation' in entry
          ? entry.generation.documents.find((d: KnowledgeDocument) => d.path === s.documentPath)
          : undefined);
      if (!document)
        fail('ATTACHMENT_DOCUMENT_MISMATCH', 'Selected document is not in its generation');
      if (s.registered) this.verifyDocument(r, s, document);
      const catalog = entry.catalog as AttachmentRegistration['catalog'];
      return {
        id: s.id,
        fileName: s.fileName,
        originalHash: s.captured!.originalHash,
        originalSize: s.captured!.originalSize,
        binding: {
          collectionId: entry.summary.id,
          generationHash: entry.summary.generationHash,
          catalogHash: catalog.catalogHash,
        },
        document,
      };
    });
    const manifest = AttachmentManifestSchema.parse({
      version: 1,
      kind: 'message-attachment-manifest',
      requestId: r.requestId,
      createdAt: r.createdAt,
      items,
      failedItems: r.sources
        .filter((s) => s.failed)
        .map((s) => ({ id: s.id, fileName: s.fileName, diagnostics: s.diagnostics })),
    });
    const manifestHash = this.artifacts.put(canonicalJson(manifest)).hash;
    const marker = { requestId: r.requestId, manifestHash };
    this.immutable('prepared-attachment', r.requestId, marker);
    for (const entry of registered) {
      this.immutable(
        'attachment-collection',
        attachmentCollectionKey(r.requestId, entry.summary.id, entry.summary.generationHash),
        { ...marker, summary: entry.summary, catalog: entry.catalog },
      );
      this.immutable(
        'attachment-generation-index',
        `${entry.summary.id}:${entry.summary.generationHash}`,
        marker,
      );
    }
    r.manifestHash = manifestHash;
    r.registrationHash = sha(canonicalJson(registrations));
    r.state = manifest.failedItems.length ? 'PARTIAL' : 'READY';
    return this.save(r, 'AttachmentPreparationPublished');
  }
  private immutable(kind: string, key: string, value: unknown): void {
    const prior = this.store.getRecord(kind, key);
    if (prior && !same(prior, value))
      fail(
        'ATTACHMENT_PUBLICATION_CONFLICT',
        'A published registration identity cannot be replaced',
      );
    this.store.putRecord(kind, key, value);
  }
  private verifyDocument(r: IntakeRecord, s: Source, d: KnowledgeDocument): void {
    this.verifyOriginal(s);
    if (
      (s.kind === 'PDF' && d.mediaType !== 'application/pdf') ||
      (s.kind === 'TEXT' && d.mediaType === 'application/pdf')
    )
      fail('ATTACHMENT_DOCUMENT_MISMATCH', 'Document type differs from the frozen selected source');
    if (d.mediaType === 'application/pdf') {
      if (
        d.origin.originalHash !== s.captured!.originalHash ||
        d.origin.originalSize !== s.captured!.originalSize
      )
        fail('ATTACHMENT_DOCUMENT_MISMATCH', 'PDF original differs');
      const { manifest } = validatePdfKnowledgeDocument(this.artifacts.directory, d);
      if (s.parsedArtifactHash) {
        const parsed = this.parsedValue(r, s, s.parsedArtifactHash);
        if (
          !same(manifest.extractor, parsed.extractor) ||
          !same(manifest.diagnostics, parsed.diagnostics) ||
          manifest.pageCount !== parsed.pageCount
        )
          fail('ATTACHMENT_DERIVATION_MISMATCH', 'PDF publication differs from parser output');
        if (
          !parsed.pages.every((page, index) => matchesParsedPdfPage(manifest.pages[index]!, page))
        )
          fail('ATTACHMENT_DERIVATION_MISMATCH', 'PDF page differs from parser output');
      }
    } else {
      if (d.artifactHash !== s.captured!.originalHash || d.size !== s.captured!.originalSize)
        fail('ATTACHMENT_DOCUMENT_MISMATCH', 'Text publication differs from original bytes');
      validateAttachmentText(this.artifacts.read(d.artifactHash, ATTACHMENT_LIMITS.textFileBytes));
    }
  }
  requestCancel(raw: unknown): AttachmentPreparation {
    const i = ControlAttachmentPreparationInputSchema.parse(raw);
    return this.write(() => {
      const r = this.record(i.requestId);
      this.current(r);
      this.version(r, i.expectedRevision);
      if (!this.view(r).allowedActions.cancel)
        fail('ATTACHMENT_CANCEL_UNAVAILABLE', 'Preparation cannot be cancelled in this state');
      r.cancelRequested = true;
      r.state = r.attemptId ? 'CANCELLING' : 'CANCELLED';
      return this.save(r, 'AttachmentCancellationRequested');
    });
  }
  settle(raw: unknown): AttachmentPreparation {
    const i = SettleAttachmentIntakeInputSchema.parse(raw);
    return this.write(() => {
      const r = this.record(i.requestId);
      this.fence(r, i);
      if (TERMINAL.has(r.state))
        fail('ATTACHMENT_TERMINAL', 'A terminal preparation cannot be settled');
      if (
        r.activeProcess &&
        (i.index !== r.activeProcess.index ||
          !i.identity ||
          !same(i.identity, r.activeProcess.identity))
      )
        fail('ATTACHMENT_PROCESS_IDENTITY', 'Exit must match the exact active parser');
      if (i.outcome === 'CANCELLED' && !r.cancelRequested)
        fail('ATTACHMENT_CANCEL_NOT_REQUESTED', 'Cancellation was not requested');
      r.exitUnconfirmed = !i.exitObserved;
      if (i.exitObserved) r.activeProcess = null;
      r.state = !i.exitObserved ? 'RECOVERY_REQUIRED' : r.cancelRequested ? 'CANCELLED' : i.outcome;
      r.diagnostics = i.diagnostics;
      return this.save(r, 'AttachmentAttemptSettled');
    });
  }
  recover(): AttachmentPreparation[] {
    if (!this.store.hasRecords(ATTACHMENT_INTAKE_RECORD_KIND)) return [];
    return this.write(() => {
      const result: AttachmentPreparation[] = [];
      for (const r of recoverableImports<IntakeRecord>(
        this.store,
        ATTACHMENT_INTAKE_RECORD_KIND,
        this.options.ownerEpoch,
      )) {
        r.ownerEpoch = this.options.ownerEpoch;
        r.state = 'RECOVERY_REQUIRED';
        r.exitUnconfirmed ||= r.activeProcess !== null;
        r.diagnostics = ['The previous preparation owner stopped. Explicit recovery is required.'];
        result.push(this.save(r, 'AttachmentRecoveryRequired'));
      }
      return result;
    });
  }
  resume(raw: unknown): AttachmentPreparation {
    const i = ResumeAttachmentIntakeInputSchema.parse(raw);
    return this.write(() => {
      const r = this.record(i.requestId);
      this.current(r);
      this.version(r, i.expectedRevision);
      this.profile(r, i);
      if (!this.view(r).allowedActions.resume)
        fail('ATTACHMENT_RESUME_UNAVAILABLE', 'Preparation cannot resume');
      if (r.activeProcess) {
        if (
          !i.observation ||
          !same(i.observation.identity, r.activeProcess.identity) ||
          !['EXITED', 'REPLACED'].includes(i.observation.state)
        )
          fail(
            'ATTACHMENT_EXIT_UNCONFIRMED',
            'The exact previous process must be observed exited or replaced',
          );
      } else if (r.exitUnconfirmed)
        fail('ATTACHMENT_EXIT_UNCONFIRMED', 'No exact prior exit observation is available');
      this.verifyFrozen(r);
      r.activeProcess = null;
      r.exitUnconfirmed = false;
      r.attemptId = null;
      r.state = r.sources.every((s) => s.failed || s.captured) ? 'PREPARING' : 'CAPTURING';
      r.diagnostics = [];
      return this.save(r, 'AttachmentPreparationResumed');
    });
  }
}
