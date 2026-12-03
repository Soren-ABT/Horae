import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  guardDocumentProcess,
  type NativeDocumentGuard,
  type HostOptions,
  type DocumentProcessIdentity,
} from '../../host/src/index.js';
import { ArtifactStore } from '../../storage/src/index.js';
import { PDF_LIMITS, type ParsedPdfDocument } from '../../contracts/src/pdf.js';
import { getPdfProcessProfile, PDF_PROCESS_LIMITS as Limits, sha } from './profile.js';
import {
  PdfProcessResponseSchema,
  type PdfProcessRequest,
  type PdfProcessResponse,
} from './protocol.js';
import { pdfProcessPool } from './process-pool.js';

export interface PdfBrokerOptions extends HostOptions {
  signal?: AbortSignal;
  /** Trusted actor callback: persist the exact guarded identity before any PDF byte is sent. */
  onGuarded?: (identity: DocumentProcessIdentity) => Promise<void>;
  /** Trusted tests only; never accepted by a renderer, model, import record or environment. */
  childEntry?: string;
}
export class PdfProcessError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
async function processOriginal(
  dataDir: string,
  originalHash: string,
  originalSize: number,
  mode: 'extract' | 'render',
  pageIndex: number | undefined,
  options: PdfBrokerOptions,
): Promise<PdfProcessResponse> {
  let permit;
  try {
    permit = await pdfProcessPool.acquire(options.signal);
  } catch {
    throw new PdfProcessError(
      'PDF_PROCESS_ABORTED',
      'PDF processing was interrupted while waiting for a fixed process slot.',
    );
  }
  let confirmed = true;
  try {
    return await executeOriginal(
      dataDir,
      originalHash,
      originalSize,
      mode,
      pageIndex,
      options,
      () => {
        confirmed = false;
      },
    );
  } finally {
    if (confirmed) permit.release();
  }
}
function frozenPdfBytes(dataDir: string, originalHash: string, originalSize: number): Buffer {
  const bytes = new ArtifactStore(dataDir, { readOnly: true }).read(
    originalHash,
    PDF_LIMITS.originalBytes,
  );
  if (bytes.length !== originalSize || originalSize < 1)
    throw new PdfProcessError('PDF_ORIGINAL_CHANGED', 'Frozen PDF size or identity differs.');
  return bytes;
}
async function executeOriginal(
  dataDir: string,
  originalHash: string,
  originalSize: number,
  mode: 'extract' | 'render',
  pageIndex: number | undefined,
  options: PdfBrokerOptions,
  unconfirmed: () => void,
): Promise<PdfProcessResponse> {
  options.signal?.throwIfAborted();
  const profile = getPdfProcessProfile();
  const entry = options.childEntry ? resolve(options.childEntry) : profile.entryPath;
  if (!existsSync(entry))
    throw new PdfProcessError(
      'PDF_BUILD_REQUIRED',
      'Build the fixed PDF processor before importing documents.',
    );
  if (!options.childEntry && sha(readFileSync(entry)) !== profile.entryHash)
    throw new PdfProcessError(
      'PDF_PROCESS_PROFILE_CHANGED',
      'The fixed PDF entry changed after its profile was registered.',
    );
  const bytes = frozenPdfBytes(dataDir, originalHash, originalSize);
  const allowedReads = [...new Set([...profile.readPaths, dirname(entry)])];
  const env: Record<string, string> = { DISABLE_SYSTEM_FONTS_LOAD: '1' };
  for (const key of ['SYSTEMROOT', 'WINDIR']) if (process.env[key]) env[key] = process.env[key]!;
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  const child = spawn(
    process.execPath,
    [
      '--permission',
      ...allowedReads.map((path) => `--allow-fs-read=${path}`),
      '--allow-addons',
      '--disallow-code-generation-from-strings',
      `--max-old-space-size=${Limits.heapMiB}`,
      entry,
    ],
    { cwd: dirname(entry), env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let guard: NativeDocumentGuard | undefined,
    fatal: Error | undefined,
    readyDone = false,
    stderrBytes = 0,
    requestSent = false;
  let readyBuffer = Buffer.alloc(0),
    responseBytes = 0;
  const chunks: Buffer[] = [];
  let readyResolve: (() => void) | undefined, readyReject: ((error: Error) => void) | undefined;
  const ready = new Promise<void>((yes, no) => {
    readyResolve = yes;
    readyReject = no;
  });
  const stop = (error: Error) => {
    fatal ??= error;
    readyReject?.(error);
    if (guard)
      void guard.close().catch(() => {
        fatal = new PdfProcessError(
          'PDF_TERMINATION_UNCONFIRMED',
          'The parser guard did not confirm termination.',
        );
      });
    else if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    child.once('close', (code, signal) => {
      if (!readyDone)
        readyReject?.(
          fatal ??
            new PdfProcessError(
              'PDF_PROCESS_START_FAILED',
              'The fixed PDF processor did not become ready.',
            ),
        );
      done({ code, signal });
    });
  });
  child.once('error', (error) => stop(error));
  child.stdin.on('error', (error) => stop(error));
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    // Drain messages; raw PDF strings or user paths are never published as diagnostics.
    if (stderrBytes > Limits.stderrBytes)
      stop(new PdfProcessError('PDF_STDERR_LIMIT', 'PDF diagnostics exceeded their fixed bound.'));
  });
  child.stdout.on('data', (chunk: Buffer) => {
    if (!readyDone) {
      readyBuffer = Buffer.concat([readyBuffer, chunk]);
      const end = readyBuffer.indexOf(10);
      if (end < 0) {
        if (readyBuffer.length > 64)
          stop(new PdfProcessError('PDF_PROCESS_PROTOCOL', 'PDF startup protocol differs.'));
        return;
      }
      if (readyBuffer.subarray(0, end + 1).toString('ascii') !== 'HORAE_PDF_READY_V1\n') {
        stop(new PdfProcessError('PDF_PROCESS_PROTOCOL', 'PDF startup protocol differs.'));
        return;
      }
      readyDone = true;
      readyResolve?.();
      chunk = readyBuffer.subarray(end + 1);
      readyBuffer = Buffer.alloc(0);
    }
    responseBytes += chunk.length;
    if (chunk.length && !requestSent) {
      stop(
        new PdfProcessError(
          'PDF_PROCESS_PROTOCOL',
          'The processor produced a result before receiving its guarded request.',
        ),
      );
      return;
    }
    if (responseBytes > Limits.outputBytes) {
      stop(new PdfProcessError('PDF_OUTPUT_LIMIT', 'PDF output exceeded its fixed bound.'));
      return;
    }
    if (chunk.length) chunks.push(Buffer.from(chunk));
  });
  const abort = () =>
    stop(new PdfProcessError('PDF_PROCESS_ABORTED', 'PDF processing was interrupted.'));
  options.signal?.addEventListener('abort', abort, { once: true });
  const startupTimer = setTimeout(
    () =>
      stop(
        new PdfProcessError(
          'PDF_PROCESS_START_TIMEOUT',
          'The fixed PDF processor did not start within its deadline.',
        ),
      ),
    15000,
  );
  let completionTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await ready;
    clearTimeout(startupTimer);
    if (!child.pid)
      throw new PdfProcessError(
        'PDF_PROCESS_START_FAILED',
        'The PDF process has no owned identity.',
      );
    options.signal?.throwIfAborted();
    guard = await guardDocumentProcess(
      { childPid: child.pid, parentPid: process.pid, executablePath: process.execPath },
      options,
    );
    if (options.onGuarded)
      await Promise.race([
        options.onGuarded({ ...guard.identity }),
        closed.then(() => {
          throw (
            fatal ??
            new PdfProcessError(
              'PDF_PROCESS_RESOURCE_LIMIT',
              'The guarded process exited before its identity was persisted.',
            )
          );
        }),
      ]);
    // The native guard is an OS memory/lifecycle boundary. Node permissions are
    // supplementary; allowing the trusted canvas addon is not an OS I/O sandbox.
    options.signal?.throwIfAborted();
    const request: PdfProcessRequest = {
      version: 1,
      mode,
      originalHash,
      originalSize,
      profileHash: mode === 'extract' ? profile.profileHash : profile.renderProfileHash,
      resourceHash: profile.resourceHash,
      ...(pageIndex === undefined ? {} : { pageIndex }),
    };
    const body = Buffer.from(JSON.stringify(request)),
      header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    completionTimer = setTimeout(
      () =>
        stop(
          new PdfProcessError('PDF_PROCESS_TIMEOUT', 'PDF processing exceeded its fixed deadline.'),
        ),
      Limits.timeoutMs + 5000,
    );
    requestSent = true;
    child.stdin.end(Buffer.concat([header, body, bytes]));
    const exit = await closed,
      guarded = await guard.exit;
    if (fatal) throw fatal;
    if (!guarded.terminationConfirmed || guarded.reason !== 'CHILD_EXIT')
      throw new PdfProcessError(
        guarded.reason === 'TIME_LIMIT' ? 'PDF_PROCESS_TIMEOUT' : 'PDF_PROCESS_RESOURCE_LIMIT',
        'The guarded PDF process did not complete under the fixed resource profile.',
      );
    if (exit.code !== 0 || exit.signal)
      throw new PdfProcessError(
        'PDF_PROCESS_FAILED',
        'The guarded PDF process exited without a valid completed result.',
      );
    const result = PdfProcessResponseSchema.parse(
      JSON.parse(Buffer.concat(chunks).toString('utf8')),
    );
    if (result.kind === 'error') throw new PdfProcessError(result.code, result.message);
    if (result.kind === 'extracted') {
      if (
        mode !== 'extract' ||
        result.parsed.originalHash !== originalHash ||
        result.parsed.originalSize !== originalSize ||
        result.parsed.extractor.profileHash !== profile.profileHash ||
        result.parsed.extractor.resourceHash !== profile.resourceHash
      )
        throw new PdfProcessError(
          'PDF_PROCESS_RESULT_MISMATCH',
          'Extraction differs from the exact frozen process request.',
        );
    } else if (
      mode !== 'render' ||
      result.originalHash !== originalHash ||
      result.pageIndex !== pageIndex ||
      result.profileHash !== profile.renderProfileHash
    )
      throw new PdfProcessError(
        'PDF_PROCESS_RESULT_MISMATCH',
        'Page render differs from the exact frozen process request.',
      );
    return result;
  } finally {
    clearTimeout(startupTimer);
    if (completionTimer) clearTimeout(completionTimer);
    options.signal?.removeEventListener('abort', abort);
    let guardError: unknown;
    if (guard)
      try {
        await guard.close();
      } catch (error) {
        guardError = error;
      }
    if (child.exitCode === null && child.signalCode === null) child.kill();
    // Keep cancellation pending until the exact child handle has actually closed.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      try {
        await Promise.race([
          closed,
          new Promise<never>((_, no) => {
            timer = setTimeout(
              () =>
                no(
                  new PdfProcessError(
                    'PDF_TERMINATION_UNCONFIRMED',
                    'The owned PDF process has not confirmed exit.',
                  ),
                ),
              8000,
            );
          }),
        ]);
      } catch (error) {
        unconfirmed();
        throw error;
      }
      if (guardError) {
        unconfirmed();
        throw new PdfProcessError(
          'PDF_TERMINATION_UNCONFIRMED',
          'The parser guard did not confirm exit; its process slot remains reserved.',
        );
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
export async function extractFrozenPdf(
  dataDir: string,
  originalHash: string,
  originalSize: number,
  options: PdfBrokerOptions = {},
): Promise<ParsedPdfDocument> {
  const result = await processOriginal(
    dataDir,
    originalHash,
    originalSize,
    'extract',
    undefined,
    options,
  );
  if (result.kind !== 'extracted') throw new Error('PDF_PROCESS_RESULT_MISMATCH');
  return result.parsed;
}
export async function renderFrozenPdfPage(
  dataDir: string,
  originalHash: string,
  originalSize: number,
  pageIndex: number,
  options: PdfBrokerOptions = {},
) {
  const result = await processOriginal(
    dataDir,
    originalHash,
    originalSize,
    'render',
    pageIndex,
    options,
  );
  if (result.kind !== 'rendered') throw new Error('PDF_PROCESS_RESULT_MISMATCH');
  const bytes = Buffer.from(result.jpeg, 'base64');
  if (
    bytes.length > Limits.jpegBytes ||
    bytes.length < 4 ||
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8 ||
    bytes[bytes.length - 2] !== 0xff ||
    bytes[bytes.length - 1] !== 0xd9 ||
    bytes.toString('base64') !== result.jpeg
  )
    throw new PdfProcessError(
      'PDF_IMAGE_INVALID',
      'The page image does not match the fixed JPEG result profile.',
    );
  const artifacts = new ArtifactStore(dataDir);
  try {
    const artifact = artifacts.put(bytes);
    if (artifact.hash !== sha(bytes)) throw new Error('PDF_IMAGE_IDENTITY');
    return {
      originalHash,
      pageIndex,
      pageCount: result.pageCount,
      renderProfileHash: result.profileHash,
      image: {
        dataUrl: 'data:image/jpeg;base64,' + result.jpeg,
        artifactHash: artifact.hash,
        width: result.width,
        height: result.height,
      },
    };
  } finally {
    artifacts.close();
  }
}
