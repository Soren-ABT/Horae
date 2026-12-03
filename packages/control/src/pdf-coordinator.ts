import { createHash, randomUUID } from 'node:crypto';
import { win32 } from 'node:path';
import { z } from 'zod';
import { canonicalJson, HoraeError, IdentifierSchema } from '../../contracts/src/index.js';
import {
  ControlKnowledgePdfImportInputSchema,
  GetKnowledgePdfImportInputSchema,
  GetKnowledgePdfPageInputSchema,
  KnowledgePdfImportSchema,
  KnowledgePdfPageSchema,
  ListKnowledgePdfImportsInputSchema,
  type KnowledgePdfImport,
  type KnowledgePdfImportsPage,
  type KnowledgePdfPage,
} from '../../contracts/src/pdf-api.js';
import type { PdfImportAttempt } from '../../contracts/src/pdf-import-internal.js';
import { ParsedPdfDocumentSchema, PDF_LIMITS } from '../../contracts/src/pdf.js';
import { capturePdfOriginal } from '../../documents/src/capture.js';
import { renderFrozenPdfPage } from '../../documents/src/broker.js';
import { extractFrozenPdfWithOcr } from '../../documents/src/scanned-pdf.js';
import { getPdfProcessProfile, PDF_PROCESS_LIMITS } from '../../documents/src/profile.js';
import { observeDocumentProcess, type DocumentProcessIdentity } from '../../host/src/index.js';
import { KernelClient } from '../../kernel/src/index.js';
import { createPdfKnowledgeGeneration, probeKnowledgeService } from '../../knowledge/src/index.js';
import { ArtifactStore } from '../../storage/src/index.js';
import { recordPdfParserStage } from './document-parser-stage.js';

export interface PdfMutationIdentity {
  id: string;
  hash: string;
}
type Receipt = { found: false } | { found: true; result: unknown };
interface Applied<T> {
  result: T;
  applied: boolean;
}
interface ImportHandle {
  requestId: string;
  controller: AbortController;
  work: Promise<void>;
  attempt: PdfImportAttempt | null;
  /** True only while a controlled helper may not yet have confirmed its exit. */
  exitUnconfirmed: boolean;
  index: number | undefined;
  claimIdentity: PdfMutationIdentity | null;
  processIdentity: DocumentProcessIdentity | null;
}
type PageDescriptor = Omit<KnowledgePdfPage, 'image' | 'renderProfileHash' | 'assurance'> & {
  originalSize: number;
};
type RenderedPage = Awaited<ReturnType<typeof renderFrozenPdfPage>>;
type CachedPage = Omit<RenderedPage, 'image'> & {
  image: Omit<RenderedPage['image'], 'dataUrl'>;
};
const BeginInput = z.strictObject({
  requestId: IdentifierSchema,
  filePaths: z.array(z.string().min(1).max(4095)).min(1).max(PDF_LIMITS.files).optional(),
  label: z.string().trim().min(1).max(256).optional(),
});
const TERMINAL = new Set(['READY', 'FAILED', 'CANCELLED']);
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
function code(error: unknown): string {
  const value =
    error && typeof error === 'object' && 'code' in error
      ? String(error.code)
      : error instanceof Error
        ? error.message
        : '';
  return /^[A-Z][A-Z0-9_]{1,95}$/.test(value) ? value : 'PDF_IMPORT_ERROR';
}
function unconfirmed(error: unknown): boolean {
  return /(?:UNCONFIRMED|CLOSE_TIMEOUT)/.test(code(error));
}
function recovery(error: unknown): boolean {
  return /(?:UNAVAILABLE|BUILD_REQUIRED|DEPENDENCIES|PROFILE|RESOURCE|ACTOR|BACKPRESSURE|OWNER|GUARD|UNCONFIRMED|CLOSE_TIMEOUT)/.test(
    code(error),
  );
}

/** Trusted host orchestration. The actor owns intent, attempts, publication and recovery authority. */
export class PdfCoordinator {
  private readonly artifacts: ArtifactStore;
  private readonly jobs = new Map<string, ImportHandle>();
  private readonly cancellation = new Map<string, Promise<void>>();
  private readonly renders = new Map<
    string,
    { controller: AbortController; work: Promise<RenderedPage> }
  >();
  private readonly cache = new Map<string, CachedPage>();
  private readonly unconfirmedRenders = new Map<string, DocumentProcessIdentity | null>();
  private readonly unconfirmedImports = new Map<string, DocumentProcessIdentity | null>();
  private tail: Promise<void> = Promise.resolve();
  private admitting = true;
  private stopWork: Promise<void> | undefined;
  private readonly detach: () => void;

