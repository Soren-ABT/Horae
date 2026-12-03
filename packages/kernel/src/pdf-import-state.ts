import { createHash, randomUUID } from 'node:crypto';
import { win32 } from 'node:path';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  BeginPdfImportInputSchema,
  ClaimPdfImportInputSchema,
  CapturePdfImportInputSchema,
  StartPdfImportParserInputSchema,
  canStartPdfParser,
  ParsedPdfImportInputSchema,
  CompletePdfImportInputSchema,
  SettlePdfImportInputSchema,
  ResumePdfImportInputSchema,
  type PdfImportAttempt,
  type PdfImportProcessIdentity,
} from '../../contracts/src/pdf-import-internal.js';
import {
  KnowledgePdfImportSchema,
  GetKnowledgePdfImportInputSchema,
  ListKnowledgePdfImportsInputSchema,
  ControlKnowledgePdfImportInputSchema,
  type KnowledgePdfImport,
  type KnowledgePdfImportsPage,
} from '../../contracts/src/pdf-api.js';
import { KnowledgeGenerationSchema, type KnowledgeSummary } from '../../contracts/src/knowledge.js';
import {
  PDF_LIMITS,
  ParsedPdfDocumentSchema,
  PdfInputManifestSchema,
  type ParsedPdfDocument,
} from '../../contracts/src/pdf.js';
import { validatePdfSelection } from '../../documents/src/capture.js';
import {
  matchesParsedPdfPage,
  validatePdfKnowledgeDocument,
} from '../../knowledge/src/pdf-generation.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';

import { recoverableImports } from './task-recovery-queries.js';

export const PDF_IMPORT_RECORD_KIND = 'knowledge-pdf-import';
const OWNER_KIND = 'knowledge-pdf-import-owner';
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
interface Source {
  index: number;
  fileName: string;
  documentPath: string;
  sourcePath: string;
  captured: { originalHash: string; originalSize: number; volume: number; fileId: string } | null;
  parsedArtifactHash: string | null;
  failed: boolean;
  diagnostics: string[];
}
interface Record {
  requestId: string;
  intentHash: string;
  revision: number;
  state: KnowledgePdfImport['state'];
  label: string;
  createdAt: string;
  updatedAt: string;
  sources: Source[];
  profileHash: string;
  resourceHash: string;
  collectionId: string;
  attempts: number;
  attemptId: string | null;
  ownerEpoch: number;
  activeProcess: { index: number; identity: PdfImportProcessIdentity } | null;
  exitUnconfirmed: boolean;
  cancelRequested: boolean;
  collection: KnowledgeSummary | null;
  diagnostics: string[];
  registrationHash: string | null;
}
export interface PdfImportAuthorityOptions {
  ownerEpoch: number;
  registerKnowledge: (raw: { summary: KnowledgeSummary; catalog: unknown }) => KnowledgeSummary;
}

