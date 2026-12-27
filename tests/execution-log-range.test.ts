import { writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { branchFixture } from './helpers/backend-branches.js';
import { ExecutionAuthority } from '../packages/kernel/src/execution-state.js';

function fixture() {
  const env = branchFixture();
  const { taskId, store, artifacts } = env;
  const authority = new ExecutionAuthority(store, artifacts);
  const stdout = Buffer.concat([
    Buffer.from([0x80, 0xff]),
    Buffer.from('🚀'),
    Buffer.alloc(1024 * 1024 - 8),
  ]);
  const out = artifacts.put(stdout),
    err = artifacts.put('ab');
  const job = {
    id: 'current',
    taskId,
    output: {
      stdoutHash: out.hash,
      stderrHash: err.hash,
      stdoutBytes: out.size,
      stderrBytes: err.size,
      truncated: false,
      completeness: 'NOT_PROVEN',
    },
  };
  store.putRecord('execution-job', job.id, job);
  return { ...env, authority, stdout, out, err, job };
}
it('retains only the requested bytes while reporting the full scanned size', () => {
  const env = fixture();
  try {
    const { job, taskId, authority, artifacts, out, err, stdout } = env;
    const read = vi.spyOn(artifacts, 'read');
    const range = vi.spyOn(artifacts, 'readRange');
    for (const [offset, length] of [
      [0, 1],
      [2, 4],
      [3, 1],
      [out.size - 1, 32],
      [out.size, 16],
    ] as const) {
      const bytes = stdout.subarray(offset, offset + length);
      const end = offset + bytes.length;
      expect(authority.log(taskId, job.id, 'stdout', offset, length)).toMatchObject({
        artifactHash: out.hash,
        encoding: 'utf8-replacement',
        offsetBytes: offset,
        bytesRead: bytes.length,
        totalBytes: out.size,
        content: bytes.toString('utf8'),
        nextOffsetBytes: end < out.size ? end : null,
        completeness: 'NOT_PROVEN',
      });
      expect(range).toHaveBeenLastCalledWith(out.hash, offset, length);
    }
    expect(authority.log(taskId, job.id, 'stderr', 1, 1).content).toBe('b');
    expect(range).toHaveBeenLastCalledWith(err.hash, 1, 1);
    expect(read).not.toHaveBeenCalled();
    expect(() => authority.log(taskId, job.id, 'stderr', 3, 1)).toThrow(
      expect.objectContaining({ code: 'INVALID_LOG_OFFSET' }),
    );
  } finally {
    env.artifacts.close();
    env.close();
  }
});

it('still authenticates the original when the changed byte is outside a one-byte log page', () => {
  const env = fixture();
  try {
    const { authority, artifacts, taskId, job, stdout, out } = env;
    stdout[stdout.length - 1] = 1;
    writeFileSync(artifacts.pathFor(out.hash), stdout);
    expect(() => authority.log(taskId, job.id, 'stdout', 0, 1)).toThrow('ARTIFACT_CORRUPT');
  } finally {
    env.artifacts.close();
    env.close();
  }
});

it('does not issue a page out of a different job or a stream of a different size', () => {
  const env = fixture();
  try {
    const { authority, store, taskId, job } = env;
    const read = () => authority.log(taskId, job.id, 'stderr', 0, 1);
    store.putRecord('execution-job', job.id, { ...job, id: 'other' });
    expect(read).toThrow(expect.objectContaining({ code: 'EXECUTION_NOT_FOUND' }));
    job.output.stderrBytes++;
    store.putRecord('execution-job', job.id, job);
    expect(read).toThrow(expect.objectContaining({ code: 'EXECUTION_OUTPUT_MISMATCH' }));
  } finally {
    env.artifacts.close();
    env.close();
  }
});
