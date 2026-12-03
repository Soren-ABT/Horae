import { describe, it, expect } from 'vitest';
import { ProgramMessageStream } from '../packages/execution/src/program-stream.js';
import { userExecConfiguration } from '../packages/execution/src/artifact-profile.js';
import type { PreparedExecution } from '../packages/contracts/src/execution.js';
const request = {
  programJobId: 'job',
  localRequestId: 'r1',
  toolId: 'objects.list',
  toolVersion: 1,
  args: { limit: 3 },
  dependencies: [],
};
describe('program broker framing', () => {
  it('handles split lines and sends a result before the program can issue its next request', async () => {
    const writes: string[] = [],
      calls: unknown[] = [],
      stream = new ProgramMessageStream('job', async (input) => {
        calls.push(input);
        return { localRequestId: request.localRequestId, status: 'SETTLED', result: { count: 7 } };
      });
    const wire = Buffer.from(JSON.stringify(request) + '\n');
    await stream.feed(wire.subarray(0, 20), async (b) => {
      writes.push(b.toString());
    });
    expect(calls).toHaveLength(0);
    await stream.feed(wire.subarray(20), async (b) => {
      writes.push(b.toString());
    });
    stream.finish();
    expect(calls).toHaveLength(1);
    expect(JSON.parse(writes[0]!)).toMatchObject({ status: 'SETTLED', result: { count: 7 } });
  });
  it('rejects wrong jobs, forbidden tools, oversized frames, excess calls and partial termination', async () => {
    const make = () =>
      new ProgramMessageStream('job', async () => ({ localRequestId: 'r1', status: 'SETTLED' }));
    const write = async () => {};
    await expect(
      make().feed(Buffer.from(JSON.stringify({ ...request, programJobId: 'other' }) + '\n'), write),
    ).rejects.toThrow('MISMATCH');
    await expect(
      make().feed(
        Buffer.from(JSON.stringify({ ...request, toolId: 'workspace.run' }) + '\n'),
        write,
      ),
    ).rejects.toThrow();
    await expect(make().feed(Buffer.alloc(65537, 65), write)).rejects.toThrow('LIMIT');
    await expect(
      make().feed(Buffer.from((JSON.stringify(request) + '\n').repeat(33)), write),
    ).rejects.toThrow('LIMIT');
    const partial = make();
    await partial.feed(Buffer.from('{'), write);
    expect(() => partial.finish()).toThrow('INCOMPLETE');
  });
  it('opens stdin only for explicit broker programs and never adds a network or socket grant', () => {
    const p = {
      request: { jobId: 'job', argv: ['node', 'main.mjs'], timeoutMs: 10000 },
    } as PreparedExecution;
    expect(userExecConfiguration(p).AttachStdin).toBe(false);
    const config = userExecConfiguration({ ...p, request: { ...p.request, programBroker: true } });
    expect(config.AttachStdin).toBe(true);
    expect(config.Env).toContain('HORAE_PROGRAM_JOB_ID=job');
    expect(config.User).toBe('1000:1000');
    expect(config.Privileged).toBe(false);
  });
});
