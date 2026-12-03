import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostOptions } from './index.js';

export const DOCUMENT_FILE_LIMIT_BYTES = 16 * 1024 * 1024;
export const DOCUMENT_MAX_NATIVE_FRAME_BYTES = DOCUMENT_FILE_LIMIT_BYTES + 64;
export const DOCUMENT_PROCESS_MEMORY_BYTES = 768 * 1024 * 1024;
export const DOCUMENT_PROCESS_TIMEOUT_MS = 60_000;

/** Trusted host options only. These paths and process controls are never renderer/model arguments. */
export function documentHostCapabilities(options: HostOptions = {}) {
  const candidates = [
    fileURLToPath(
      new URL(
        '../../../../native/host/target/documents-v1/release/horae-host.exe',
        import.meta.url,
      ),
    ),
    fileURLToPath(
      new URL('../../../native/host/target/documents-v1/release/horae-host.exe', import.meta.url),
    ),
  ];
  const helperPath = options.helperPath
    ? resolve(options.helperPath)
    : (candidates.find(existsSync) ?? candidates[0]!);
  const available = process.platform === 'win32' && existsSync(helperPath);
  return {
    available,
    helperPath,
    profile: 'documents-v1' as const,
    ...(available ? {} : { error: 'WINDOWS_DOCUMENT_HOST_UNAVAILABLE' }),
  };
}
export class NativeDocumentError extends Error {
  readonly code = 'DOCUMENT_NATIVE_ERROR';
  constructor(readonly nativeCode: number) {
    super(`DOCUMENT_NATIVE_ERROR:${nativeCode}`);
  }
}
interface ClosedProcess {
  code: number | null;
  signal: NodeJS.Signals | null;
}
class DocumentHelper {
  readonly child: ChildProcessWithoutNullStreams;
  readonly closed: Promise<ClosedProcess>;
  private ended = false;
  private error: Error | undefined;
  private buffer = Buffer.alloc(0);
  private frames: Buffer[] = [];
  private waiter:
    | {
        resolve: (value: Buffer) => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  constructor(
    options: HostOptions,
    private readonly maxFrame: number,
  ) {
    const profile = documentHostCapabilities(options);
    if (!profile.available) throw new Error('WINDOWS_DOCUMENT_HOST_UNAVAILABLE');
    this.child = spawn(profile.helperPath, [], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.closed = new Promise((resolveClose) => {
      this.child.once('close', (code, signal) => {
        this.ended = true;
        this.fail(this.error ?? new Error(`DOCUMENT_HOST_EXIT:${code}`), false);
        resolveClose({ code, signal });
      });
    });
    this.child.on('error', (error) => this.fail(error));
    this.child.stdin.on('error', (error) => this.fail(error));
    let stderrBytes = 0;
    this.child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > 8192) this.fail(new Error('DOCUMENT_HOST_STDERR_LIMIT'));
    });
    this.child.stdout.on('data', (chunk: Buffer) => {
      if (this.error) return;
      this.buffer = Buffer.concat([this.buffer, chunk]);
      if (this.buffer.length > this.maxFrame + 4) {
        this.fail(new Error('DOCUMENT_HOST_FRAME_LIMIT'));
        return;
      }
      while (this.buffer.length >= 4) {
        const length = this.buffer.readUInt32LE(0);
        if (!length || length > this.maxFrame) {
          this.fail(new Error('DOCUMENT_HOST_PROTOCOL'));
          return;
        }
        if (this.buffer.length < length + 4) break;
        const value = Buffer.from(this.buffer.subarray(4, length + 4));
        this.buffer = this.buffer.subarray(length + 4);
        if (this.waiter) {
          const waiter = this.waiter;
          this.waiter = undefined;
          clearTimeout(waiter.timer);
          waiter.resolve(value);
        } else {
          if (this.frames.length >= 2) {
            this.fail(new Error('DOCUMENT_HOST_UNEXPECTED_FRAME'));
            return;
          }
          this.frames.push(value);
        }
      }
    });
  }
  private fail(error: Error, kill = true): void {
    this.error ??= error;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    if (kill && !this.ended) this.child.kill();
  }
  async next(timeoutMs = 30_000): Promise<Buffer> {
    const queued = this.frames.shift();
    if (queued) return check(queued);
    if (this.error) throw this.error;
    if (this.waiter) throw new Error('DOCUMENT_HOST_CONCURRENT_REQUEST');
    return check(
      await new Promise<Buffer>((resolveFrame, reject) => {
        const timer = setTimeout(() => this.fail(new Error('DOCUMENT_HOST_TIMEOUT')), timeoutMs);
        this.waiter = { resolve: resolveFrame, reject, timer };
      }),
    );
  }
  send(bytes: Buffer): void {
    if (this.ended || this.error) throw this.error ?? new Error('DOCUMENT_HOST_CLOSED');
    this.child.stdin.write(bytes);
  }
  async close(graceMs = 2000): Promise<ClosedProcess> {
    if (!this.ended) this.child.stdin.end();
    const timer = setTimeout(() => {
      if (!this.ended) this.child.kill();
    }, graceMs);
    let expiry: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.closed,
        new Promise<never>((_resolve, reject) => {
          expiry = setTimeout(
            () => reject(new Error('DOCUMENT_HOST_TERMINATION_UNCONFIRMED')),
            graceMs + 5000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      clearTimeout(expiry);
    }
  }
}
function check(bytes: Buffer): Buffer {
  if (bytes.length === 5 && bytes[0] === 1) throw new NativeDocumentError(bytes.readUInt32LE(1));
  if (bytes[0] !== 0) throw new Error('DOCUMENT_HOST_PROTOCOL');
  return bytes;
}
function wireFrame(bytes: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(bytes.length);
  return Buffer.concat([size, bytes]);
}

export interface NativeDocumentFile {
  bytes: Uint8Array;
  volume: number;
  fileId: string;
}
export class NativeDocumentSession {
  private busy = false;
  private stopped = false;
  private constructor(private readonly helper: DocumentHelper) {}
  static async open(parentPath: string, options: HostOptions = {}): Promise<NativeDocumentSession> {
    if (
      !/^[a-z]:\\/i.test(parentPath) ||
      parentPath.length < 3 ||
      parentPath.length >= 4096 ||
      parentPath.includes('\0')
    )
      throw new Error('INVALID_DOCUMENT_ROOT');
    const helper = new DocumentHelper(options, DOCUMENT_MAX_NATIVE_FRAME_BYTES);
    try {
      const ready = helper.next();
      const path = Buffer.from(parentPath, 'utf16le'),
        header = Buffer.alloc(5);
      header[0] = 68;
      header.writeUInt32LE(path.length / 2, 1);
      helper.send(Buffer.concat([header, path]));
      const response = await ready;
      if (response.length !== 2 || response[1] !== 1) throw new Error('DOCUMENT_HOST_PROTOCOL');
      return new NativeDocumentSession(helper);
    } catch (error) {
      await helper.close();
      throw error;
    }
  }
  async read(relativeFile: string): Promise<NativeDocumentFile> {
    if (this.stopped) throw new Error('DOCUMENT_HOST_CLOSED');
    if (this.busy) throw new Error('DOCUMENT_HOST_CONCURRENT_REQUEST');
    if (
      !relativeFile ||
      relativeFile.length > 1024 ||
      relativeFile.includes('\0') ||
      /\p{Surrogate}/u.test(relativeFile)
    )
      throw new Error('INVALID_DOCUMENT_PATH');
    this.busy = true;
    try {
      const path = Buffer.from(relativeFile, 'utf16le'),
        body = Buffer.alloc(3 + path.length);
      body[0] = 82;
      body.writeUInt16LE(path.length / 2, 1);
      path.copy(body, 3);
      const pending = this.helper.next();
      this.helper.send(wireFrame(body));
      const result = await pending;
      if (
        result.length < 17 ||
        result.readUInt32LE(1) !== result.length - 17 ||
        result.length - 17 > DOCUMENT_FILE_LIMIT_BYTES
      )
        throw new Error('DOCUMENT_HOST_PROTOCOL');
      return {
        bytes: Uint8Array.from(result.subarray(17)),
        volume: result.readUInt32LE(5),
        fileId:
          result.readUInt32LE(9).toString(16).padStart(8, '0') +
          result.readUInt32LE(13).toString(16).padStart(8, '0'),
      };
    } finally {
      this.busy = false;
    }
  }
  async close(): Promise<void> {
    this.stopped = true;
    await this.helper.close();
  }
}

export interface DocumentProcessInput {
  childPid: number;
  parentPid: number;
  executablePath: string;
}
export interface DocumentProcessIdentity extends DocumentProcessInput {
  sessionId: number;
  creationTime: string;
  parentCreationTime: string;
}
export interface DocumentProcessObservation {
  state: 'RUNNING' | 'EXITED' | 'REPLACED';
  identity: DocumentProcessIdentity;
}
export interface DocumentGuardExit {
  reason: 'CHILD_EXIT' | 'PARENT_EXIT' | 'TIME_LIMIT' | 'CLOSED' | 'GUARD_ERROR';
  exitCode: number | null;
  terminationConfirmed: boolean;
}
function processInput(raw: DocumentProcessInput): DocumentProcessInput {
  if (
    !Number.isSafeInteger(raw.childPid) ||
    raw.childPid <= 0 ||
    raw.childPid > 0xffffffff ||
    raw.parentPid !== process.pid ||
    raw.childPid === process.pid
  )
    throw new Error('INVALID_DOCUMENT_PROCESS');
  const executablePath = win32
    .normalize(realpathSync.native(raw.executablePath))
    .replace(/^\\\\\?\\([a-z]:\\)/i, '$1');
  if (
    !/^[a-z]:\\/i.test(executablePath) ||
    executablePath.length >= 4096 ||
    executablePath.includes('\0')
  )
    throw new Error('INVALID_DOCUMENT_PROCESS_IMAGE');
  return { childPid: raw.childPid, parentPid: raw.parentPid, executablePath };
}
function identity(bytes: Buffer, expected: DocumentProcessInput): DocumentProcessIdentity {
  if (
    bytes.length !== 30 ||
    bytes[1] !== 1 ||
    bytes.readUInt32LE(2) !== expected.childPid ||
    bytes.readUInt32LE(6) !== expected.parentPid
  )
    throw new Error('DOCUMENT_GUARD_PROTOCOL');
  return {
    ...expected,
    sessionId: bytes.readUInt32LE(10),
    creationTime: bytes.readBigUInt64LE(14).toString(16).padStart(16, '0'),
    parentCreationTime: bytes.readBigUInt64LE(22).toString(16).padStart(16, '0'),
  };
}
function processRequest(
  opcode: number,
  input: DocumentProcessInput,
  expected?: DocumentProcessIdentity,
): Buffer {
  const path = Buffer.from(input.executablePath, 'utf16le'),
    header = Buffer.alloc(expected ? 31 : 11);
  header[0] = opcode;
  header.writeUInt32LE(input.childPid, 1);
  header.writeUInt32LE(input.parentPid, 5);
  if (expected) {
    header.writeBigUInt64LE(BigInt('0x' + expected.creationTime), 9);
    header.writeBigUInt64LE(BigInt('0x' + expected.parentCreationTime), 17);
    header.writeUInt32LE(expected.sessionId, 25);
    header.writeUInt16LE(path.length / 2, 29);
  } else header.writeUInt16LE(path.length / 2, 9);
  return Buffer.concat([header, path]);
}
/** Read-only identity capture; guard attachment rechecks the complete identity on opened handles. */
export async function inspectDocumentProcess(
  raw: DocumentProcessInput,
  options: HostOptions = {},
): Promise<DocumentProcessIdentity> {
  const input = processInput(raw),
    helper = new DocumentHelper(options, 8192);
  try {
    const response = helper.next(5000);
    helper.send(processRequest(81, input));
    return identity(await response, input);
  } finally {
    await helper.close();
  }
}
/** Actor recovery only: observe an exact recorded identity; never signal or attach to it. */
export async function observeDocumentProcess(
  expected: DocumentProcessIdentity,
  options: HostOptions = {},
): Promise<DocumentProcessObservation> {
  if (
    !Number.isSafeInteger(expected.childPid) ||
    expected.childPid <= 0 ||
    expected.childPid > 0xffffffff ||
    !Number.isSafeInteger(expected.parentPid) ||
    expected.parentPid <= 0 ||
    expected.parentPid > 0xffffffff ||
    !Number.isSafeInteger(expected.sessionId) ||
    expected.sessionId < 0 ||
    expected.sessionId > 0xffffffff ||
    !/^[a-f0-9]{16}$/.test(expected.creationTime) ||
    !/^[a-f0-9]{16}$/.test(expected.parentCreationTime) ||
    !/^[a-z]:\\/i.test(expected.executablePath) ||
    expected.executablePath.length >= 4096 ||
    expected.executablePath.includes('\0') ||
    win32.normalize(expected.executablePath) !== expected.executablePath
  )
    throw new Error('INVALID_DOCUMENT_PROCESS_IDENTITY');
  const helper = new DocumentHelper(options, 8192);
  try {
    const response = helper.next(5000);
    helper.send(processRequest(86, expected, expected));
    const result = await response;
    if (result.length !== 3 || result[1] !== 3 || result[2]! > 2)
      throw new Error('DOCUMENT_GUARD_PROTOCOL');
    return {
      state: (['RUNNING', 'EXITED', 'REPLACED'] as const)[result[2]!]!,
      identity: { ...expected },
    };
  } finally {
    await helper.close();
  }
}
export class NativeDocumentGuard {
  readonly exit: Promise<DocumentGuardExit>;
  private constructor(
    readonly identity: DocumentProcessIdentity,
    private readonly helper: DocumentHelper,
  ) {
    this.exit = this.observe();
  }
  private async observe(): Promise<DocumentGuardExit> {
    try {
      const result = await this.helper.next(DOCUMENT_PROCESS_TIMEOUT_MS + 10_000);
      if (result.length !== 8 || result[1] !== 2 || result[2]! > 4 || result[3]! > 1)
        throw new Error('DOCUMENT_GUARD_PROTOCOL');
      const closed = await this.helper.closed;
      return {
        reason: (['CHILD_EXIT', 'PARENT_EXIT', 'TIME_LIMIT', 'CLOSED', 'GUARD_ERROR'] as const)[
          result[2]!
        ]!,
        exitCode: result[3] === 1 ? result.readUInt32LE(4) : null,
        terminationConfirmed: result[3] === 1 && closed.code === 0,
      };
    } catch {
      await this.helper.close();
      return { reason: 'GUARD_ERROR', exitCode: null, terminationConfirmed: false };
    }
  }
  /** Cancels only this guard's verified job. Also await the parser child's own close in the broker. */
  async close(): Promise<DocumentGuardExit> {
    await this.helper.close(6000);
    return this.exit;
  }
  static async attach(
    raw: DocumentProcessInput,
    options: HostOptions = {},
  ): Promise<NativeDocumentGuard> {
    const input = processInput(raw),
      expected = await inspectDocumentProcess(input, options),
      helper = new DocumentHelper(options, 8192);
    try {
      const response = helper.next(5000);
      helper.send(processRequest(71, input, expected));
      const actual = identity(await response, input);
      if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw new Error('DOCUMENT_GUARD_IDENTITY_CHANGED');
      return new NativeDocumentGuard(actual, helper);
    } catch (error) {
      await helper.close();
      throw error;
    }
  }
}
/** Resolves only after verified attachment. Do not send any PDF bytes before it resolves. */
export const guardDocumentProcess = (input: DocumentProcessInput, options: HostOptions = {}) =>
  NativeDocumentGuard.attach(input, options);
