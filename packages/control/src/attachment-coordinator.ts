import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, HoraeError, IdentifierSchema } from '../../contracts/src/index.js';
import {
  ATTACHMENT_LIMITS,
  AttachmentPreparationSchema,
  GetAttachmentPreparationInputSchema,
  ControlAttachmentPreparationInputSchema,
  PrepareRegisteredAttachmentsInputSchema,
  type AttachmentPreparation,
} from '../../contracts/src/attachments.js';
import type { AttachmentIntakeAttempt } from '../../contracts/src/attachment-intake-internal.js';
import { captureDocumentOriginal } from '../../documents/src/capture.js';
import { extractFrozenPdfWithOcr } from '../../documents/src/scanned-pdf.js';
import { getPdfProcessProfile } from '../../documents/src/profile.js';
import { observeDocumentProcess, type DocumentProcessIdentity } from '../../host/src/index.js';
import { KernelClient } from '../../kernel/src/index.js';
import { createAttachmentGenerations } from '../../knowledge/src/attachment-generation.js';
import { probeKnowledgeService } from '../../knowledge/src/broker.js';
import { ArtifactStore } from '../../storage/src/index.js';
import { recordPdfParserStage } from './document-parser-stage.js';

export interface AttachmentMutationIdentity {
  id: string;
  hash: string;
}
type Receipt = { found: false } | { found: true; result: unknown };
interface Handle {
  requestId: string;
  controller: AbortController;
  work: Promise<void>;
  attempt: AttachmentIntakeAttempt | null;
  claimIdentity: AttachmentMutationIdentity | null;
  index: number | undefined;
  processIdentity: DocumentProcessIdentity | null;
  exitUnconfirmed: boolean;
}
const Begin = z.strictObject({
  requestId: IdentifierSchema,
  filePaths: z
    .array(z.string().min(1).max(4095))
    .min(1)
    .max(ATTACHMENT_LIMITS.filesPerSelection)
    .optional(),
});
const TERMINAL = new Set(['READY', 'PARTIAL', 'FAILED', 'CANCELLED']);
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const textProfile = {
  profileHash: sha('message-attachment-utf8-identity-v1'),
  resourceHash: sha('message-attachment-no-parser-resources-v1'),
};
function errorCode(error: unknown): string {
  const value =
    error && typeof error === 'object' && 'code' in error
      ? String(error.code)
      : error instanceof Error
        ? error.message
        : '';
  return /^[A-Z][A-Z0-9_]{1,95}$/.test(value) ? value : 'ATTACHMENT_PREPARATION_ERROR';
}
const unconfirmed = (e: unknown) => /(?:UNCONFIRMED|CLOSE_TIMEOUT)/.test(errorCode(e));
const recoverable = (e: unknown) =>
  /(?:UNAVAILABLE|BUILD_REQUIRED|DEPENDENCIES|PROFILE|RESOURCE|ACTOR|BACKPRESSURE|OWNER|GUARD|UNCONFIRMED|CLOSE_TIMEOUT)/.test(
    errorCode(e),
  );
const profileFor = (hasPdf: boolean) => (hasPdf ? getPdfProcessProfile() : textProfile);

