import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { release } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { guardDocumentProcess, type NativeDocumentGuard } from '../../host/src/index.js';
import { type PdfBrokerOptions, PdfProcessError } from './broker.js';
import { pdfProcessPool } from './process-pool.js';
import { getPdfProcessProfile, PDF_PROCESS_LIMITS, sha } from './profile.js';
import { WINRT_OCR_SCRIPT } from './winrt-ocr-script.js';

const OCR_BYTES = 256 * 1024;
const OCR_TIMEOUT_MS = 15_000;
const dimension = z.number().int().min(1).max(PDF_PROCESS_LIMITS.dimension);
const coord = z
  .number()
  .min(-100)
  .max(PDF_PROCESS_LIMITS.dimension + 100);
const Result = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('unavailable') }),
  z.strictObject({ kind: z.literal('limited') }),
  z.strictObject({
    kind: z.literal('recognized'),
    language: z.string().min(1).max(64),
    width: dimension,
    height: dimension,
    lines: z
      .array(
        z.strictObject({
          text: z.string().min(1).max(32768),
          bounds: z.tuple([coord, coord, coord, coord]),
        }),
      )
      .max(256),
  }),
]);
export type OcrResult = z.infer<typeof Result> | { kind: 'failed' };
export const WINRT_OCR_PROFILE = {
  id: 'windows-winrt-ocr' as const,
  version: 'winrt-ocr-v1' as const,
  osRelease: release(),
  adapterHash: sha(WINRT_OCR_SCRIPT),
};

export async function recognizePdfJpeg(
  bytes: Buffer,
  options: PdfBrokerOptions,
): Promise<OcrResult> {
  const root = process.env.SystemRoot;
  const executable = root && join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  if (process.platform !== 'win32' || !executable || !existsSync(executable))
    return { kind: 'unavailable' };
  if (bytes.length < 4 || bytes.length > PDF_PROCESS_LIMITS.jpegBytes)
    throw new Error('OCR_IMAGE_LIMIT');
  const permit = await pdfProcessPool.acquire(options.signal);
  let confirmed = true;
  try {
    return await runOcr(root, bytes, options);
  } catch (error) {
    if (error instanceof PdfProcessError && error.code === 'PDF_TERMINATION_UNCONFIRMED')
      confirmed = false;
    throw error;
  } finally {
    if (confirmed) permit.release();
  }
}

async function runOcr(root: string, bytes: Buffer, options: PdfBrokerOptions): Promise<OcrResult> {
  options.signal?.throwIfAborted();
  const entry = join(dirname(getPdfProcessProfile().entryPath), 'winrt-ocr-child.js');
  const env: NodeJS.ProcessEnv = { SystemRoot: root, WINDIR: root };
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  const child = spawn(
    process.execPath,
    ['--max-old-space-size=32', '--disallow-code-generation-from-strings', entry],
    {
      cwd: dirname(entry),
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const chunks: Buffer[] = [];
  let guard: NativeDocumentGuard | undefined;
  let closed = false;
  let stopping: Promise<unknown> | undefined;
  let failed = false;
  let total = 0;
  let diagnostics = 0;
  const stop = () => {
    failed = true;
    if (guard) stopping ??= guard.close().catch(() => null);
    else if (!closed) child.kill();
  };
  const exit = new Promise<number | null>((resolve) => {
    child.once('close', (code) => {
      closed = true;
      resolve(code);
    });
  });
  child.once('error', stop);
  child.stdin.on('error', stop);
  child.stderr.on('data', (chunk: Buffer) => {
    diagnostics += chunk.length;
    if (diagnostics > PDF_PROCESS_LIMITS.stderrBytes) stop();
  });
  child.stdout.on('data', (chunk: Buffer) => {
    total += chunk.length;
    if (total > OCR_BYTES) stop();
    else chunks.push(chunk);
  });
  const timeout = setTimeout(stop, OCR_TIMEOUT_MS);
  options.signal?.addEventListener('abort', stop, { once: true });
  try {
    if (!child.pid) return { kind: 'failed' };
    guard = await guardDocumentProcess(
      { childPid: child.pid, parentPid: process.pid, executablePath: process.execPath },
      options,
    );
    options.signal?.throwIfAborted();
    if (failed) return { kind: 'failed' };
    if (options.onGuarded)
      await Promise.race([
        options.onGuarded(guard.identity),
        exit.then(() => {
          throw new PdfProcessError(
            'PDF_OCR_GUARD_EXIT',
            'Guarded OCR exited before registration.',
          );
        }),
      ]);
    options.signal?.throwIfAborted();
    child.stdin.end(bytes.toString('base64'));
    const code = await exit;
    options.signal?.throwIfAborted();
    if (failed || code !== 0) return { kind: 'failed' };
    try {
      return Result.parse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))),
      );
    } catch {
      return { kind: 'failed' };
    }
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', stop);
    if (!closed) stop();
    const observed = guard ? await guard.exit.catch(() => null) : null;
    const wait = new AbortController();
    try {
      if (!closed) await Promise.race([exit, delay(6000, undefined, { signal: wait.signal })]);
      if (!closed || (guard && !observed?.terminationConfirmed))
        throw new PdfProcessError(
          'PDF_TERMINATION_UNCONFIRMED',
          'OCR process exit could not be confirmed.',
        );
    } finally {
      wait.abort();
    }
  }
}
