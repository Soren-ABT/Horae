import { createHash, randomUUID, type Hash } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { ArtifactStore, MAX_ARTIFACT_BYTES, type ArtifactReference } from './artifacts.js';
import { ensureDirectory, rejectLinkedFile, syncDirectory } from './files.js';

export type StreamJson =
  null | boolean | number | string | StreamJson[] | { [key: string]: StreamJson };
export type StreamState = 'open' | 'completed' | 'partial' | 'error';
export type StreamIntegrity = 'valid' | 'torn' | 'corrupt';
export interface StreamLimits {
  maxFrameBytes: number;
  maxTotalBytes: number;
  maxEvents: number;
}
export const DEFAULT_STREAM_LIMITS: Readonly<StreamLimits> = Object.freeze({
  maxFrameBytes: 256 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
  maxEvents: 100_000,
});
const FRAME_HEADER_BYTES = 36;
const SEAL_RESERVE_BYTES = 2048;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_EVENTS = 1_000_000;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_BUFFERED_FRAMES = 64;
const REASON = /^[A-Z][A-Z0-9_]{0,63}$/;

export interface StreamRecovery {
  sourceIntegrity: StreamIntegrity;
  sourceObservedBytes: number;
  sourceValidBytes: number;
}
export interface StreamSeal {
  /** Recording lifecycle only. This is NEVER provider/task completion or billing authority. */
  state: Exclude<StreamState, 'open'>;
  reasonCode?: string;
}
export interface StreamManifest {
  version: 1;
  operationId: string;
  state: StreamState;
  integrity: StreamIntegrity;
  eventCount: number;
  eventBytes: number;
  validLogBytes: number;
  observedLogBytes: number;
  /** Digest of the verified journal prefix, including an explicit seal when present. */
  digest: string;
  limits: StreamLimits;
  reasonCode?: string;
  recovery?: StreamRecovery;
  /** Present only after a sealed journal's published artifact is verified. */
  artifact?: ArtifactReference;
}
export interface StreamPageOptions {
  afterSequence?: number;
  maxEvents?: number;
  /** Maximum sum of serialized event-record bytes returned in this page. */
  maxReadBytes?: number;
}
export interface StreamPage {
  manifest: StreamManifest;
  events: { sequence: number; event: StreamJson }[];
  nextSequence: number;
  hasMore: boolean;
}
export class StreamSpoolError extends Error {
  constructor(
    readonly code: string,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = 'StreamSpoolError';
  }
}

interface OpenRecord {
  type: 'open';
  version: 1;
  operationId: string;
  limits: StreamLimits;
}
interface SealRecord extends StreamSeal {
  type: 'seal';
  eventCount: number;
  eventBytes: number;
  prefixBytes: number;
  prefixHash: string;
  recovery?: StreamRecovery;
}
interface Scan extends StreamPage {
  path: string;
  header?: OpenRecord;
  seal?: SealRecord;
  sealStart?: number;
}
type Journal = Omit<Scan, 'events' | 'nextSequence' | 'hasMore'>;
type JournalEntry = StreamPage['events'][number] & { bytes: number };