  constructor(
    private readonly client: KernelClient,
    private readonly dataDir: string,
    private readonly changed: () => void,
  ) {
    this.artifacts = new ArtifactStore(dataDir);
    this.detach = client.onStopped(() => {
      void this.stop().catch(() => this.changed());
    });
  }
  private running(): void {
    if (!this.admitting) throw new HoraeError('CONTROL_STOPPING', 'PDF processing is stopping.');
  }
  private receipt(identity: PdfMutationIdentity): Promise<Receipt> {
    return this.client.request('control.receipt', identity);
  }
  private async mutate<T>(
    method: string,
    input: unknown,
    identity?: PdfMutationIdentity,
  ): Promise<T> {
    const key = identity ?? {
      id: randomUUID(),
      hash: createHash('sha256').update(canonicalJson({ method, input })).digest('hex'),
    };
    try {
      const reply = await this.client.request<Applied<T>>(method, { ...key, input });
      this.changed();
      return reply.result;
    } catch (error) {
      // A missing ACK never permits a replacement identity or a second external execution.
      const saved = await this.receipt(key).catch(() => ({ found: false as const }));
      if (!saved.found) throw error;
      this.changed();
      return saved.result as T;
    }
  }
  async get(raw: unknown): Promise<KnowledgePdfImport | null> {
    const value = await this.client.request(
      'control.pdfImportGet',
      GetKnowledgePdfImportInputSchema.parse(raw),
    );
    return value === null ? null : KnowledgePdfImportSchema.parse(value);
  }
  list(raw: unknown = {}): Promise<KnowledgePdfImportsPage> {
    return this.client.request(
      'control.pdfImportList',
      ListKnowledgePdfImportsInputSchema.parse(raw),
    );
  }
  private inspect(requestId: string): Promise<PdfImportAttempt> {
    return this.client.request('control.pdfImportInspect', { requestId });
  }
  private async required(requestId: string): Promise<KnowledgePdfImport> {
    const job = await this.get({ requestId });
    if (!job) throw new HoraeError('PDF_IMPORT_NOT_FOUND', 'The PDF import is not registered.');
    return job;
  }
  private schedule(job: KnowledgePdfImport): void {
    if (
      !this.admitting ||
      this.jobs.has(job.requestId) ||
      !['CAPTURING', 'CAPTURED'].includes(job.state)
    )
      return;
    const handle: ImportHandle = {
      requestId: job.requestId,
      controller: new AbortController(),
      work: Promise.resolve(),
      attempt: null,
      exitUnconfirmed: false,
      index: undefined,
      claimIdentity: null,
      processIdentity: null,
    };
    // Capture batches serially; parsing and page rendering also share the broker's fixed two slots.
    const work = this.tail
      .then(() => this.run(handle))
      .catch(() => {
        // Durable recovery state is settled below. Actor loss is reported through the host lifecycle.
      })
      .finally(() => {
        if (handle.exitUnconfirmed)
          this.unconfirmedImports.set(job.requestId, handle.processIdentity);
        if (this.jobs.get(job.requestId) === handle) this.jobs.delete(job.requestId);
        this.changed();
      });
    handle.work = work;
    this.jobs.set(job.requestId, handle);
    this.tail = work;
  }
  async begin(raw: unknown, identity: PdfMutationIdentity): Promise<KnowledgePdfImport> {
    const input = BeginInput.parse(raw);
    const receipt = await this.receipt(identity);
    if (receipt.found) {
      const current = await this.required(input.requestId);
      this.schedule(current);
      return current;
    }
    this.running();
    const existing = await this.get({ requestId: input.requestId });
    if (existing && !input.filePaths) {
      this.schedule(existing);
      return existing;
    }
    if (!input.filePaths)
      throw new HoraeError(
        'PDF_SELECTION_REQUIRED',
        'Choose PDF files before starting this import.',
      );
    const profile = getPdfProcessProfile();
    const result = await this.mutate<KnowledgePdfImport>(
      'control.pdfImportBegin',
      {
        requestId: input.requestId,
        filePaths: input.filePaths,
        label:
          input.label ??
          (input.filePaths.length === 1
            ? win32.basename(input.filePaths[0]!)
            : `${input.filePaths.length} PDFs`),
        profileHash: profile.profileHash,
        resourceHash: profile.resourceHash,
      },
      identity,
    );
    const current = await this.required(result.requestId);
    this.schedule(current);
    return current;
  }
  async cancel(raw: unknown, identity: PdfMutationIdentity): Promise<KnowledgePdfImport> {
    const input = ControlKnowledgePdfImportInputSchema.parse(raw);
    const saved = await this.receipt(identity);
    if (!saved.found) {
      this.running();
      await this.mutate('control.pdfImportRequestCancel', input, identity);
    }
    const current = await this.required(input.requestId);
    if (['CANCELLING', 'RECOVERY_REQUIRED'].includes(current.state)) {
      const handle = this.jobs.get(input.requestId);
      if (handle) handle.controller.abort();
      else this.cancelOrphan(input.requestId);
    }
    return current;
  }
  async resume(raw: unknown, identity: PdfMutationIdentity): Promise<KnowledgePdfImport> {
    const input = ControlKnowledgePdfImportInputSchema.parse(raw);
    const saved = await this.receipt(identity);
    if (saved.found) {
      const current = await this.required(input.requestId);
      this.schedule(current);
      return current;
    }
    this.running();
    const pendingCancel = this.cancellation.get(input.requestId);
    if (pendingCancel) await pendingCancel;
    if (this.jobs.has(input.requestId))
      throw new HoraeError(
        'PDF_IMPORT_ATTEMPT_ACTIVE',
        'Wait for the current import attempt to close.',
      );
    const attempt = await this.inspect(input.requestId);
    const profile = getPdfProcessProfile();
    const observation = attempt.activeProcess
      ? await observeDocumentProcess(attempt.activeProcess.identity)
      : undefined;
    this.running();
    await this.mutate(
      'control.pdfImportResume',
      {
        ...input,
        profileHash: profile.profileHash,
        resourceHash: profile.resourceHash,
        ...(observation ? { observation } : {}),
      },
      identity,
    );
    const current = await this.required(input.requestId);
    this.schedule(current);
    return current;
  }
  private cancelOrphan(requestId: string): void {
    if (this.cancellation.has(requestId)) return;
    const work = (async () => {
      const current = await this.required(requestId);
      if (!['CANCELLING', 'RECOVERY_REQUIRED'].includes(current.state)) return;
      const attempt = await this.inspect(requestId);
      if (!attempt.attemptId) return;
      const active = attempt.activeProcess;
      const observed = active
        ? await observeDocumentProcess(active.identity).catch(() => null)
        : null;
      await this.mutate('control.pdfImportSettle', {
        requestId,
        attemptId: attempt.attemptId,
        ownerEpoch: attempt.ownerEpoch,
        exitObserved: active
          ? observed?.state === 'EXITED' || observed?.state === 'REPLACED'
          : !attempt.exitUnconfirmed,
        outcome: 'CANCELLED',
        diagnostics: ['Cancellation requires confirmed exit of the previous import attempt.'],
        ...(active ? { index: active.index, identity: active.identity } : {}),
      });
    })()
      .catch(() => {
        // An unobservable prior process remains RECOVERY_REQUIRED, never force-killed by PID.
      })
      .finally(() => {
        this.cancellation.delete(requestId);
        this.changed();
      });
    this.cancellation.set(requestId, work);
  }
  private async run(handle: ImportHandle): Promise<void> {
    const signal = handle.controller.signal;
    try {
      signal.throwIfAborted();
      this.running();
      const job = await this.required(handle.requestId);
      if (!['CAPTURING', 'CAPTURED'].includes(job.state)) return;
      const prior = await this.inspect(handle.requestId);
      // Only an actor-issued claim releases capture/parse work; an orphan is not a resumable lease.
      if (prior.attemptId !== null) {
        // An orphan claim must be settled, never used to replay external capture.
        const observed = prior.activeProcess
          ? await observeDocumentProcess(prior.activeProcess.identity).catch(() => null)
          : null;
        await this.mutate('control.pdfImportSettle', {
          requestId: prior.requestId,
          attemptId: prior.attemptId,
          ownerEpoch: prior.ownerEpoch,
          exitObserved: prior.activeProcess
            ? observed?.state === 'EXITED' || observed?.state === 'REPLACED'
            : !prior.exitUnconfirmed,
          outcome: 'RECOVERY_REQUIRED',
          diagnostics: ['The previous attempt requires explicit recovery.'],
          ...(prior.activeProcess
            ? { index: prior.activeProcess.index, identity: prior.activeProcess.identity }
            : {}),
        });
        return;
      }
      const profile = getPdfProcessProfile();
      const claimInput = {
        requestId: handle.requestId,
        expectedRevision: job.revision,
        profileHash: profile.profileHash,
        resourceHash: profile.resourceHash,
      };
      handle.claimIdentity = {
        id: randomUUID(),
        hash: createHash('sha256')
          .update(canonicalJson({ method: 'control.pdfImportClaim', input: claimInput }))
          .digest('hex'),
      };
      handle.attempt = await this.mutate<PdfImportAttempt>(
        'control.pdfImportClaim',
        claimInput,
        handle.claimIdentity,
      );
      const attempt = handle.attempt;
      if (!attempt.attemptId) throw new Error('PDF_IMPORT_CLAIM_REQUIRED');
      const fence = {
        requestId: attempt.requestId,
        attemptId: attempt.attemptId,
        ownerEpoch: attempt.ownerEpoch,
      };
      for (const source of attempt.sources) {
        signal.throwIfAborted();
        handle.index = source.index;
        if (source.originalHash) continue;
        if (!source.sourcePath) throw new Error('PDF_IMPORT_SOURCE_REQUIRED');
        handle.exitUnconfirmed = true;
        handle.processIdentity = null;
        let captured;
        try {
          captured = await capturePdfOriginal(this.dataDir, source.sourcePath, { signal });
          handle.exitUnconfirmed = false;
        } catch (error) {
          handle.exitUnconfirmed = unconfirmed(error);
          throw error;
        }
        await this.mutate('control.pdfImportCaptured', {
          ...fence,
          index: source.index,
          originalHash: captured.originalHash,
          originalSize: captured.originalSize,
          volume: captured.volume,
          fileId: captured.fileId,
        });
        source.originalHash = captured.originalHash;
        source.originalSize = captured.originalSize;
        delete source.sourcePath;
      }
      for (const source of attempt.sources) {
        signal.throwIfAborted();
        handle.index = source.index;
        if (source.parsedArtifactHash) continue;
        const parsed = await this.parseCapturedPdf(handle, fence, source);
        const artifact = this.artifacts.put(canonicalJson(parsed));
        await this.mutate('control.pdfImportParsed', {
          ...fence,
          index: source.index,
          parsedArtifactHash: artifact.hash,
          exitObserved: true,
        });
        source.parsedArtifactHash = artifact.hash;
      }
      handle.index = undefined;
      signal.throwIfAborted();
      const generated = createPdfKnowledgeGeneration(
        this.dataDir,
        attempt.sources.map((source) => ({
          originalHash: source.originalHash!,
          originalSize: source.originalSize!,
          documentPath: source.documentPath,
          title: source.fileName,
          parsed: ParsedPdfDocumentSchema.parse(
            JSON.parse(
              this.artifacts
                .read(source.parsedArtifactHash!, PDF_PROCESS_LIMITS.outputBytes)
                .toString('utf8'),
            ),
          ),
        })),
        attempt.collection,
      );
      handle.exitUnconfirmed = true;
      handle.processIdentity = null;
      let catalog;
      try {
        catalog = await probeKnowledgeService(this.dataDir, generated.summary.generationHash, {
          signal,
        });
        handle.exitUnconfirmed = false;
      } catch (error) {
        handle.exitUnconfirmed = unconfirmed(error);
        throw error;
      }
      signal.throwIfAborted();
      this.running();
      await this.mutate('control.pdfImportComplete', {
        ...fence,
        registration: { summary: generated.summary, catalog },
      });
    } catch (error) {
      await this.settle(handle, error);
    }
  }
  private async parseCapturedPdf(
    handle: ImportHandle,
    fence: { requestId: string; attemptId: string; ownerEpoch: number },
    source: PdfImportAttempt['sources'][number],
  ) {
    if (!source.originalHash || source.originalSize === undefined)
      throw new Error('PDF_IMPORT_CAPTURE_REQUIRED');
    handle.exitUnconfirmed = true;
    handle.processIdentity = null;
    try {
      const parsed = await extractFrozenPdfWithOcr(
        this.dataDir,
        source.originalHash,
        source.originalSize,
        {
          signal: handle.controller.signal,
          onGuarded: recordPdfParserStage(
            handle,
            this.mutate.bind(this),
            'control.pdfImportParserStarted',
            fence,
            source.index,
          ),
        },
      );
      handle.exitUnconfirmed = false;
      return parsed;
    } catch (error) {
      handle.exitUnconfirmed = unconfirmed(error);
      throw error;
    }
  }

