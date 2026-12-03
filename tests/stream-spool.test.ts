import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactStore } from '../packages/storage/src/artifacts.js';
import { StreamSpool } from '../packages/storage/src/stream-spool.js';

const roots: string[] = [];
const writers: StreamSpool[] = [];
const children: ChildProcess[] = [];
function temporary(): string {
  const root = fs.mkdtempSync(join(tmpdir(), 'horae-spool-'));
  roots.push(root);
  return root;
}
function create(root = temporary(), operationId = 'operation-1', limits = {}) {
  const writer = StreamSpool.create(root, operationId, { limits });
  writers.push(writer);
  return { root, operationId, writer };
}
function logPath(root: string, operationId: string, filename = 'events.log'): string {
  return join(root, 'streams', createHash('sha256').update(operationId).digest('hex'), filename);
}
function killOwned(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((done, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Test child termination was not confirmed')),
      2000,
    );
    child.once('close', () => {
      clearTimeout(timer);
      done();
    });
    child.kill('SIGKILL');
  });
}
async function startInterruptedWriter(
  root: string,
  operationId: string,
  torn: boolean,
): Promise<ChildProcess> {
  const moduleUrl = pathToFileURL(resolve('dist/packages/storage/src/stream-spool.js')).href;
  const program = `
    import { StreamSpool } from ${JSON.stringify(moduleUrl)};
    import fs from 'node:fs'; import { createHash } from 'node:crypto'; import { join } from 'node:path';
    const [root, id] = process.argv.slice(1);
    const writer = StreamSpool.create(root, id);
    writer.append({type:'delta',text:'durable text'});
    writer.append({type:'usage',inputTokens:7});
    if (${torn}) {
      const path = join(root,'streams',createHash('sha256').update(id).digest('hex'),'events.log');
      const fd = fs.openSync(path,'a');
      const body = Buffer.from(JSON.stringify({type:'event',sequence:3,event:{text:'torn'}}));
      const frame = Buffer.alloc(36 + body.length);
      frame.writeUInt32LE(body.length);createHash('sha256').update(body).digest().copy(frame,4);body.copy(frame,36);
      fs.writeSync(fd,frame.subarray(0,40));fs.fsyncSync(fd);
    }
    process.stdout.write('READY\\n');setInterval(()=>{},1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program, root, operationId], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.push(child);
  await new Promise<void>((done, reject) => {
    const timer = setTimeout(() => reject(new Error('Child startup timed out')), 3000);
    let output = '';
    let errors = '';
    child.stderr!.on('data', (data: Buffer) => {
      errors += data.toString();
    });
    child.stdout!.on('data', (data: Buffer) => {
      output += data.toString();
      if (output.includes('READY\n')) {
        clearTimeout(timer);
        done();
      }
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Child exited ${code}: ${errors}`));
    });
  });
  return child;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const writer of writers.splice(0)) writer.close();
  await Promise.all(children.splice(0).map(killOwned));
  for (const root of roots.splice(0)) {
    const target = resolve(root);
    if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('horae-spool-'))
      throw new Error('UNSAFE_TEST_CLEANUP');
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe('bounded durable event recording', () => {
  it('fsyncs every acknowledgement and publishes a digest-verified explicitly sealed artifact', () => {
    const sync = vi.spyOn(fs, 'fsyncSync');
    const { root, operationId, writer } = create();
    const initialCalls = sync.mock.calls.length;
    expect(
      writer.append({ type: 'delta', text: '研究内容', values: [false, null, 1] }).sequence,
    ).toBe(1);
    expect(sync.mock.calls.length).toBe(initialCalls + 1);
    const before = StreamSpool.inspect(root, operationId);
    expect(before.manifest.state).toBe('open');
    expect(before.manifest.artifact).toBeUndefined();
    const sealed = writer.seal({ state: 'completed' });
    expect(sealed.state).toBe('completed');
    const bytes = new ArtifactStore(root).read(sealed.artifact!.hash);
    expect(bytes).toEqual(fs.readFileSync(logPath(root, operationId)));
    expect(sealed.artifact).toEqual({
      hash: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
    });
    expect(StreamSpool.inspect(root, operationId).manifest).toEqual(sealed);
    expect(() => writer.append({ later: true })).toThrow('SPOOL_CLOSED');
    expect(() => StreamSpool.create(root, operationId)).toThrow();
  });

  it('close/EOF/native terminal-looking events never imply provider completion or known billing', () => {
    const { root, operationId, writer } = create();
    writer.append({ type: 'message_stop', usage: { input: 99 } });
    writer.close();
    const open = StreamSpool.inspect(root, operationId).manifest;
    expect(open.state).toBe('open');
    expect(open).not.toHaveProperty('usage');
    expect(open).not.toHaveProperty('providerTerminal');
    const recovered = StreamSpool.recover(root, operationId);
    expect(recovered.state).toBe('partial');
    expect(recovered.reasonCode).toBe('INTERRUPTED_RECORDING');
    expect(StreamSpool.recover(root, operationId)).toEqual(recovered);
  });

  it('returns contiguous bounded pages while verifying integrity beyond the selected page', () => {
    const { root, operationId, writer } = create();
    for (let index = 0; index < 12; index++) writer.append({ index, text: 'x'.repeat(500) });
    writer.close();
    let cursor = 0;
    const sequences: number[] = [];
    for (;;) {
      const page = StreamSpool.inspect(root, operationId, {
        afterSequence: cursor,
        maxEvents: 3,
        maxReadBytes: 1200,
      });
      expect(page.events.length).toBeLessThanOrEqual(2);
      expect(page.manifest.eventCount).toBe(12);
      sequences.push(...page.events.map((event) => event.sequence));
      cursor = page.nextSequence;
      if (!page.hasMore) break;
    }
    expect(sequences).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    expect(() => StreamSpool.inspect(root, operationId, { maxReadBytes: 10 })).toThrow(
      'SPOOL_PAGE_TOO_SMALL',
    );
    expect(() => StreamSpool.inspect(root, operationId, { maxEvents: 1001 })).toThrow(
      'SPOOL_INVALID_PAGE',
    );
    const bytes = fs.readFileSync(logPath(root, operationId));
    bytes[bytes.length - 1] ^= 1;
    fs.writeFileSync(logPath(root, operationId), bytes);
    const firstPage = StreamSpool.inspect(root, operationId, { maxEvents: 1 });
    expect(firstPage.events).toHaveLength(1);
    expect(firstPage.manifest.integrity).toBe('corrupt');
    expect(firstPage.manifest.eventCount).toBe(11);
  });

  it.each(['frame', 'count', 'total'] as const)(
    'enforces %s limits and leaves space for an error seal',
    (limit) => {
      const limits = {
        maxFrameBytes: 1024,
        maxEvents: limit === 'count' ? 1 : 100,
        maxTotalBytes: 4096,
      };
      const { root, operationId, writer } = create(temporary(), 'limits', limits);
      const code =
        limit === 'frame'
          ? 'SPOOL_FRAME_LIMIT'
          : limit === 'count'
            ? 'SPOOL_EVENT_COUNT_LIMIT'
            : 'SPOOL_TOTAL_LIMIT';
      if (limit === 'count') writer.append({ accepted: true });
      const event = { text: 'x'.repeat(limit === 'frame' ? 2000 : limit === 'total' ? 600 : 1) };
      expect(() => {
        for (let index = 0; index < 20; index++) writer.append(event);
      }).toThrow(code);
      expect(() => writer.append({ skipped: true })).toThrow('SPOOL_RECORDING_FAILED');
      expect(() => writer.seal({ state: 'completed' })).toThrow('SPOOL_RECORDING_FAILED');
      const result = writer.seal({ state: 'error', reasonCode: 'RECORDING_LIMIT' });
      expect(result.state).toBe('error');
      expect(result.validLogBytes).toBeLessThanOrEqual(limits.maxTotalBytes);
      expect(StreamSpool.inspect(root, operationId).manifest).toEqual(result);
    },
  );

  it('rejects non-JSON input and hashes operation IDs rather than accepting path components', () => {
    const { root, operationId, writer } = create(temporary(), '../../outside/operation');
    expect(fs.existsSync(logPath(root, operationId))).toBe(true);
    expect(() => writer.append({ token: undefined } as never)).toThrow('SPOOL_INVALID_JSON');
    writer.seal({ state: 'error', reasonCode: 'INVALID_EVENT' });
    expect(() => StreamSpool.create(root, '')).toThrow('SPOOL_INVALID_OPERATION_ID');
    expect(() =>
      StreamSpool.create(root, 'invalid', { limits: { maxTotalBytes: 65 * 1024 * 1024 } }),
    ).toThrow('SPOOL_INVALID_LIMITS');
  });

  it('records inert data without invoking a non-enumerable toJSON or an array iterator', () => {
    const { root, operationId, writer } = create();
    const toJSON = vi.fn(() => ({ text: 'unexpected replacement' }));
    const event = { text: 'original' };
    Object.defineProperty(event, 'toJSON', { value: toJSON });
    writer.append(event);
    const array = [1, 2];
    const iterator = vi.fn(() => {
      throw new Error('iterator must not execute');
    });
    Object.defineProperty(array, Symbol.iterator, { value: iterator });
    writer.append(array);
    writer.close();
    expect(toJSON).not.toHaveBeenCalled();
    expect(iterator).not.toHaveBeenCalled();
    expect(StreamSpool.inspect(root, operationId).events.map(({ event: value }) => value)).toEqual([
      { text: 'original' },
      [1, 2],
    ]);
  });

  it('rejects array indexed getters before invoking them or writing any event', () => {
    const { root, operationId, writer } = create();
    const getter = vi.fn(() => 'mutating value');
    const array = ['original'];
    Object.defineProperty(array, '0', { get: getter });
    expect(() => writer.append(array)).toThrow('SPOOL_INVALID_JSON');
    expect(getter).not.toHaveBeenCalled();
    const sealed = writer.seal({ state: 'error', reasonCode: 'INVALID_EVENT' });
    expect(sealed.eventCount).toBe(0);
    expect(StreamSpool.inspect(root, operationId).events).toEqual([]);
  });
});