function failure(code: string): never {
  throw new StreamSpoolError(code);
}
function integer(value: unknown, min: number, max: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
}
function limitsFor(input: Partial<StreamLimits> = {}): StreamLimits {
  const limits = {
    maxFrameBytes: input.maxFrameBytes ?? DEFAULT_STREAM_LIMITS.maxFrameBytes,
    maxTotalBytes: input.maxTotalBytes ?? DEFAULT_STREAM_LIMITS.maxTotalBytes,
    maxEvents: input.maxEvents ?? DEFAULT_STREAM_LIMITS.maxEvents,
  };
  if (
    !integer(limits.maxFrameBytes, 1024, MAX_FRAME_BYTES) ||
    !integer(limits.maxTotalBytes, 4096, MAX_ARTIFACT_BYTES) ||
    !integer(limits.maxEvents, 1, MAX_EVENTS)
  )
    failure('SPOOL_INVALID_LIMITS');
  return limits;
}
function location(dataDir: string, operationId: string, create: boolean): string {
  if (
    typeof operationId !== 'string' ||
    operationId.length === 0 ||
    Buffer.byteLength(operationId) > 512
  )
    failure('SPOOL_INVALID_OPERATION_ID');
  const hash = createHash('sha256').update(operationId).digest('hex');
  const root = ensureDirectory(dataDir);
  const parent = join(root, 'streams');
  const directory = join(parent, hash);
  if (create) return ensureDirectory(directory);
  // No caller-supplied path components; reject junctions before opening any record.
  for (const path of [parent, directory]) {
    const stat = fs.lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) failure('SPOOL_UNSAFE_PATH');
  }
  return directory;
}
function openRead(path: string): number {
  rejectLinkedFile(path);
  const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  if (!fs.fstatSync(fd).isFile()) {
    fs.closeSync(fd);
    failure('SPOOL_UNSAFE_PATH');
  }
  return fd;
}
function readExact(fd: number, buffer: Buffer, position: number): boolean {
  let offset = 0;
  while (offset < buffer.length) {
    const count = fs.readSync(fd, buffer, offset, buffer.length - offset, position + offset);
    if (count === 0) return false;
    offset += count;
  }
  return true;
}
function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) failure('SPOOL_SHORT_WRITE');
    offset += written;
  }
}
function frame(record: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(record), 'utf8');
  const result = Buffer.allocUnsafe(FRAME_HEADER_BYTES + body.length);
  result.writeUInt32LE(body.length);
  createHash('sha256').update(body).digest().copy(result, 4);
  body.copy(result, FRAME_HEADER_BYTES);
  return result;
}
function validSeal(value: StreamSeal): void {
  if (!['completed', 'partial', 'error'].includes(value.state)) failure('SPOOL_INVALID_SEAL');
  if (
    value.reasonCode !== undefined &&
    (typeof value.reasonCode !== 'string' || !REASON.test(value.reasonCode))
  )
    failure('SPOOL_INVALID_REASON');
}
/** Copy data descriptors into inert JSON; never stringify caller-owned hooks/accessors. */
function jsonSnapshot(value: unknown, maxBytes: number): StreamJson {
  let bytes = 0;
  let nodes = 0;
  const ancestors = new Set<object>();
  function visit(item: unknown, depth: number): StreamJson {
    if (++nodes > maxBytes || depth > 64) failure('SPOOL_EVENT_TOO_COMPLEX');
    if (bytes > maxBytes) failure('SPOOL_FRAME_LIMIT');
    let copied: StreamJson;
    if (item === null || typeof item === 'boolean') {
      bytes += 5;
      copied = item;
    } else if (typeof item === 'number' && Number.isFinite(item)) {
      bytes += 24;
      copied = item;
    } else if (typeof item === 'string') {
      bytes += Buffer.byteLength(item) + 2;
      copied = item;
    } else if (typeof item === 'object' && item !== null) {
      if (ancestors.has(item)) failure('SPOOL_INVALID_JSON');
      const proto = Object.getPrototypeOf(item);
      if (!Array.isArray(item) && proto !== Object.prototype && proto !== null)
        failure('SPOOL_INVALID_JSON');
      ancestors.add(item);
      bytes += 2;
      if (Array.isArray(item)) {
        if (item.length > maxBytes) failure('SPOOL_FRAME_LIMIT');
        const array: StreamJson[] = [];
        for (let index = 0; index < item.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(item, String(index));
          if (!descriptor || !('value' in descriptor)) failure('SPOOL_INVALID_JSON');
          array.push(visit(descriptor.value, depth + 1));
        }
        // JSON serialization still recognizes the array, without inherited hooks.
        Object.setPrototypeOf(array, null);
        copied = array;
      } else {
        const object: { [key: string]: StreamJson } = Object.create(null) as {
          [key: string]: StreamJson;
        };
        for (const key in item) {
          if (!Object.hasOwn(item, key)) continue;
          const descriptor = Object.getOwnPropertyDescriptor(item, key);
          if (!descriptor || !('value' in descriptor)) failure('SPOOL_INVALID_JSON');
          bytes += Buffer.byteLength(key) + 4;
          object[key] = visit(descriptor.value, depth + 1);
        }
        copied = object;
      }
      ancestors.delete(item);
    } else failure('SPOOL_INVALID_JSON');
    if (bytes > maxBytes) failure('SPOOL_FRAME_LIMIT');
    return copied;
  }
  return visit(value, 0);
}