  private async settle(handle: ImportHandle, error: unknown): Promise<void> {
    let recoveredClaim = false;
    if (!handle.attempt && handle.claimIdentity) {
      const saved = await this.receipt(handle.claimIdentity);
      if (saved.found) {
        const claimed = saved.result as PdfImportAttempt;
        const current = await this.inspect(handle.requestId);
        if (
          claimed.requestId === handle.requestId &&
          claimed.attemptId === current.attemptId &&
          claimed.ownerEpoch === current.ownerEpoch
        ) {
          handle.attempt = current;
          recoveredClaim = true;
        }
      }
    }
    if (!handle.attempt?.attemptId) return;
    const job = await this.required(handle.requestId);
    if (TERMINAL.has(job.state)) return;
    const current = await this.inspect(handle.requestId);
    if (
      current.attemptId !== handle.attempt.attemptId ||
      current.ownerEpoch !== handle.attempt.ownerEpoch
    )
      return;
    let exitObserved = !handle.exitUnconfirmed;
    if (current.activeProcess && !exitObserved) {
      const observed = await observeDocumentProcess(current.activeProcess.identity).catch(
        () => null,
      );
      exitObserved = observed?.state === 'EXITED' || observed?.state === 'REPLACED';
    }
    if (exitObserved) handle.exitUnconfirmed = false;
    const active = current.activeProcess;
    const sourceIndex = active?.index ?? handle.index;
    const source = sourceIndex === undefined ? undefined : current.sources[sourceIndex];
    await this.mutate('control.pdfImportSettle', {
      requestId: current.requestId,
      attemptId: current.attemptId,
      ownerEpoch: current.ownerEpoch,
      exitObserved,
      outcome:
        job.state === 'CANCELLING'
          ? 'CANCELLED'
          : recoveredClaim || !this.admitting || handle.controller.signal.aborted || recovery(error)
            ? 'RECOVERY_REQUIRED'
            : 'FAILED',
      diagnostics: [code(error)],
      ...(active
        ? { index: active.index, identity: active.identity }
        : source && !source.parsedArtifactHash
          ? { index: source.index }
          : {}),
    });
  }
  async pdfPage(raw: unknown): Promise<KnowledgePdfPage> {
    const input = GetKnowledgePdfPageInputSchema.parse(raw);
    this.running();
    const before = await this.client.request<PageDescriptor>(
      'control.knowledgePdfPageDescriptor',
      input,
    );
    const profile = getPdfProcessProfile();
    const key = canonicalJson({
      originalHash: before.originalHash,
      pageIndex: before.pageIndex,
      profileHash: profile.renderProfileHash,
    });
    let rendered: RenderedPage;
    const cached = this.cache.get(key);
    if (cached) {
      this.artifacts.read(before.originalHash, before.originalSize);
      const bytes = this.artifacts.read(cached.image.artifactHash, PDF_PROCESS_LIMITS.jpegBytes);
      rendered = {
        ...cached,
        image: { ...cached.image, dataUrl: 'data:image/jpeg;base64,' + bytes.toString('base64') },
      };
      this.cache.delete(key);
      this.cache.set(key, cached);
    } else {
      this.running();
      let pending = this.renders.get(key);
      if (!pending) {
        if (this.unconfirmedRenders.has(key)) {
          const identity = this.unconfirmedRenders.get(key);
          const observed = identity
            ? await observeDocumentProcess(identity).catch(() => null)
            : null;
          if (observed?.state !== 'EXITED' && observed?.state !== 'REPLACED')
            throw new HoraeError(
              'PDF_RENDER_EXIT_UNCONFIRMED',
              'The previous page renderer has not confirmed exit.',
            );
          this.unconfirmedRenders.delete(key);
        }
        this.running();
        pending = this.renders.get(key);
        if (!pending) {
          if (this.renders.size >= 16)
            throw new HoraeError('PDF_RENDER_BUSY', 'The bounded page-render queue is full.');
          const controller = new AbortController();
          let processIdentity: DocumentProcessIdentity | null = null;
          const work = renderFrozenPdfPage(
            this.dataDir,
            before.originalHash,
            before.originalSize,
            before.pageIndex,
            {
              signal: controller.signal,
              onGuarded: async (identity) => {
                processIdentity = identity;
              },
            },
          )
            .then((value) => {
              if (
                value.originalHash !== before.originalHash ||
                value.pageIndex !== before.pageIndex ||
                value.pageCount !== before.pageCount ||
                value.renderProfileHash !== profile.renderProfileHash
              )
                throw new Error('PDF_RENDER_IDENTITY_MISMATCH');
              const { dataUrl: _dataUrl, ...image } = value.image;
              this.cache.set(key, { ...value, image });
              while (this.cache.size > 8) this.cache.delete(this.cache.keys().next().value!);
              return value;
            })
            .catch((error) => {
              if (unconfirmed(error)) this.unconfirmedRenders.set(key, processIdentity);
              throw error;
            })
            .finally(() => this.renders.delete(key));
          pending = { controller, work };
          this.renders.set(key, pending);
        }
      }
      rendered = await pending.work;
    }
    // Even a cache hit or shared in-flight render must pass this caller's current authorization.
    const after = await this.client.request<PageDescriptor>(
      'control.knowledgePdfPageDescriptor',
      input,
    );
    this.running();
    if (!same(before, after))
      throw new HoraeError(
        'KNOWLEDGE_PDF_SOURCE_CHANGED',
        'The registered PDF page changed while rendering.',
      );
    const { originalSize: _originalSize, ...descriptor } = after;
    return KnowledgePdfPageSchema.parse({
      ...descriptor,
      renderProfileHash: rendered.renderProfileHash,
      image: rendered.image,
      assurance: 'frozen-pdf-page-render-not-semantic-verification',
    });
  }
  stop(): Promise<void> {
    this.admitting = false;
    this.detach();
    for (const job of this.jobs.values()) job.controller.abort();
    for (const render of this.renders.values()) render.controller.abort();
    this.stopWork ??= this.confirmStop().finally(() => {
      this.stopWork = undefined;
    });
    return this.stopWork;
  }
  private async confirmStop(): Promise<void> {
    await this.drain();
    const unresolved: string[] = [];
    for (const [requestId, identity] of this.unconfirmedImports) {
      const observed = identity ? await observeDocumentProcess(identity).catch(() => null) : null;
      if (observed?.state === 'EXITED' || observed?.state === 'REPLACED')
        this.unconfirmedImports.delete(requestId);
      else unresolved.push(requestId);
    }
    for (const [key, identity] of this.unconfirmedRenders) {
      const observed = identity ? await observeDocumentProcess(identity).catch(() => null) : null;
      if (observed?.state === 'EXITED' || observed?.state === 'REPLACED')
        this.unconfirmedRenders.delete(key);
      else unresolved.push('page-render');
    }
    let offset = 0;
    try {
      for (;;) {
        const page = await this.list({ offset, limit: 20 });
        for (const job of page.items) {
          if (TERMINAL.has(job.state)) continue;
          const attempt = await this.inspect(job.requestId);
          if (!attempt.activeProcess && !attempt.exitUnconfirmed) continue;
          const observed = attempt.activeProcess
            ? await observeDocumentProcess(attempt.activeProcess.identity).catch(() => null)
            : null;
          if (
            !attempt.attemptId ||
            (observed?.state !== 'EXITED' && observed?.state !== 'REPLACED')
          ) {
            unresolved.push(job.requestId);
            continue;
          }
          await this.mutate('control.pdfImportSettle', {
            requestId: attempt.requestId,
            attemptId: attempt.attemptId,
            ownerEpoch: attempt.ownerEpoch,
            exitObserved: true,
            outcome: job.state === 'CANCELLING' ? 'CANCELLED' : 'RECOVERY_REQUIRED',
            index: attempt.activeProcess!.index,
            identity: attempt.activeProcess!.identity,
            diagnostics: ['The previous parser has exited; explicit recovery is required.'],
          });
        }
        if (page.nextOffset === null) break;
        offset = page.nextOffset;
      }
    } catch {
      unresolved.push('import-authority-unavailable');
    }
    if (unresolved.length)
      throw new HoraeError(
        'STOP_UNCONFIRMED',
        `PDF process exit is unconfirmed: ${unresolved.join(', ')}`,
      );
    this.artifacts.close();
  }
  async drain(): Promise<void> {
    while (this.jobs.size || this.cancellation.size || this.renders.size)
      await Promise.allSettled([
        ...[...this.jobs.values()].map((job) => job.work),
        ...this.cancellation.values(),
        ...[...this.renders.values()].map((render) => render.work),
      ]);
  }
}
