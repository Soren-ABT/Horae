import { HoraeError } from '../../contracts/src/index.js';
import type { ExecutionOutput } from '../../contracts/src/execution.js';
import type { ArtifactStore } from '../../storage/src/index.js';

// Two lossy excerpts must fit a 32 KiB receipt even when JSON escapes every
// control character. The original output remains separately hash-addressed.
export const EXCERPT_BYTES = 2048;

export function excerptTruncated(output: ExecutionOutput | null) {
  return (
    !!output &&
    (output.truncated || output.stdoutBytes > EXCERPT_BYTES || output.stderrBytes > EXCERPT_BYTES)
  );
}

// Verify the complete stream, retaining at most the requested window. A
// zero-byte window still authenticates its digest and size during collection.
export function executionOutputRange(
  artifacts: Pick<ArtifactStore, 'readRange'>,
  output: ExecutionOutput,
  stream: 'stdout' | 'stderr',
  offset: number,
  max: number,
) {
  const hash = stream === 'stdout' ? output.stdoutHash : output.stderrHash;
  const size = stream === 'stdout' ? output.stdoutBytes : output.stderrBytes;
  if (offset > size)
    throw new HoraeError('INVALID_LOG_OFFSET', 'Log offset is outside retained output');
  const mismatch = () =>
    new HoraeError('EXECUTION_OUTPUT_MISMATCH', 'Execution output is incomplete or changed');
  let page;
  try {
    page = artifacts.readRange(hash, offset, max);
  } catch (err) {
    if (err instanceof Error && err.message === 'INVALID_ARTIFACT_READ_OFFSET') throw mismatch();
    throw err;
  }
  if (page.size !== size || page.bytes.length !== Math.min(max, size - offset)) throw mismatch();
  return { hash, bytes: page.bytes, size };
}