function scan(path: string, operationId: string, page: StreamPageOptions = {}): Scan {
  const after = page.afterSequence ?? 0;
  const pageEvents = page.maxEvents ?? 128;
  const pageBytes = page.maxReadBytes ?? MAX_FRAME_BYTES;
  if (
    !integer(after, 0, MAX_EVENTS) ||
    !integer(pageEvents, 1, 1000) ||
    !integer(pageBytes, 1, MAX_PAGE_BYTES)
  )
    failure('SPOOL_INVALID_PAGE');
  const reader = readJournal(path, operationId);
  const events: StreamPage['events'] = [];
  let collectedBytes = 0;
  let pageFull = false;
  try {
    for (;;) {
      const item = reader.next();
      if (item.done) {
        const checked = item.value!;
        const nextSequence = events.at(-1)?.sequence ?? after;
        return {
          ...checked,
          events,
          nextSequence,
          hasMore: nextSequence < checked.manifest.eventCount,
        };
      }
      const { bytes, sequence, event } = item.value;
      if (sequence <= after || pageFull) continue;
      if (collectedBytes + bytes > pageBytes) {
        if (!events.length) failure('SPOOL_PAGE_TOO_SMALL');
        pageFull = true;
        continue;
      }
      events.push({ sequence, event });
      collectedBytes += bytes;
      pageFull = events.length === pageEvents;
    }
  } finally {
    reader.return(undefined);
  }
}