/** Native-only preparation. No model scheduling or global library registration occurs here. */
export class AttachmentCoordinator {
  private artifacts: ArtifactStore;
  private jobs = new Map<string, Handle>();
  private cancellations = new Map<string, Promise<void>>();
  private unknown = new Map<string, DocumentProcessIdentity | null>();
  private tail: Promise<void> = Promise.resolve();
  private admitting = true;
  private stopWork: Promise<void> | undefined;
  private detach: () => void;
  constructor(
    private client: KernelClient,
    private dataDir: string,
    private changed: () => void,
  ) {
    this.artifacts = new ArtifactStore(dataDir);
    this.detach = client.onStopped(() => {
      void this.stop().catch(() => this.changed());
    });
  }
  private running(): void {
    if (!this.admitting)
      throw new HoraeError('CONTROL_STOPPING', 'Attachment preparation is stopping');
  }
  private receipt(identity: AttachmentMutationIdentity): Promise<Receipt> {
    return this.client.request('control.receipt', identity);
  }
  private async mutate<T>(
    method: string,
    input: unknown,
    identity?: AttachmentMutationIdentity,
  ): Promise<T> {
    const key = identity ?? { id: randomUUID(), hash: sha(canonicalJson({ method, input })) };
    try {
      const response = await this.client.request<{ result: T; applied: boolean }>(method, {
        ...key,
        input,
      });
      this.changed();
      return response.result;
    } catch (error) {
      const receipt = await this.receipt(key).catch(() => ({ found: false as const }));
      if (!receipt.found) throw error;
      this.changed();
      return receipt.result as T;
    }
  }
  async get(raw: unknown): Promise<AttachmentPreparation | null> {
    const result = await this.client.request(
      'control.attachmentIntakeGet',
      GetAttachmentPreparationInputSchema.parse(raw),
    );
    return result === null ? null : AttachmentPreparationSchema.parse(result);
  }
  private inspect(requestId: string): Promise<AttachmentIntakeAttempt> {
    return this.client.request('control.attachmentIntakeInspect', { requestId });
  }
  private async required(requestId: string): Promise<AttachmentPreparation> {
    const result = await this.get({ requestId });
    if (!result)
      throw new HoraeError('ATTACHMENT_NOT_FOUND', 'Attachment preparation is not registered');
    return result;
  }
  private schedule(job: AttachmentPreparation): void {
    if (
      !this.admitting ||
      this.jobs.has(job.requestId) ||
      !['CAPTURING', 'PREPARING'].includes(job.state)
    )
      return;
    const handle: Handle = {
      requestId: job.requestId,
      controller: new AbortController(),
      work: Promise.resolve(),
      attempt: null,
      claimIdentity: null,
      index: undefined,
      processIdentity: null,
      exitUnconfirmed: false,
    };
    handle.work = this.tail
      .then(() => this.run(handle))
      .catch(() => {})
      .finally(() => {
        if (handle.exitUnconfirmed) this.unknown.set(handle.requestId, handle.processIdentity);
        if (this.jobs.get(handle.requestId) === handle) this.jobs.delete(handle.requestId);
        this.changed();
      });
    this.jobs.set(handle.requestId, handle);
    this.tail = handle.work;
  }
  async begin(raw: unknown, identity: AttachmentMutationIdentity): Promise<AttachmentPreparation> {
    const input = Begin.parse(raw),
      saved = await this.receipt(identity);
    if (saved.found) {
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
        'ATTACHMENT_SELECTION_REQUIRED',
        'Choose files before starting preparation',
      );
    const profile = profileFor(input.filePaths.some((path) => /\.pdf$/i.test(path)));
    const result = await this.mutate<AttachmentPreparation>(
      'control.attachmentIntakeBegin',
      {
        ...input,
        filePaths: input.filePaths,
        profileHash: profile.profileHash,
        resourceHash: profile.resourceHash,
      },
      identity,
    );
    const current = await this.required(result.requestId);
    this.schedule(current);
    return current;
  }
  async fromRegistered(
    raw: unknown,
    identity: AttachmentMutationIdentity,
  ): Promise<AttachmentPreparation> {
    const input = PrepareRegisteredAttachmentsInputSchema.parse(raw),
      receipt = await this.receipt(identity);
    if (receipt.found) return this.required(input.requestId);
    this.running();
    await this.mutate('control.attachmentIntakeFromRegistered', input, identity);
    return this.required(input.requestId);
  }
  async cancel(raw: unknown, identity: AttachmentMutationIdentity): Promise<AttachmentPreparation> {
    const input = ControlAttachmentPreparationInputSchema.parse(raw),
      receipt = await this.receipt(identity);
    if (!receipt.found) {
      this.running();
      await this.mutate('control.attachmentIntakeRequestCancel', input, identity);
    }
    const current = await this.required(input.requestId);
    if (['CANCELLING', 'RECOVERY_REQUIRED'].includes(current.state)) {
      const handle = this.jobs.get(input.requestId);
      if (handle) handle.controller.abort();
      else this.cancelOrphan(input.requestId);
    }
    return current;
  }
  async resume(raw: unknown, identity: AttachmentMutationIdentity): Promise<AttachmentPreparation> {
    const input = ControlAttachmentPreparationInputSchema.parse(raw),
      saved = await this.receipt(identity);
    if (saved.found) {
      const current = await this.required(input.requestId);
      this.schedule(current);
      return current;
    }
    this.running();
    if (this.cancellations.has(input.requestId)) await this.cancellations.get(input.requestId);
    if (this.jobs.has(input.requestId))
      throw new HoraeError(
        'ATTACHMENT_ATTEMPT_ACTIVE',
        'Wait for the current preparation attempt to close',
      );
    const attempt = await this.inspect(input.requestId),
      profile = profileFor(attempt.sources.some((s) => s.kind === 'PDF'));
    const observation = attempt.activeProcess
      ? await observeDocumentProcess(attempt.activeProcess.identity)
      : undefined;
    this.running();
    await this.mutate(
      'control.attachmentIntakeResume',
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
    if (this.cancellations.has(requestId)) return;
    const work = (async () => {
      const attempt = await this.inspect(requestId);
      if (!attempt.attemptId) return;
      const active = attempt.activeProcess,
        observed = active ? await observeDocumentProcess(active.identity).catch(() => null) : null;
      await this.mutate('control.attachmentIntakeSettle', {
        requestId,
        attemptId: attempt.attemptId,
        ownerEpoch: attempt.ownerEpoch,
        outcome: 'CANCELLED',
        exitObserved: active
          ? observed?.state === 'EXITED' || observed?.state === 'REPLACED'
          : !attempt.exitUnconfirmed,
        diagnostics: ['Cancellation requires confirmed exit of the previous preparation attempt.'],
        ...(active ? { index: active.index, identity: active.identity } : {}),
      });
    })()
      .catch(() => {})
      .finally(() => {
        this.cancellations.delete(requestId);
        this.changed();
      });
    this.cancellations.set(requestId, work);
  }
  private async sourceFailed(handle: Handle, index: number, error: unknown): Promise<void> {
    const current = await this.inspect(handle.requestId);
    await this.mutate('control.attachmentIntakeSourceFailed', {
      requestId: handle.requestId,
      attemptId: handle.attempt!.attemptId,
      ownerEpoch: handle.attempt!.ownerEpoch,
      index,
      exitObserved: true,
      diagnostics: [errorCode(error)],
      ...(current.activeProcess ? { identity: current.activeProcess.identity } : {}),
    });
    handle.attempt!.sources[index]!.failed = true;
    handle.processIdentity = null;
  }
  private async run(handle: Handle): Promise<void> {
    const signal = handle.controller.signal;
    try {
      signal.throwIfAborted();
      this.running();
      const job = await this.required(handle.requestId);
      if (!['CAPTURING', 'PREPARING'].includes(job.state)) return;
      const prior = await this.inspect(handle.requestId);
      if (prior.attemptId) {
        const observed = prior.activeProcess
          ? await observeDocumentProcess(prior.activeProcess.identity).catch(() => null)
          : null;
        await this.mutate('control.attachmentIntakeSettle', {
          requestId: prior.requestId,
          attemptId: prior.attemptId,
          ownerEpoch: prior.ownerEpoch,
          outcome: 'RECOVERY_REQUIRED',
          exitObserved: prior.activeProcess
            ? observed?.state === 'EXITED' || observed?.state === 'REPLACED'
            : !prior.exitUnconfirmed,
          diagnostics: ['The previous attempt requires explicit recovery.'],
          ...(prior.activeProcess
            ? { index: prior.activeProcess.index, identity: prior.activeProcess.identity }
            : {}),
        });
        return;
      }
      const profile = profileFor(prior.sources.some((s) => s.kind === 'PDF'));
      const claim = {
        requestId: prior.requestId,
        expectedRevision: job.revision,
        profileHash: profile.profileHash,
        resourceHash: profile.resourceHash,
      };
      handle.claimIdentity = {
        id: randomUUID(),
        hash: sha(canonicalJson({ method: 'control.attachmentIntakeClaim', input: claim })),
      };
      handle.attempt = await this.mutate<AttachmentIntakeAttempt>(
        'control.attachmentIntakeClaim',
        claim,
        handle.claimIdentity,
      );
      const attempt = handle.attempt;
      if (!attempt.attemptId) throw new Error('ATTACHMENT_CLAIM_REQUIRED');
      const fence = {
        requestId: attempt.requestId,
        attemptId: attempt.attemptId,
        ownerEpoch: attempt.ownerEpoch,
      };
      for (const source of attempt.sources) {
        signal.throwIfAborted();
        handle.index = source.index;
        if (source.failed || source.originalHash) continue;
        if (!source.sourcePath) throw new Error('ATTACHMENT_SOURCE_REQUIRED');
        handle.exitUnconfirmed = true;
        handle.processIdentity = null;
        try {
          const captured = await captureDocumentOriginal(this.dataDir, source.sourcePath, {
            signal,
            maxBytes:
              source.kind === 'TEXT'
                ? ATTACHMENT_LIMITS.textFileBytes
                : ATTACHMENT_LIMITS.originalFileBytes,
          });
          handle.exitUnconfirmed = false;
          await this.mutate('control.attachmentIntakeCaptured', {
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
        } catch (error) {
          handle.exitUnconfirmed = unconfirmed(error);
          signal.throwIfAborted();
          if (recoverable(error)) throw error;
          await this.sourceFailed(handle, source.index, error);
        }
      }
      for (const source of attempt.sources) {
        signal.throwIfAborted();
        handle.index = source.index;
        if (source.failed || source.kind !== 'PDF' || source.parsedArtifactHash) continue;
        if (!source.originalHash || source.originalSize === undefined)
          throw new Error('ATTACHMENT_CAPTURE_REQUIRED');
        handle.exitUnconfirmed = true;
        handle.processIdentity = null;
        try {
          const parsed = await extractFrozenPdfWithOcr(
            this.dataDir,
            source.originalHash,
            source.originalSize,
            {
              signal,
              onGuarded: recordPdfParserStage(
                handle,
                this.mutate.bind(this),
                'control.attachmentIntakeParserStarted',
                fence,
                source.index,
              ),
            },
          );
          handle.exitUnconfirmed = false;
          const artifact = this.artifacts.put(canonicalJson(parsed));
          await this.mutate('control.attachmentIntakeParsed', {
            ...fence,
            index: source.index,
            parsedArtifactHash: artifact.hash,
            exitObserved: true,
          });
          source.parsedArtifactHash = artifact.hash;
        } catch (error) {
          handle.exitUnconfirmed = unconfirmed(error);
          signal.throwIfAborted();
          if (recoverable(error)) throw error;
          await this.sourceFailed(handle, source.index, error);
        }
      }
      handle.index = undefined;
      signal.throwIfAborted();
      const summaries = createAttachmentGenerations(
          this.dataDir,
          attempt.requestId,
          attempt.sources,
        ),
        registrations = [];
      for (const summary of summaries) {
        handle.exitUnconfirmed = true;
        handle.processIdentity = null;
        try {
          const catalog = await probeKnowledgeService(this.dataDir, summary.generationHash, {
            signal,
          });
          handle.exitUnconfirmed = false;
          registrations.push({ summary, catalog });
        } catch (error) {
          handle.exitUnconfirmed = unconfirmed(error);
          throw error;
        }
      }
      signal.throwIfAborted();
      this.running();
      await this.mutate('control.attachmentIntakeComplete', { ...fence, registrations });
    } catch (error) {
      await this.settle(handle, error);
    }
  }
  private async settle(handle: Handle, error: unknown): Promise<void> {
    let recoveredClaim = false;
    if (!handle.attempt && handle.claimIdentity) {
      const saved = await this.receipt(handle.claimIdentity);
      if (saved.found) {
        const claimed = saved.result as AttachmentIntakeAttempt,
          current = await this.inspect(handle.requestId);
        if (
          claimed.requestId === current.requestId &&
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
    await this.mutate('control.attachmentIntakeSettle', {
      requestId: current.requestId,
      attemptId: current.attemptId,
      ownerEpoch: current.ownerEpoch,
      exitObserved,
      outcome:
        job.state === 'CANCELLING'
          ? 'CANCELLED'
          : recoveredClaim ||
              !this.admitting ||
              handle.controller.signal.aborted ||
              recoverable(error)
            ? 'RECOVERY_REQUIRED'
            : 'FAILED',
      diagnostics: [errorCode(error)],
      ...(current.activeProcess
        ? { index: current.activeProcess.index, identity: current.activeProcess.identity }
        : {}),
    });
  }
  stop(): Promise<void> {
    this.admitting = false;
    this.detach();
    for (const job of this.jobs.values()) job.controller.abort();
    this.stopWork ??= this.confirmStop().finally(() => {
      this.stopWork = undefined;
    });
    return this.stopWork;
  }
  private async confirmStop(): Promise<void> {
    await this.drain();
    const unresolved: string[] = [];
    for (const [requestId, identity] of this.unknown) {
      const observed = identity ? await observeDocumentProcess(identity).catch(() => null) : null;
      if (observed?.state === 'EXITED' || observed?.state === 'REPLACED')
        this.unknown.delete(requestId);
      else unresolved.push(requestId);
    }
    try {
      for (let offset = 0; ;) {
        const page = await this.client.request<{
          items: AttachmentPreparation[];
          total: number;
          nextOffset: number | null;
        }>('control.attachmentIntakeList', { offset, limit: 20 });
        for (const job of page.items) {
          if (TERMINAL.has(job.state)) continue;
          const attempt = await this.inspect(job.requestId);
          if (!attempt.activeProcess && !attempt.exitUnconfirmed) continue;
          const active = attempt.activeProcess,
            observed = active
              ? await observeDocumentProcess(active.identity).catch(() => null)
              : null;
          if (
            !active ||
            !attempt.attemptId ||
            (observed?.state !== 'EXITED' && observed?.state !== 'REPLACED')
          ) {
            unresolved.push(job.requestId);
            continue;
          }
          await this.mutate('control.attachmentIntakeSettle', {
            requestId: attempt.requestId,
            attemptId: attempt.attemptId,
            ownerEpoch: attempt.ownerEpoch,
            exitObserved: true,
            outcome: job.state === 'CANCELLING' ? 'CANCELLED' : 'RECOVERY_REQUIRED',
            index: active.index,
            identity: active.identity,
            diagnostics: ['The previous parser exited; explicit recovery is required.'],
          });
        }
        if (page.nextOffset === null) break;
        offset = page.nextOffset;
      }
    } catch {
      unresolved.push('attachment-authority-unavailable');
    }
    if (unresolved.length)
      throw new HoraeError(
        'STOP_UNCONFIRMED',
        `Attachment process exit is unconfirmed: ${unresolved.join(', ')}`,
      );
    this.artifacts.close();
  }
  async drain(): Promise<void> {
    while (this.jobs.size || this.cancellations.size)
      await Promise.all(
        [...this.jobs.values()].map((v) => v.work).concat([...this.cancellations.values()]),
      );
  }
}