/** Global import state only: no task, Run, model operation or task budget can be created here. */
export class PdfImportAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private options: PdfImportAuthorityOptions,
  ) {
    if (!Number.isSafeInteger(options.ownerEpoch) || options.ownerEpoch < 1)
      throw new Error('INVALID_PDF_OWNER_EPOCH');
  }
  private write<T>(job: () => T): T {
    return this.store.transaction(() => {
      const known = this.store.getRecord<{ ownerEpoch: number }>(OWNER_KIND, 'current');
      if (known && known.ownerEpoch > this.options.ownerEpoch)
        fail('PDF_IMPORT_OWNER_STALE', 'The import writer has been superseded');
      if (!known || known.ownerEpoch < this.options.ownerEpoch)
        this.store.putRecord(OWNER_KIND, 'current', { ownerEpoch: this.options.ownerEpoch });
      return job();
    });
  }
  private record(requestId: string): Record {
    const record = this.store.getRecord<Record>(PDF_IMPORT_RECORD_KIND, requestId);
    if (!record || record.requestId !== requestId)
      fail('PDF_IMPORT_NOT_FOUND', 'PDF import does not exist');
    return record;
  }
  private current(record: Record): void {
    if (record.ownerEpoch !== this.options.ownerEpoch)
      fail('PDF_IMPORT_OWNER_STALE', 'Recover the previous import owner before mutating it');
  }
  private fence(record: Record, input: { attemptId: string; ownerEpoch: number }): void {
    this.current(record);
    if (
      !record.attemptId ||
      record.attemptId !== input.attemptId ||
      record.ownerEpoch !== input.ownerEpoch
    )
      fail('PDF_IMPORT_ATTEMPT_STALE', 'Import completion belongs to another attempt or owner');
  }
  private version(record: Record, revision: number): void {
    if (record.revision !== revision)
      fail('PDF_IMPORT_VERSION_CONFLICT', 'PDF import changed; read the current state');
  }
  private profile(record: Record, input: { profileHash: string; resourceHash: string }): void {
    if (record.profileHash !== input.profileHash || record.resourceHash !== input.resourceHash)
      fail('PDF_IMPORT_PROFILE_CHANGED', 'The frozen parser profile or resources have changed');
  }
  private source(record: Record, index: number): Source {
    const source = record.sources[index];
    if (!source || source.index !== index)
      fail('PDF_IMPORT_SOURCE_MISMATCH', 'Source does not belong to this selected batch');
    return source;
  }
  private save(record: Record, type: string): KnowledgePdfImport {
    record.revision++;
    record.updatedAt = new Date().toISOString();
    this.store.putRecord(PDF_IMPORT_RECORD_KIND, record.requestId, record);
    this.store.appendEvent({
      taskId: null,
      type,
      payload: {
        requestId: record.requestId,
        revision: record.revision,
        state: record.state,
        ownerEpoch: record.ownerEpoch,
        attemptId: record.attemptId,
      },
    });
    return this.view(record);
  }
  private view(record: Record): KnowledgePdfImport {
    const publicDiagnostic = (line: string) =>
      /[A-Za-z]:[\\/]|\\\\/.test(line)
        ? 'A local filesystem diagnostic was recorded. Private paths are withheld.'
        : line;
    return KnowledgePdfImportSchema.parse({
      requestId: record.requestId,
      revision: record.revision,
      state: record.state,
      label: record.label,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      sources: record.sources.map((source) => ({
        index: source.index,
        fileName: source.fileName,
        state: source.failed
          ? 'FAILED'
          : source.parsedArtifactHash
            ? 'PARSED'
            : source.captured
              ? 'CAPTURED'
              : 'PENDING',
        ...(source.captured
          ? {
              originalHash: source.captured.originalHash,
              originalSize: source.captured.originalSize,
            }
          : {}),
        diagnostics: source.diagnostics.map(publicDiagnostic),
      })),
      attempts: record.attempts,
      profileHash: record.profileHash,
      collection: record.collection,
      diagnostics: record.diagnostics.map(publicDiagnostic),
      allowedActions: {
        cancel: !['READY', 'FAILED', 'CANCELLED', 'CANCELLING'].includes(record.state),
        resume:
          record.state === 'RECOVERY_REQUIRED' &&
          record.attempts < 3 &&
          !record.cancelRequested &&
          (!record.exitUnconfirmed || record.activeProcess !== null),
      },
    });
  }
  begin(raw: unknown): KnowledgePdfImport {
    const input = BeginPdfImportInputSchema.parse(raw);
    const paths = validatePdfSelection(input.filePaths).sort((a, b) =>
      a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0,
    );
    const intentHash = sha(
      canonicalJson({
        filePaths: paths.map((path) => path.toLowerCase()),
        label: input.label,
        profileHash: input.profileHash,
        resourceHash: input.resourceHash,
      }),
    );
    return this.write(() => {
      const previous = this.store.getRecord<Record>(PDF_IMPORT_RECORD_KIND, input.requestId);
      if (previous) {
        if (previous.intentHash !== intentHash)
          fail(
            'PDF_IMPORT_ID_CONFLICT',
            'This request identity already has a different selected batch or profile',
          );
        return this.view(previous);
      }
      const now = new Date().toISOString();
      const record: Record = {
        requestId: input.requestId,
        intentHash,
        revision: 0,
        state: 'CAPTURING',
        label: input.label,
        createdAt: now,
        updatedAt: now,
        sources: paths.map((sourcePath, index) => ({
          index,
          sourcePath,
          fileName: win32.basename(sourcePath),
          documentPath: `${String(index + 1).padStart(2, '0')}/${win32.basename(sourcePath)}`,
          captured: null,
          parsedArtifactHash: null,
          failed: false,
          diagnostics: [],
        })),
        profileHash: input.profileHash,
        resourceHash: input.resourceHash,
        collectionId: 'pdf-' + sha(input.requestId).slice(0, 48),
        attempts: 0,
        attemptId: null,
        ownerEpoch: this.options.ownerEpoch,
        activeProcess: null,
        exitUnconfirmed: false,
        cancelRequested: false,
        collection: null,
        diagnostics: [],
        registrationHash: null,
      };
      return this.save(record, 'PdfImportCreated');
    });
  }
  get(raw: unknown): KnowledgePdfImport | null {
    const { requestId } = GetKnowledgePdfImportInputSchema.parse(raw);
    const record = this.store.getRecord<Record>(PDF_IMPORT_RECORD_KIND, requestId);
    return record ? this.view(record) : null;
  }
  list(raw: unknown): KnowledgePdfImportsPage {
    const { offset, limit } = ListKnowledgePdfImportsInputSchema.parse(raw);
    const records = this.store
      .listRecords<Record>(PDF_IMPORT_RECORD_KIND)
      .sort(
        (a, b) => b.createdAt.localeCompare(a.createdAt) || a.requestId.localeCompare(b.requestId),
      );
    const next = Math.min(records.length, offset + limit);
    return {
      items: records.slice(offset, next).map((record) => this.view(record)),
      total: records.length,
      nextOffset: next < records.length ? next : null,
    };
  }
  /** Trusted service projection. Raw source paths disappear after successful capture. */
  inspect(raw: unknown): PdfImportAttempt {
    const record = this.record(GetKnowledgePdfImportInputSchema.parse(raw).requestId);
    return {
      requestId: record.requestId,
      attemptId: record.attemptId,
      ownerEpoch: record.ownerEpoch,
      revision: record.revision,
      collection: { id: record.collectionId, label: record.label },
      profileHash: record.profileHash,
      resourceHash: record.resourceHash,
      sources: record.sources.map((source) => ({
        index: source.index,
        fileName: source.fileName,
        documentPath: source.documentPath,
        ...(source.captured
          ? {
              originalHash: source.captured.originalHash,
              originalSize: source.captured.originalSize,
            }
          : { sourcePath: source.sourcePath }),
        ...(source.parsedArtifactHash ? { parsedArtifactHash: source.parsedArtifactHash } : {}),
      })),
      activeProcess: record.activeProcess,
      exitUnconfirmed: record.exitUnconfirmed,
    };
  }
  claim(raw: unknown): PdfImportAttempt & { attemptId: string } {
    const input = ClaimPdfImportInputSchema.parse(raw);
    return this.write(() => {
      const record = this.record(input.requestId);
      this.current(record);
      this.version(record, input.expectedRevision);
      this.profile(record, input);
      if (
        !['CAPTURING', 'CAPTURED'].includes(record.state) ||
        record.attemptId ||
        record.activeProcess ||
        record.exitUnconfirmed ||
        record.cancelRequested
      )
        fail(
          'PDF_IMPORT_NOT_CLAIMABLE',
          'An import must be quiescent and explicitly resumed before another attempt',
        );
      if (record.attempts >= 3)
        fail('PDF_IMPORT_ATTEMPT_LIMIT', 'The import attempt allowance has been exhausted');
      this.verifyFrozen(record);
      record.attemptId = randomUUID();
      record.attempts++;
      this.save(record, 'PdfImportClaimed');
      return this.inspect({ requestId: input.requestId }) as PdfImportAttempt & {
        attemptId: string;
      };
    });
  }
  private running(record: Record): void {
    if (!['CAPTURING', 'CAPTURED', 'PARSING'].includes(record.state) || record.cancelRequested)
      fail('PDF_IMPORT_NOT_RUNNING', 'This import no longer accepts capture or parser results');
  }
  captured(raw: unknown): KnowledgePdfImport {
    const input = CapturePdfImportInputSchema.parse(raw);
    return this.write(() => {
      const record = this.record(input.requestId);
      this.fence(record, input);
      this.running(record);
      const source = this.source(record, input.index);
      const captured = {
        originalHash: input.originalHash,
        originalSize: input.originalSize,
        volume: input.volume,
        fileId: input.fileId.toLowerCase(),
      };
      if (source.captured) {
        if (!same(source.captured, captured))
          fail('PDF_IMPORT_CAPTURE_CONFLICT', 'A captured original cannot be replaced');
        return this.view(record);
      }
      if (record.state !== 'CAPTURING' || record.activeProcess)
        fail('PDF_IMPORT_CAPTURE_ORDER', 'Freeze the complete batch before parsing');
      if (
        this.artifacts.read(input.originalHash, PDF_LIMITS.originalBytes).length !==
        input.originalSize
      )
        fail('PDF_IMPORT_ORIGINAL_MISMATCH', 'Captured original size differs');
      if (
        record.sources.some(
          (item) =>
            item.captured?.volume === captured.volume && item.captured.fileId === captured.fileId,
        )
      )
        fail('PDF_IMPORT_DUPLICATE_FILE', 'Two selections identify the same native source file');
      if (
        record.sources.reduce((sum, item) => sum + (item.captured?.originalSize ?? 0), 0) +
          input.originalSize >
        PDF_LIMITS.originalTotalBytes
      )
        fail('PDF_IMPORT_BATCH_LIMIT', 'The frozen original batch exceeds 64 MiB');
      source.captured = captured;
      if (record.sources.every((item) => item.captured)) record.state = 'CAPTURED';
      return this.save(record, 'PdfImportOriginalCaptured');
    });
  }
  parserStarted(raw: unknown): KnowledgePdfImport {
    const input = StartPdfImportParserInputSchema.parse(raw);
    return this.write(() => {
      const record = this.record(input.requestId);
      this.fence(record, input);
      this.running(record);
      const source = this.source(record, input.index);
      if (
        !canStartPdfParser(record.activeProcess, input) ||
        record.sources.some((item) => !item.captured) ||
        source.parsedArtifactHash ||
        !source.captured
      )
        fail(
          'PDF_IMPORT_PARSER_ORDER',
          'Only one guarded parser may run after all originals are frozen',
        );
      if (win32.normalize(input.identity.executablePath) !== input.identity.executablePath)
        fail('PDF_IMPORT_PROCESS_IDENTITY', 'Process image path is not canonical');
      this.verifyOriginal(source);
      record.activeProcess = { index: source.index, identity: input.identity };
      record.exitUnconfirmed = true;
      record.state = 'PARSING';
      return this.save(record, 'PdfImportParserStarted');
    });
  }
  private parsedDocument(record: Record, source: Source, hash: string): ParsedPdfDocument {
    const bytes = this.artifacts.read(hash, 32 * 1024 * 1024);
    const parsed = ParsedPdfDocumentSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
    );
    if (
      !source.captured ||
      parsed.originalHash !== source.captured.originalHash ||
      parsed.originalSize !== source.captured.originalSize ||
      parsed.extractor.profileHash !== record.profileHash ||
      parsed.extractor.resourceHash !== record.resourceHash
    )
      fail(
        'PDF_IMPORT_PARSED_MISMATCH',
        'Parsed content differs from the frozen original or parser profile',
      );
    return parsed;
  }
  parsed(raw: unknown): KnowledgePdfImport {
    const input = ParsedPdfImportInputSchema.parse(raw);
    return this.write(() => {
      const record = this.record(input.requestId);
      this.fence(record, input);
      this.running(record);
      const source = this.source(record, input.index);
      if (source.parsedArtifactHash) {
        if (source.parsedArtifactHash !== input.parsedArtifactHash)
          fail('PDF_IMPORT_PARSED_CONFLICT', 'A parsed original cannot be replaced');
        return this.view(record);
      }
      if (record.state !== 'PARSING' || record.activeProcess?.index !== input.index)
        fail(
          'PDF_IMPORT_PARSER_IDENTITY',
          'No matching guarded parser was registered for this result',
        );
      this.verifyOriginal(source);
      this.parsedDocument(record, source, input.parsedArtifactHash);
      source.parsedArtifactHash = input.parsedArtifactHash;
      record.activeProcess = null;
      record.exitUnconfirmed = false;
      return this.save(record, 'PdfImportSourceParsed');
    });
  }
  private verifyOriginal(source: Source): void {
    if (
      !source.captured ||
      this.artifacts.read(source.captured.originalHash, PDF_LIMITS.originalBytes).length !==
        source.captured.originalSize
    )
      fail('PDF_IMPORT_ORIGINAL_MISMATCH', 'The frozen original is unavailable or changed');
  }
  private verifyFrozen(record: Record): void {
    for (const source of record.sources) {
      if (source.captured) this.verifyOriginal(source);
      if (source.parsedArtifactHash) this.parsedDocument(record, source, source.parsedArtifactHash);
    }
  }
  complete(raw: unknown): KnowledgePdfImport {
    const input = CompletePdfImportInputSchema.parse(raw);
    return this.write(() => {
      const record = this.record(input.requestId);
      this.fence(record, input);
      if (record.state === 'READY') {
        if (
          !same(record.collection, input.registration.summary) ||
          record.registrationHash !== sha(canonicalJson(input.registration))
        )
          fail('PDF_IMPORT_PUBLICATION_CONFLICT', 'Published generation cannot be replaced');
        return this.view(record);
      }
      this.running(record);
      if (
        record.activeProcess ||
        record.exitUnconfirmed ||
        record.sources.some(
          (source) => !source.captured || !source.parsedArtifactHash || source.failed,
        )
      )
        fail(
          'PDF_IMPORT_INCOMPLETE',
          'Every selected original must finish parsing before publication',
        );
      this.verifyFrozen(record);
      const summary = input.registration.summary;
      const generation = KnowledgeGenerationSchema.parse(
        JSON.parse(this.artifacts.read(summary.generationHash, 4 * 1024 * 1024).toString('utf8')),
      );
      if (
        generation.version !== 2 ||
        generation.collectionId !== record.collectionId ||
        summary.id !== record.collectionId ||
        generation.label !== record.label ||
        summary.label !== record.label ||
        generation.previousGenerationHash !== null ||
        generation.documents.length !== record.sources.length ||
        generation.excludedCount !== 0
      )
        fail(
          'PDF_IMPORT_GENERATION_MISMATCH',
          'The generation does not represent this entire selected batch',
        );
      const inputManifest = PdfInputManifestSchema.parse(
        JSON.parse(
          this.artifacts
            .read(generation.inputManifestHash, PDF_LIMITS.inputManifestBytes)
            .toString('utf8'),
        ),
      );
      const expectedFiles = record.sources.map((source) => ({
        path: source.documentPath,
        originalHash: source.captured!.originalHash,
        originalSize: source.captured!.originalSize,
      }));
      if (!same(inputManifest.files, expectedFiles))
        fail(
          'PDF_IMPORT_INPUT_MISMATCH',
          'The input manifest differs from the frozen selected originals',
        );
      for (const [index, source] of record.sources.entries()) {
        const document = generation.documents[index];
        if (
          !document ||
          document.mediaType !== 'application/pdf' ||
          document.path !== source.documentPath ||
          document.id !== sha(source.documentPath) ||
          document.title !== source.fileName ||
          document.origin.originalHash !== source.captured!.originalHash ||
          document.origin.originalSize !== source.captured!.originalSize
        )
          fail(
            'PDF_IMPORT_DOCUMENT_MISMATCH',
            'A generated document differs from its selected original',
          );
        const { manifest } = validatePdfKnowledgeDocument(this.artifacts.directory, document);
        const parsed = this.parsedDocument(record, source, source.parsedArtifactHash!);
        if (
          !same(manifest.extractor, parsed.extractor) ||
          manifest.pageCount !== parsed.pageCount ||
          !same(manifest.diagnostics, parsed.diagnostics)
        )
          fail(
            'PDF_IMPORT_DERIVATION_MISMATCH',
            'Published extraction differs from the completed parser result',
          );
        for (const [pageIndex, parsedPage] of parsed.pages.entries()) {
          const page = manifest.pages[pageIndex]!;
          if (!matchesParsedPdfPage(page, parsedPage))
            fail(
              'PDF_IMPORT_DERIVATION_MISMATCH',
              'Published physical page differs from the completed parser result',
            );
        }
      }
      const registered = this.options.registerKnowledge(input.registration);
      if (!same(registered, summary))
        fail(
          'PDF_IMPORT_REGISTRATION_MISMATCH',
          'Knowledge registration returned a different generation',
        );
      record.collection = registered;
      record.registrationHash = sha(canonicalJson(input.registration));
      record.state = 'READY';
      record.diagnostics = [];
      return this.save(record, 'PdfImportPublished');
    });
  }
  requestCancel(raw: unknown): KnowledgePdfImport {
    const input = ControlKnowledgePdfImportInputSchema.parse(raw);
    return this.write(() => {
      const record = this.record(input.requestId);
      this.current(record);
      this.version(record, input.expectedRevision);
      if (!this.view(record).allowedActions.cancel)
        fail('PDF_IMPORT_CANCEL_UNAVAILABLE', 'Import cannot be cancelled in its current state');
      record.cancelRequested = true;
      record.state = record.attemptId === null ? 'CANCELLED' : 'CANCELLING';
      return this.save(
        record,
        record.state === 'CANCELLED' ? 'PdfImportCancelled' : 'PdfImportCancelRequested',
      );
    });
  }
  settle(raw: unknown): KnowledgePdfImport {
    const input = SettlePdfImportInputSchema.parse(raw);
    return this.write(() => {
      const record = this.record(input.requestId);
      this.fence(record, input);
      if (['READY', 'FAILED', 'CANCELLED'].includes(record.state))
        fail('PDF_IMPORT_TERMINAL', 'A terminal import cannot be settled again');
      if (
        record.activeProcess &&
        ((input.index !== undefined && input.index !== record.activeProcess.index) ||
          (input.identity && !same(input.identity, record.activeProcess.identity)))
      )
        fail(
          'PDF_IMPORT_PROCESS_IDENTITY',
          'A late source or process observation cannot settle the current parser',
        );
      if (input.index !== undefined && this.source(record, input.index).parsedArtifactHash)
        fail(
          'PDF_IMPORT_SOURCE_SETTLED',
          'A completed source cannot later report an attempt failure',
        );
      if (
        input.exitObserved &&
        record.activeProcess &&
        (input.index !== record.activeProcess.index ||
          !input.identity ||
          !same(input.identity, record.activeProcess.identity))
      )
        fail(
          'PDF_IMPORT_PROCESS_IDENTITY',
          'Exit observation must match the exact current parser identity',
        );
      if (input.outcome === 'CANCELLED' && !record.cancelRequested)
        fail('PDF_IMPORT_CANCEL_NOT_REQUESTED', 'Cancellation requires an explicit request');
      if (input.index !== undefined) {
        const source = this.source(record, input.index);
        source.diagnostics = input.diagnostics;
        if (input.outcome === 'FAILED' && input.exitObserved && !source.parsedArtifactHash)
          source.failed = true;
      }
      record.diagnostics = input.diagnostics;
      record.exitUnconfirmed = !input.exitObserved;
      if (input.exitObserved) record.activeProcess = null;
      record.state = !input.exitObserved
        ? 'RECOVERY_REQUIRED'
        : record.cancelRequested
          ? 'CANCELLED'
          : input.outcome;
      return this.save(record, 'PdfImportAttemptSettled');
    });
  }
  recover(): KnowledgePdfImport[] {
    // Opening an ordinary workspace must not materialize an unused PDF domain.
    // Existing PDF records still pass through the owner-fenced recovery transaction.
    if (!this.store.hasRecords(PDF_IMPORT_RECORD_KIND)) return [];
    return this.write(() => {
      const changed: KnowledgePdfImport[] = [];
      for (const record of recoverableImports<Record>(
        this.store,
        PDF_IMPORT_RECORD_KIND,
        this.options.ownerEpoch,
      )) {
        record.ownerEpoch = this.options.ownerEpoch;
        record.state = 'RECOVERY_REQUIRED';
        record.exitUnconfirmed ||= record.activeProcess !== null;
        record.diagnostics = ['The previous import owner stopped. Explicit recovery is required.'];
        changed.push(this.save(record, 'PdfImportRecoveryRequired'));
      }
      return changed;
    });
  }
  resume(raw: unknown): KnowledgePdfImport {
    const input = ResumePdfImportInputSchema.parse(raw);
    return this.write(() => {
      const record = this.record(input.requestId);
      this.current(record);
      this.version(record, input.expectedRevision);
      this.profile(record, input);
      if (!this.view(record).allowedActions.resume)
        fail(
          'PDF_IMPORT_RESUME_UNAVAILABLE',
          'The import is not eligible for another explicit attempt',
        );
      if (record.activeProcess) {
        if (
          !input.observation ||
          !same(record.activeProcess.identity, input.observation.identity) ||
          !['EXITED', 'REPLACED'].includes(input.observation.state)
        )
          fail(
            'PDF_IMPORT_EXIT_UNCONFIRMED',
            'The exact previous process must be observed exited or replaced',
          );
      } else if (record.exitUnconfirmed)
        fail('PDF_IMPORT_EXIT_UNCONFIRMED', 'No exact exit observation is available');
      this.verifyFrozen(record);
      record.activeProcess = null;
      record.exitUnconfirmed = false;
      record.attemptId = null;
      record.state = record.sources.every((source) => source.captured) ? 'CAPTURED' : 'CAPTURING';
      record.diagnostics = [];
      return this.save(record, 'PdfImportResumed');
    });
  }
}