function* readJournal(
  path: string,
  operationId: string,
  ceiling?: StreamLimits,
): Generator<JournalEntry, Journal | undefined, void> {
  const fd = openRead(path);
  try {
    const observedLogBytes = fs.fstatSync(fd).size;
    if (ceiling && observedLogBytes > ceiling.maxTotalBytes) failure('SPOOL_TOTAL_LIMIT');
    let offset = 0;
    let eventCount = 0;
    let eventBytes = 0;
    let limits = limitsFor();
    let header: OpenRecord | undefined;
    let seal: SealRecord | undefined;
    let sealStart: number | undefined;
    let integrity: StreamIntegrity = 'valid';
    const digest = createHash('sha256');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const framing = Buffer.alloc(FRAME_HEADER_BYTES);
    while (offset < observedLogBytes) {
      if (seal || offset + FRAME_HEADER_BYTES > limits.maxTotalBytes) {
        integrity = 'corrupt';
        break;
      }
      if (observedLogBytes - offset < FRAME_HEADER_BYTES) {
        integrity = 'torn';
        break;
      }
      if (!readExact(fd, framing, offset)) {
        integrity = 'torn';
        break;
      }
      const size = framing.readUInt32LE();
      if (
        size === 0 ||
        size > limits.maxFrameBytes ||
        offset + FRAME_HEADER_BYTES + size > limits.maxTotalBytes
      ) {
        integrity = 'corrupt';
        break;
      }
      if (ceiling && size > ceiling.maxFrameBytes) failure('SPOOL_FRAME_LIMIT');
      if (size + FRAME_HEADER_BYTES > observedLogBytes - offset) {
        integrity = 'torn';
        break;
      }
      const body = Buffer.alloc(size);
      if (!readExact(fd, body, offset + FRAME_HEADER_BYTES)) {
        integrity = 'torn';
        break;
      }
      if (!createHash('sha256').update(body).digest().equals(framing.subarray(4))) {
        integrity = 'corrupt';
        break;
      }
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(decoder.decode(body)) as Record<string, unknown>;
        if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error();
        if (!header) {
          if (
            record.type !== 'open' ||
            record.version !== 1 ||
            record.operationId !== operationId ||
            !record.limits ||
            typeof record.limits !== 'object'
          )
            throw new Error();
          limits = limitsFor(record.limits as StreamLimits);
          if (
            size > limits.maxFrameBytes ||
            offset + FRAME_HEADER_BYTES + size + SEAL_RESERVE_BYTES > limits.maxTotalBytes
          )
            throw new Error();
          header = { type: 'open', version: 1, operationId, limits };
        } else if (record.type === 'event') {
          if (
            record.sequence !== eventCount + 1 ||
            eventCount >= limits.maxEvents ||
            offset + FRAME_HEADER_BYTES + size + SEAL_RESERVE_BYTES > limits.maxTotalBytes
          )
            throw new Error();
          jsonSnapshot(record.event, limits.maxFrameBytes);
          eventCount++;
          eventBytes += size;
        } else if (record.type === 'seal') {
          validSeal(record as unknown as StreamSeal);
          if (
            record.eventCount !== eventCount ||
            record.eventBytes !== eventBytes ||
            record.prefixBytes !== offset ||
            record.prefixHash !== digest.copy().digest('hex')
          )
            throw new Error();
          if (record.recovery !== undefined) {
            const recovery = record.recovery as StreamRecovery;
            if (
              !recovery ||
              !['valid', 'torn', 'corrupt'].includes(recovery.sourceIntegrity) ||
              !integer(recovery.sourceObservedBytes, 0, Number.MAX_SAFE_INTEGER) ||
              !integer(recovery.sourceValidBytes, 0, recovery.sourceObservedBytes)
            )
              throw new Error();
          }
          seal = record as unknown as SealRecord;
          sealStart = offset;
        } else throw new Error();
      } catch {
        integrity = 'corrupt';
        break;
      }
      digest.update(framing).update(body);
      offset += FRAME_HEADER_BYTES + size;
      if (record.type === 'event') {
        if (ceiling && eventCount > ceiling.maxEvents) failure('SPOOL_EVENT_COUNT_LIMIT');
        yield { bytes: size, sequence: eventCount, event: record.event as StreamJson };
      }
    }
    if (!header && integrity === 'valid') integrity = 'torn';
    const state: StreamState =
      integrity === 'corrupt'
        ? 'error'
        : integrity === 'torn'
          ? 'partial'
          : (seal?.state ?? 'open');
    const reasonCode =
      integrity === 'corrupt'
        ? 'CORRUPT_LOG'
        : integrity === 'torn'
          ? 'TORN_WRITE'
          : seal?.reasonCode;
    const manifest: StreamManifest = {
      version: 1,
      operationId,
      state,
      integrity,
      eventCount,
      eventBytes,
      validLogBytes: offset,
      observedLogBytes,
      digest: digest.digest('hex'),
      limits,
      ...(reasonCode === undefined ? {} : { reasonCode }),
      ...(seal?.recovery === undefined ? {} : { recovery: seal.recovery }),
    };
    return {
      path,
      manifest,
      ...(header === undefined ? {} : { header }),
      ...(seal === undefined ? {} : { seal }),
      ...(sealStart === undefined ? {} : { sealStart }),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function publishedArtifact(
  dataDir: string,
  manifest: StreamManifest,
): ArtifactReference | undefined {
  if (manifest.state === 'open' || manifest.integrity !== 'valid') return undefined;
  const directory = join(dataDir, 'artifacts');
  if (!fs.existsSync(directory)) return undefined;
  ensureDirectory(directory);
  const path = join(directory, manifest.digest);
  let fd: number;
  try {
    fd = openRead(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size !== manifest.validLogBytes || size > MAX_ARTIFACT_BYTES)
      failure('SPOOL_ARTIFACT_CORRUPT');
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(64 * 1024);
    for (let offset = 0; offset < size;) {
      const bytes = chunk.subarray(0, Math.min(chunk.length, size - offset));
      if (!readExact(fd, bytes, offset)) failure('SPOOL_ARTIFACT_CORRUPT');
      hash.update(bytes);
      offset += bytes.length;
    }
    if (hash.digest('hex') !== manifest.digest) failure('SPOOL_ARTIFACT_CORRUPT');
    return { hash: manifest.digest, size };
  } finally {
    fs.closeSync(fd);
  }
}
function publish(dataDir: string, checked: Scan): StreamManifest {
  if (!checked.seal || checked.manifest.integrity !== 'valid') failure('SPOOL_NOT_SEALED');
  // Existing ArtifactStore copies and verifies buffers: O(maxTotalBytes) memory, roughly
  // three journal-sized byte buffers plus metadata/GC overhead, not one total heap limit.
  const fd = openRead(checked.path);
  let bytes: Buffer;
  try {
    if (fs.fstatSync(fd).size !== checked.manifest.validLogBytes)
      failure('SPOOL_CHANGED_DURING_READ');
    bytes = Buffer.alloc(checked.manifest.validLogBytes);
    if (
      !readExact(fd, bytes, 0) ||
      createHash('sha256').update(bytes).digest('hex') !== checked.manifest.digest
    )
      failure('SPOOL_CHANGED_DURING_READ');
  } finally {
    fs.closeSync(fd);
  }
  const artifacts = new ArtifactStore(dataDir);
  try {
    const artifact = artifacts.put(bytes);
    return { ...checked.manifest, artifact };
  } finally {
    artifacts.close();
  }
}

/**
 * Synchronous evidence spool for a trusted persistence worker, never renderer code.
 * The SQLite owner MUST exclude concurrent writers/recovery. Exclusive creation prevents
 * reopening an operation for replay; this is not a distributed lock or task authority.
 * Each append is checksummed and fsynced before acknowledgement by default. A crash can leave an
 * unacknowledged complete frame: callers must reconcile SQLite, never resend a provider call.
 * Buffered private frames are flushed within 64 appends, by the next durable append or at seal.
 * EOF/close never implies terminal output, known usage, or successful work. Callers redact
 * keys/headers before append. Hashes detect accidental corruption, not a malicious OS user.
 * Windows Node cannot fsync directory entries: sudden power loss may lose recent names.
 * inspect uses frame/page-bounded memory but verifies the entire bounded log on each page.
 * Sealing uses O(maxTotalBytes) memory; ArtifactStore may hold several full-size copies.
 * An interrupted recovery can leave an unpublished .recovery-* file; it is never auto-trusted.
 * Original events.log is retained forever by recover; retention/backup is a caller policy.
 */
export class StreamSpool {
  private fd: number | undefined;
  private digest: Hash = createHash('sha256');
  private logBytes = 0;
  private eventCount = 0;
  private eventBytes = 0;
  private appendFailure: string | undefined;
  private bufferedFrames = 0;

  private constructor(
    private readonly dataDir: string,
    readonly operationId: string,
    readonly limits: Readonly<StreamLimits>,
    private readonly directory: string,
    fd: number,
  ) {
    this.fd = fd;
  }

  static create(
    dataDir: string,
    operationId: string,
    options: { limits?: Partial<StreamLimits> } = {},
  ): StreamSpool {
    const limits = Object.freeze(limitsFor(options.limits));
    const directory = location(dataDir, operationId, true);
    const path = join(directory, 'events.log');
    if (fs.existsSync(join(directory, 'recovered.log'))) failure('SPOOL_ALREADY_RECOVERED');
    const initial = frame({ type: 'open', version: 1, operationId, limits } satisfies OpenRecord);
    if (
      initial.length - FRAME_HEADER_BYTES > limits.maxFrameBytes ||
      initial.length + SEAL_RESERVE_BYTES > limits.maxTotalBytes
    )
      failure('SPOOL_INVALID_LIMITS');
    rejectLinkedFile(path);
    const fd = fs.openSync(path, 'wx', 0o600);
    const writer = new StreamSpool(dataDir, operationId, limits, directory, fd);
    try {
      writer.persist(initial);
      syncDirectory(directory);
      return writer;
    } catch (error) {
      writer.close();
      throw error;
    }
  }

  append(
    event: StreamJson,
    options: { buffered?: boolean } = {},
  ): { sequence: number; bytes: number } {
    if (this.fd === undefined) failure('SPOOL_CLOSED');
    if (this.appendFailure) failure('SPOOL_RECORDING_FAILED');
    let bytes: Buffer;
    try {
      const snapshot = jsonSnapshot(event, this.limits.maxFrameBytes);
      bytes = frame({ type: 'event', sequence: this.eventCount + 1, event: snapshot });
      if (bytes.length - FRAME_HEADER_BYTES > this.limits.maxFrameBytes)
        failure('SPOOL_FRAME_LIMIT');
      if (this.eventCount >= this.limits.maxEvents) failure('SPOOL_EVENT_COUNT_LIMIT');
      if (this.logBytes + bytes.length + SEAL_RESERVE_BYTES > this.limits.maxTotalBytes)
        failure('SPOOL_TOTAL_LIMIT');
    } catch (error) {
      this.appendFailure = error instanceof StreamSpoolError ? error.code : 'SPOOL_INVALID_JSON';
      throw error;
    }
    const flush = !options.buffered || this.bufferedFrames + 1 === MAX_BUFFERED_FRAMES;
    this.persist(bytes, flush);
    this.bufferedFrames = flush ? 0 : this.bufferedFrames + 1;
    this.eventCount++;
    this.eventBytes += bytes.length - FRAME_HEADER_BYTES;
    return { sequence: this.eventCount, bytes: bytes.length };
  }

  seal(outcome: StreamSeal): StreamManifest {
    if (this.fd === undefined) failure('SPOOL_CLOSED');
    validSeal(outcome);
    if (this.appendFailure && outcome.state === 'completed') failure('SPOOL_RECORDING_FAILED');
    const record: SealRecord = {
      type: 'seal',
      state: outcome.state,
      ...(outcome.reasonCode === undefined ? {} : { reasonCode: outcome.reasonCode }),
      eventCount: this.eventCount,
      eventBytes: this.eventBytes,
      prefixBytes: this.logBytes,
      prefixHash: this.digest.copy().digest('hex'),
    };
    const bytes = frame(record);
    if (
      bytes.length > SEAL_RESERVE_BYTES ||
      bytes.length - FRAME_HEADER_BYTES > this.limits.maxFrameBytes
    )
      failure('SPOOL_INVALID_SEAL');
    this.persist(bytes);
    this.close();
    try {
      return publish(this.dataDir, scan(join(this.directory, 'events.log'), this.operationId));
    } catch (cause) {
      throw new StreamSpoolError('SPOOL_SEAL_PUBLICATION_FAILED', { cause });
    }
  }

  close(): void {
    if (this.fd !== undefined) {
      const fd = this.fd;
      this.fd = undefined;
      fs.closeSync(fd);
    }
  }

  private persist(bytes: Buffer, flush = true): void {
    if (this.fd === undefined) failure('SPOOL_CLOSED');
    try {
      writeAll(this.fd, bytes);
      if (flush) fs.fsyncSync(this.fd);
      this.digest.update(bytes);
      this.logBytes += bytes.length;
    } catch (cause) {
      try {
        this.close();
      } catch {
        /* Preserve the original uncertain write failure. */
      }
      throw new StreamSpoolError('SPOOL_IO_ERROR', { cause });
    }
  }

  static inspect(
    dataDir: string,
    operationId: string,
    options: StreamPageOptions = {},
  ): StreamPage {
    const directory = location(dataDir, operationId, false);
    const recovered = join(directory, 'recovered.log');
    const checked = scan(
      fs.existsSync(recovered) ? recovered : join(directory, 'events.log'),
      operationId,
      options,
    );
    if (checked.seal && checked.manifest.integrity === 'valid') {
      const artifact = publishedArtifact(dataDir, checked.manifest);
      if (artifact) checked.manifest.artifact = artifact;
    }
    return {
      manifest: checked.manifest,
      events: checked.events,
      nextSequence: checked.nextSequence,
      hasMore: checked.hasMore,
    };
  }

  /** Traverse a stopped writer's journal once. A verified seal is required for settlement. */
  static async consume<T>(
    dataDir: string,
    operationId: string,
    consume: (events: IterableIterator<JournalEntry>) => Promise<T>,
    options: { artifactHash?: string; ceiling: StreamLimits },
  ): Promise<{ value: T; manifest: StreamManifest }> {
    const directory = location(dataDir, operationId, false);
    const recovered = join(directory, 'recovered.log');
    const reader = readJournal(
      fs.existsSync(recovered) ? recovered : join(directory, 'events.log'),
      operationId,
      options.ceiling,
    );
    // A consumer may stop after malformed provider evidence. Continue verifying the journal.
    let checked: Journal | undefined;
    function* events() {
      let entry = reader.next();
      while (!entry.done) {
        yield entry.value;
        entry = reader.next();
      }
      checked = entry.value;
    }
    try {
      const value = await consume(events());
      if (!checked)
        for (const _ of events()) {
          /* Verify the remaining records. */
        }
      if (!checked) failure('SPOOL_NOT_VERIFIED');
      const { manifest } = checked;
      if (options.artifactHash !== undefined) {
        if (!checked.seal || manifest.digest !== options.artifactHash) failure('SPOOL_NOT_SEALED');
        const artifact = publishedArtifact(dataDir, manifest);
        if (!artifact) failure('SPOOL_NOT_SEALED');
        manifest.artifact = artifact;
      }
      return { value, manifest };
    } finally {
      reader.return(undefined);
    }
  }

  /** Requires exclusive owner fencing and a stopped writer. Never resumes a provider request. */
  static recover(dataDir: string, operationId: string): StreamManifest {
    const directory = location(dataDir, operationId, false);
    const recovered = join(directory, 'recovered.log');
    if (fs.existsSync(recovered)) return publish(dataDir, scan(recovered, operationId));
    const source = scan(join(directory, 'events.log'), operationId);
    if (source.seal && source.manifest.integrity === 'valid') return publish(dataDir, source);
    const temporary = join(directory, `.recovery-${randomUUID()}`);
    const targetFd = fs.openSync(temporary, 'wx', 0o600);
    let targetOpen = true;
    try {
      const copyBytes = source.sealStart ?? source.manifest.validLogBytes;
      const hash = createHash('sha256');
      let prefixBytes = 0;
      if (source.header) {
        const sourceFd = openRead(source.path);
        try {
          const chunk = Buffer.alloc(64 * 1024);
          for (let offset = 0; offset < copyBytes;) {
            const bytes = chunk.subarray(0, Math.min(chunk.length, copyBytes - offset));
            if (!readExact(sourceFd, bytes, offset)) failure('SPOOL_CHANGED_DURING_READ');
            writeAll(targetFd, bytes);
            hash.update(bytes);
            offset += bytes.length;
            prefixBytes += bytes.length;
          }
        } finally {
          fs.closeSync(sourceFd);
        }
      } else {
        const bytes = frame({
          type: 'open',
          version: 1,
          operationId,
          limits: source.manifest.limits,
        } satisfies OpenRecord);
        writeAll(targetFd, bytes);
        hash.update(bytes);
        prefixBytes = bytes.length;
      }
      const record: SealRecord = {
        type: 'seal',
        state: source.manifest.integrity === 'corrupt' ? 'error' : 'partial',
        reasonCode:
          source.manifest.integrity === 'corrupt' ? 'CORRUPT_LOG' : 'INTERRUPTED_RECORDING',
        eventCount: source.manifest.eventCount,
        eventBytes: source.manifest.eventBytes,
        prefixBytes,
        prefixHash: hash.digest('hex'),
        recovery: {
          sourceIntegrity: source.manifest.integrity,
          sourceObservedBytes: source.manifest.observedLogBytes,
          sourceValidBytes: copyBytes,
        },
      };
      const bytes = frame(record);
      if (
        prefixBytes + bytes.length > source.manifest.limits.maxTotalBytes ||
        bytes.length - FRAME_HEADER_BYTES > source.manifest.limits.maxFrameBytes
      )
        failure('SPOOL_TOTAL_LIMIT');
      writeAll(targetFd, bytes);
      fs.fsyncSync(targetFd);
      fs.closeSync(targetFd);
      targetOpen = false;
      // Validate the snapshot before publication. Original diagnostic bytes are never modified.
      const verified = scan(temporary, operationId);
      if (verified.manifest.integrity !== 'valid' || !verified.seal)
        failure('SPOOL_CHANGED_DURING_READ');
      fs.linkSync(temporary, recovered);
      syncDirectory(directory);
      return publish(dataDir, { ...verified, path: recovered });
    } catch (cause) {
      throw new StreamSpoolError('SPOOL_RECOVERY_FAILED', { cause });
    } finally {
      if (targetOpen) fs.closeSync(targetFd);
      fs.unlinkSync(temporary);
    }
  }
}
