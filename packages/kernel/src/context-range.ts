import { createHash } from 'node:crypto';
import { HoraeError } from '../../contracts/src/index.js';
import type { ContextBlock } from '../../contracts/src/context-management.js';
import { MAX_ARTIFACT_BYTES, type ArtifactStore } from '../../storage/src/index.js';

const outOfBounds = (): never => {
  throw new HoraeError('CONTEXT_SOURCE_RANGE', 'Read is outside the authorized source range');
};

function check(offset: number, length: number, start: number, limit: number) {
  if (
    !Number.isSafeInteger(start) ||
    start < 0 ||
    !Number.isSafeInteger(limit) ||
    !Number.isSafeInteger(offset) ||
    offset < start ||
    offset > limit ||
    !Number.isSafeInteger(length) ||
    length < 1
  )
    outOfBounds();
}

// The supplied window starts at the authorized offset. A single lookahead
// byte locates a split UTF-8 character. It never becomes part of the page.
function decode(window: Buffer, offset: number, count: number, limit: number) {
  if (window.length && (window[0]! & 0xc0) === 0x80)
    throw new HoraeError('CONTEXT_SOURCE_RANGE', 'Offset splits a UTF-8 character');
  let end = count;
  while (end && end < window.length && (window[end]! & 0xc0) === 0x80) end--;
  if (!end && offset < limit)
    throw new HoraeError(
      'CONTEXT_SOURCE_RANGE',
      'Read size cannot contain the next UTF-8 character',
    );
  const bytes = window.subarray(0, end);
  // A byte range can begin with U+FEFF in the middle of the source.
  const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  return {
    content,
    offsetBytes: offset,
    lengthBytes: end,
    nextOffsetBytes: offset + end < limit ? offset + end : null,
    contentHash: createHash('sha256').update(bytes).digest('hex'),
  };
}

export function verifiedBytePage(bytes: Buffer, offset: number, length: number) {
  check(offset, length, 0, bytes.length);
  const count = Math.min(length, bytes.length - offset);
  return decode(bytes.subarray(offset, offset + count + 1), offset, count, bytes.length);
}

type Reader = Pick<ArtifactStore, 'readRange'>;
// ArtifactStore authenticates the whole original on every call. Limit only
// the bytes retained for decoding, not the verification or the scan charge.
function page(
  artifacts: Reader,
  hash: string,
  offset: number,
  length: number,
  start = 0,
  limit?: number,
) {
  check(offset, length, start, limit ?? MAX_ARTIFACT_BYTES);
  if (offset > MAX_ARTIFACT_BYTES || (limit !== undefined && limit > MAX_ARTIFACT_BYTES))
    outOfBounds();
  const count = Math.min(length, (limit ?? MAX_ARTIFACT_BYTES) - offset);
  const retained = Math.min(count + 1, MAX_ARTIFACT_BYTES - offset);
  let result;
  try {
    result = artifacts.readRange(hash, offset, retained);
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_ARTIFACT_READ_OFFSET') outOfBounds();
    throw error;
  }
  const bound = limit ?? result.size;
  if (
    !Number.isSafeInteger(result.size) ||
    result.size > MAX_ARTIFACT_BYTES ||
    bound > result.size ||
    offset > bound ||
    result.bytes.length !== Math.min(retained, result.size - offset)
  )
    outOfBounds();
  return decode(result.bytes, offset, Math.min(count, bound - offset), bound);
}

/** Call only after resolving a complete source through its current directory. */
export function readSourceRange(artifacts: Reader, hash: string, offset: number, length: number) {
  return page(artifacts, hash, offset, length);
}

/** Directory blocks can grant a strict subrange of their original. */
export function readContextRange(
  artifacts: Reader,
  block: ContextBlock,
  offset: number,
  length: number,
) {
  return page(
    artifacts,
    block.artifactHash,
    offset,
    length,
    block.offsetBytes,
    block.offsetBytes + block.lengthBytes,
  );
}