describe('crash and disk failure evidence', () => {
  it.each([false, true])(
    'preserves the valid prefix and original bytes after real process kill (torn=%s)',
    async (torn) => {
      const root = temporary();
      const id = 'killed-operation';
      const child = await startInterruptedWriter(root, id, torn);
      await killOwned(child);
      const original = fs.readFileSync(logPath(root, id));
      const initial = StreamSpool.inspect(root, id);
      expect(initial.manifest.integrity).toBe(torn ? 'torn' : 'valid');
      expect(initial.manifest.state).toBe(torn ? 'partial' : 'open');
      expect(initial.events.map(({ event }) => event)).toEqual([
        { type: 'delta', text: 'durable text' },
        { type: 'usage', inputTokens: 7 },
      ]);
      const recovered = StreamSpool.recover(root, id);
      expect(recovered.state).toBe('partial');
      expect(recovered.recovery).toEqual({
        sourceIntegrity: torn ? 'torn' : 'valid',
        sourceObservedBytes: original.length,
        sourceValidBytes: initial.manifest.validLogBytes,
      });
      expect(fs.readFileSync(logPath(root, id))).toEqual(original);
      expect(new ArtifactStore(root).read(recovered.artifact!.hash)).toEqual(
        fs.readFileSync(logPath(root, id, 'recovered.log')),
      );
      expect(StreamSpool.recover(root, id)).toEqual(recovered);
      expect(() => StreamSpool.create(root, id)).toThrow('SPOOL_ALREADY_RECOVERED');
    },
  );

  it('reports ENOSPC after a partial write and recovers without accepting a truncated event', () => {
    const { root, operationId, writer } = create();
    writer.append({ kept: true });
    const actual = fs.writeSync.bind(fs);
    vi.spyOn(fs, 'writeSync').mockImplementationOnce((fd, buffer, offset, length) => {
      actual(fd, buffer as Buffer, offset as number, Math.min(10, length as number));
      throw Object.assign(new Error('simulated disk full'), { code: 'ENOSPC' });
    });
    expect(() => writer.append({ truncated: true })).toThrow('SPOOL_IO_ERROR');
    vi.restoreAllMocks();
    expect(() => writer.append({ retry: true })).toThrow('SPOOL_CLOSED');
    const original = fs.readFileSync(logPath(root, operationId));
    const result = StreamSpool.recover(root, operationId);
    expect(result.state).toBe('partial');
    expect(result.eventCount).toBe(1);
    expect(fs.readFileSync(logPath(root, operationId))).toEqual(original);
  });

  it('treats an fsync error as an uncertain write even when a complete frame is readable', () => {
    const { root, operationId, writer } = create();
    vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
      throw new Error('simulated IO failure');
    });
    expect(() => writer.append({ mayHavePersisted: true })).toThrow('SPOOL_IO_ERROR');
    vi.restoreAllMocks();
    expect(StreamSpool.inspect(root, operationId).manifest.state).toBe('open');
    const result = StreamSpool.recover(root, operationId);
    expect(result.state).toBe('partial');
    expect(result.eventCount).toBe(1);
  });

  it('retains corruption diagnostics and never searches beyond a broken frame for later events', () => {
    const { root, operationId, writer } = create();
    writer.append({ first: true });
    writer.append({ damaged: true });
    writer.append({ later: true });
    writer.close();
    const bytes = fs.readFileSync(logPath(root, operationId));
    let second = 36 + bytes.readUInt32LE(0);
    second += 36 + bytes.readUInt32LE(second);
    bytes[second + 4] ^= 1;
    fs.writeFileSync(logPath(root, operationId), bytes);
    const result = StreamSpool.recover(root, operationId);
    expect(result.state).toBe('error');
    expect(result.recovery?.sourceIntegrity).toBe('corrupt');
    expect(StreamSpool.inspect(root, operationId).events).toEqual([
      { sequence: 1, event: { first: true } },
    ]);
    expect(fs.readFileSync(logPath(root, operationId))).toEqual(bytes);
  });

  it('rejects forged huge frame lengths without allocating them', () => {
    const { root, operationId, writer } = create();
    writer.append({ first: true });
    writer.close();
    const header = Buffer.alloc(36);
    header.writeUInt32LE(0xffffffff);
    fs.appendFileSync(logPath(root, operationId), header);
    const result = StreamSpool.inspect(root, operationId);
    expect(result.manifest.state).toBe('error');
    expect(result.manifest.eventCount).toBe(1);
    expect(StreamSpool.recover(root, operationId).state).toBe('error');
  });

  it('does not trust a completed seal followed by extra bytes or a corrupt published artifact', () => {
    const { root, operationId, writer } = create();
    writer.append({ candidate: true });
    const sealed = writer.seal({ state: 'completed' });
    fs.writeFileSync(new ArtifactStore(root).pathFor(sealed.artifact!.hash), 'tampered');
    expect(() => StreamSpool.inspect(root, operationId)).toThrow('SPOOL_ARTIFACT_CORRUPT');
    fs.appendFileSync(logPath(root, operationId), 'unexpected trailing bytes');
    expect(StreamSpool.inspect(root, operationId).manifest.state).toBe('error');
    const recovered = StreamSpool.recover(root, operationId);
    expect(recovered.state).toBe('error');
    expect(recovered.eventCount).toBe(1);
  });

  it('can recover an interrupted initial header without inventing any event', () => {
    const { root, operationId, writer } = create();
    writer.close();
    fs.truncateSync(logPath(root, operationId), 7);
    const original = fs.readFileSync(logPath(root, operationId));
    const recovered = StreamSpool.recover(root, operationId);
    expect(recovered.state).toBe('partial');
    expect(recovered.eventCount).toBe(0);
    expect(recovered.recovery?.sourceValidBytes).toBe(0);
    expect(fs.readFileSync(logPath(root, operationId))).toEqual(original);
  });

  it('recovers artifact publication failure without replaying or rewriting recorded events', () => {
    const { root, operationId, writer } = create();
    writer.append({ delta: 'durable' });
    vi.spyOn(ArtifactStore.prototype, 'put').mockImplementationOnce(() => {
      throw new Error('disk full during publication');
    });
    expect(() => writer.seal({ state: 'completed' })).toThrow('SPOOL_SEAL_PUBLICATION_FAILED');
    vi.restoreAllMocks();
    const original = fs.readFileSync(logPath(root, operationId));
    const pending = StreamSpool.inspect(root, operationId).manifest;
    expect(pending.state).toBe('completed');
    expect(pending.artifact).toBeUndefined();
    expect(StreamSpool.recover(root, operationId).artifact).toBeDefined();
    expect(fs.readFileSync(logPath(root, operationId))).toEqual(original);
  });

  it('keeps the source intact if syncing a recovered snapshot fails and allows a later local recovery', () => {
    const { root, operationId, writer } = create();
    writer.append({ kept: true });
    writer.close();
    const original = fs.readFileSync(logPath(root, operationId));
    vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
      throw new Error('simulated recovery IO failure');
    });
    expect(() => StreamSpool.recover(root, operationId)).toThrow('SPOOL_RECOVERY_FAILED');
    vi.restoreAllMocks();
    expect(fs.existsSync(logPath(root, operationId, 'recovered.log'))).toBe(false);
    expect(fs.readFileSync(logPath(root, operationId))).toEqual(original);
    expect(StreamSpool.recover(root, operationId).state).toBe('partial');
  });
});
