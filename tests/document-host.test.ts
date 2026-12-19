import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  linkSync,
  symlinkSync,
  openSync,
  closeSync,
  renameSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DOCUMENT_FILE_LIMIT_BYTES,
  DOCUMENT_PROCESS_MEMORY_BYTES,
  DOCUMENT_PROCESS_TIMEOUT_MS,
  NativeDocumentSession,
  NativeProjectSession,
  documentHostCapabilities,
  guardDocumentProcess,
  hostCapabilities,
  inspectDocumentProcess,
  observeDocumentProcess,
  type NativeDocumentGuard,
} from '../packages/host/src/index.js';

const roots: string[] = [],
  sessions: NativeDocumentSession[] = [],
  guards: NativeDocumentGuard[] = [],
  children: ChildProcessWithoutNullStreams[] = [];
const helper = () => documentHostCapabilities().helperPath;
const exits = new WeakMap<ChildProcessWithoutNullStreams, Promise<number | null>>();
function track(child: ChildProcessWithoutNullStreams) {
  children.push(child);
  exits.set(child, new Promise((resolveExit) => child.once('close', (code) => resolveExit(code))));
  child.stdin.on('error', () => {});
  child.stderr.on('data', () => {});
  return child;
}
async function waitText(
  child: ChildProcessWithoutNullStreams,
  expected: string,
  timeout = 5000,
): Promise<string> {
  return new Promise((resolveText, reject) => {
    let output = '';
    const timer = setTimeout(() => finish(new Error('OWNED_FIXTURE_OUTPUT_TIMEOUT')), timeout);
    const data = (value: Buffer) => {
      output += value.toString();
      if (output.includes(expected)) finish();
    };
    const closed = () => finish(new Error('OWNED_FIXTURE_EXITED_BEFORE_OUTPUT'));
    function finish(error?: Error) {
      clearTimeout(timer);
      child.stdout.off('data', data);
      child.off('close', closed);
      if (error) reject(error);
      else resolveText(output);
    }
    child.stdout.on('data', data);
    child.once('close', closed);
  });
}
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'horae-doc-host-'));
  roots.push(root);
  const source = join(root, 'source'),
    outside = join(root, 'outside');
  mkdirSync(source);
  mkdirSync(outside);
  return { root, source, outside };
}
async function parser() {
  const child = track(
    spawn(
      process.execPath,
      [
        '-e',
        `
    process.stdout.write('READY\\n');
    process.stdin.on('data', b=>{const text=b.toString(); if(text.includes('PING'))process.stdout.write('PONG\\n'); if(text.includes('END'))process.exit(0); if(text.includes('ALLOC')) { const keep=[]; try {for(let i=0;i<128;i++)keep.push(Buffer.alloc(16*1024*1024,37));process.exit(0);}catch{process.exit(17);} } });
    setInterval(()=>{},1000);
  `,
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    ),
  );
  await waitText(child, 'READY');
  return child;
}
function input(child: ChildProcessWithoutNullStreams) {
  return { childPid: child.pid!, parentPid: process.pid, executablePath: process.execPath };
}
async function attach(child: ChildProcessWithoutNullStreams) {
  const guard = await guardDocumentProcess(input(child));
  guards.push(guard);
  return guard;
}
async function alive(child: ChildProcessWithoutNullStreams) {
  const pong = waitText(child, 'PONG');
  child.stdin.write('PING');
  await pong;
}
function rawReply(child: ChildProcessWithoutNullStreams): Promise<Buffer> {
  return new Promise((resolveFrame, reject) => {
    let bytes = Buffer.alloc(0);
    const timer = setTimeout(() => reject(new Error('RAW_NATIVE_TIMEOUT')), 5000);
    child.stdout.on('data', (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length >= 4 && bytes.length >= bytes.readUInt32LE(0) + 4) {
        clearTimeout(timer);
        resolveFrame(Buffer.from(bytes.subarray(4, 4 + bytes.readUInt32LE(0))));
      }
    });
    child.once('error', reject);
  });
}
afterEach(async () => {
  await Promise.all(guards.splice(0).map((guard) => guard.close()));
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exits.get(child);
  }
  for (const root of roots.splice(0)) {
    // Only paths created by this test beneath the OS temp root are recursively removed.
    if (!root.startsWith(join(tmpdir(), 'horae-doc-host-'))) throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(root, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform !== 'win32')('dedicated actual Windows document capture', () => {
  it('uses a separate helper/profile without replacing the existing host', () => {
    expect(documentHostCapabilities()).toMatchObject({ available: true, profile: 'documents-v1' });
    expect(helper()).toContain('documents-v1');
    expect(helper()).not.toBe(hostCapabilities().helperPath);
    expect(DOCUMENT_PROCESS_MEMORY_BYTES).toBe(805306368);
    expect(DOCUMENT_PROCESS_TIMEOUT_MS).toBe(60000);
  });
  it('captures binary bytes beyond 4MiB but preserves the old I profile one-MiB limit', async () => {
    const { source } = setup(),
      bytes = Buffer.alloc(5 * 1024 * 1024, 0xab);
    bytes[17] = 0;
    writeFileSync(join(source, 'binary.pdf'), bytes);
    const session = await NativeDocumentSession.open(source);
    sessions.push(session);
    const result = await session.read('binary.pdf');
    expect(result.bytes.length).toBe(bytes.length);
    expect(createHash('sha256').update(result.bytes).digest('hex')).toBe(
      createHash('sha256').update(bytes).digest('hex'),
    );
    expect(result.fileId).toMatch(/^[a-f0-9]{16}$/);
    expect(result.volume).toBeTypeOf('number');
    const old = await NativeProjectSession.open(source, { helperPath: helper() });
    try {
      await expect(old.read('binary.pdf')).rejects.toMatchObject({ code: 'PROJECT_NATIVE_ERROR' });
    } finally {
      await old.close();
    }
    await session.close();
    await expect(session.read('binary.pdf')).rejects.toThrow('DOCUMENT_HOST_CLOSED');
  });
  it('accepts exactly 16MiB and refuses a larger same-handle source without partial bytes', async () => {
    const { source } = setup();
    writeFileSync(join(source, 'boundary.pdf'), Buffer.alloc(DOCUMENT_FILE_LIMIT_BYTES, 91));
    writeFileSync(join(source, 'over.pdf'), Buffer.alloc(DOCUMENT_FILE_LIMIT_BYTES + 1, 92));
    const session = await NativeDocumentSession.open(source);
    sessions.push(session);
    expect((await session.read('boundary.pdf')).bytes.length).toBe(DOCUMENT_FILE_LIMIT_BYTES);
    await expect(session.read('over.pdf')).rejects.toMatchObject({ code: 'DOCUMENT_NATIVE_ERROR' });
    expect((await session.read('boundary.pdf')).bytes[0]).toBe(91);
  });
  it('rejects hardlinks, junctions, linked roots, open writers and noncanonical paths', async () => {
    const { source, outside, root } = setup();
    writeFileSync(join(source, 'safe.pdf'), Buffer.from([0, 1, 255]));
    writeFileSync(join(outside, 'outside.pdf'), 'outside');
    symlinkSync(outside, join(source, 'junction'), 'junction');
    linkSync(join(outside, 'outside.pdf'), join(source, 'hard.pdf'));
    symlinkSync(source, join(root, 'linked'), 'junction');
    await expect(NativeDocumentSession.open(join(root, 'linked'))).rejects.toMatchObject({
      code: 'DOCUMENT_NATIVE_ERROR',
    });
    const session = await NativeDocumentSession.open(source);
    sessions.push(session);
    for (const path of [
      'junction/outside.pdf',
      'hard.pdf',
      '../outside/outside.pdf',
      'safe.pdf:stream',
      'C:/outside.pdf',
      '/safe.pdf',
      'a\\b',
    ])
      await expect(session.read(path)).rejects.toThrow();
    const writer = openSync(join(source, 'safe.pdf'), 'r+');
    try {
      await expect(session.read('safe.pdf')).rejects.toThrow();
    } finally {
      closeSync(writer);
    }
    expect(Buffer.from((await session.read('safe.pdf')).bytes)).toEqual(Buffer.from([0, 1, 255]));
    expect(() => renameSync(source, join(root, 'renamed'))).toThrow();
    await session.close();
    renameSync(source, join(root, 'renamed'));
    expect(existsSync(join(root, 'renamed'))).toBe(true);
  });
  it('rejects a child replaced by a junction after the root is pinned', async () => {
    const { source, outside } = setup();
    mkdirSync(join(source, 'nested'));
    writeFileSync(join(source, 'nested', 'a.pdf'), 'inside');
    writeFileSync(join(outside, 'a.pdf'), 'outside');
    const session = await NativeDocumentSession.open(source);
    sessions.push(session);
    renameSync(join(source, 'nested'), join(source, 'old'));
    symlinkSync(outside, join(source, 'nested'), 'junction');
    await expect(session.read('nested/a.pdf')).rejects.toThrow();
    expect(Buffer.from((await session.read('old/a.pdf')).bytes).toString()).toBe('inside');
  });
  it('does not expose L/list through the D wire profile', async () => {
    const { source } = setup(),
      native = track(spawn(helper(), [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }));
    const path = Buffer.from(source, 'utf16le'),
      header = Buffer.alloc(5);
    header[0] = 68;
    header.writeUInt32LE(path.length / 2, 1);
    const ready = rawReply(native);
    native.stdin.write(Buffer.concat([header, path]));
    expect(await ready).toEqual(Buffer.from([0, 1]));
    const response = rawReply(native);
    native.stdin.write(Buffer.from([3, 0, 0, 0, 76, 0, 0]));
    expect(await response).toEqual(Buffer.from([1, 87, 0, 0, 0]));
    native.stdin.end();
    await exits.get(native);
  });
});

describe.skipIf(process.platform !== 'win32')('actual identity-bound parser job guard', () => {
  it('attaches only after the parser handshake and reports its real ordinary exit', async () => {
    const child = await parser(),
      before = await inspectDocumentProcess(input(child)),
      guard = await attach(child);
    expect(guard.identity).toEqual(before);
    expect(before.creationTime).toMatch(/^[a-f0-9]{16}$/);
    expect(before.parentCreationTime).toMatch(/^[a-f0-9]{16}$/);
    child.stdin.write('END');
    expect(await guard.exit).toEqual({
      reason: 'CHILD_EXIT',
      exitCode: 0,
      terminationConfirmed: true,
    });
    expect(await exits.get(child)).toBe(0);
  });
  it('rejects wrong image and wrong parent without terminating the owned target', async () => {
    const child = await parser();
    await expect(
      guardDocumentProcess({ ...input(child), executablePath: helper() }),
    ).rejects.toMatchObject({ code: 'DOCUMENT_NATIVE_ERROR' });
    await alive(child);
    await expect(
      guardDocumentProcess({ ...input(child), parentPid: process.pid + 1 }),
    ).rejects.toThrow('INVALID_DOCUMENT_PROCESS');
    await alive(child);
  });
  it('rechecks the creation identity at G attachment, before creating any child effects', async () => {
    const child = await parser(),
      observed = await inspectDocumentProcess(input(child));
    const path = Buffer.from(observed.executablePath, 'utf16le'),
      header = Buffer.alloc(31);
    header[0] = 71;
    header.writeUInt32LE(child.pid!, 1);
    header.writeUInt32LE(process.pid, 5);
    header.writeBigUInt64LE(BigInt('0x' + observed.creationTime) + 1n, 9);
    header.writeBigUInt64LE(BigInt('0x' + observed.parentCreationTime), 17);
    header.writeUInt32LE(observed.sessionId, 25);
    header.writeUInt16LE(path.length / 2, 29);
    const native = track(
        spawn(helper(), [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }),
      ),
      response = rawReply(native);
    native.stdin.write(Buffer.concat([header, path]));
    expect(await response).toEqual(Buffer.from([1, 2, 0, 2, 224]));
    await exits.get(native);
    await alive(child);
  });
  it('closes only its verified job, awaits termination and leaves a second owned parser alive', async () => {
    const selected = await parser(),
      unrelated = await parser(),
      guard = await attach(selected);
    expect(await guard.close()).toMatchObject({ reason: 'CLOSED', terminationConfirmed: true });
    expect(await exits.get(selected)).not.toBeNull();
    await alive(unrelated);
  });
  it('observes a persisted exact identity without attaching, signalling or depending on current parent', async () => {
    const child = await parser(),
      observed = await inspectDocumentProcess(input(child));
    expect(await observeDocumentProcess(observed)).toEqual({
      state: 'RUNNING',
      identity: observed,
    });
    expect(
      (
        await observeDocumentProcess({
          ...observed,
          creationTime: (BigInt('0x' + observed.creationTime) + 1n).toString(16).padStart(16, '0'),
        })
      ).state,
    ).toBe('REPLACED');
    await alive(child);
    child.stdin.write('END');
    await exits.get(child);
    expect((await observeDocumentProcess(observed)).state).toBe('EXITED');
  });
  it('kills only its assigned parser when the owned guard itself is forcibly terminated', async () => {
    const child = await parser(),
      unrelated = await parser(),
      observed = await inspectDocumentProcess(input(child));
    const path = Buffer.from(observed.executablePath, 'utf16le'),
      header = Buffer.alloc(31);
    header[0] = 71;
    header.writeUInt32LE(child.pid!, 1);
    header.writeUInt32LE(process.pid, 5);
    header.writeBigUInt64LE(BigInt('0x' + observed.creationTime), 9);
    header.writeBigUInt64LE(BigInt('0x' + observed.parentCreationTime), 17);
    header.writeUInt32LE(observed.sessionId, 25);
    header.writeUInt16LE(path.length / 2, 29);
    const native = track(
        spawn(helper(), [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }),
      ),
      response = rawReply(native);
    native.stdin.write(Buffer.concat([header, path]));
    expect((await response)[1]).toBe(1);
    native.kill();
    await exits.get(native);
    await expect
      .poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 5000 })
      .toBe(true);
    await alive(unrelated);
  });
  it('enforces committed memory on the actual guarded parser', async () => {
    const child = await parser(),
      guard = await attach(child);
    child.stdin.write('ALLOC');
    const result = await guard.exit;
    expect(result.reason).toBe('CHILD_EXIT');
    expect(result.terminationConfirmed).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(await exits.get(child)).not.toBe(0);
  }, 20000);
  it('kills its parser if the actual broker parent exits; no unrelated process is selected', async () => {
    // All three processes below are created by this test. The fixture performs the same Q→G wire handshake.
    const program = `
      const {spawn}=require('node:child_process');const helper=process.argv[1];
      const parser=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:['pipe','ignore','ignore']});
      const recv=(p)=>new Promise((res,rej)=>{let b=Buffer.alloc(0);p.stdout.on('data',c=>{b=Buffer.concat([b,c]);if(b.length>=4&&b.length>=4+b.readUInt32LE(0))res(b.subarray(4,4+b.readUInt32LE(0)));});p.on('error',rej);});
      (async()=>{const path=Buffer.from(process.execPath,'utf16le');const q=spawn(helper,[],{windowsHide:true,stdio:['pipe','pipe','ignore']});let h=Buffer.alloc(11);h[0]=81;h.writeUInt32LE(parser.pid,1);h.writeUInt32LE(process.pid,5);h.writeUInt16LE(path.length/2,9);const qr=recv(q);q.stdin.write(Buffer.concat([h,path]));const id=await qr;if(id[0]!==0)process.exit(21);
      const g=spawn(helper,[],{windowsHide:true,stdio:['pipe','pipe','ignore']});h=Buffer.alloc(31);h[0]=71;h.writeUInt32LE(parser.pid,1);h.writeUInt32LE(process.pid,5);id.copy(h,9,14,22);id.copy(h,17,22,30);id.copy(h,25,10,14);h.writeUInt16LE(path.length/2,29);const gr=recv(g);g.stdin.write(Buffer.concat([h,path]));if((await gr)[0]!==0)process.exit(22);process.stdout.write(JSON.stringify({parser:parser.pid,guard:g.pid,identity:{childPid:parser.pid,parentPid:process.pid,executablePath:process.execPath,sessionId:id.readUInt32LE(10),creationTime:id.readBigUInt64LE(14).toString(16).padStart(16,'0'),parentCreationTime:id.readBigUInt64LE(22).toString(16).padStart(16,'0')}})+' READY\\n');process.stdin.on('data',()=>process.exit(0));})();setInterval(()=>{},1000);
    `;
    const owner = track(
      spawn(process.execPath, ['-e', program, helper()], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    );
    const text = await waitText(owner, 'READY'),
      pids = JSON.parse(text.slice(0, text.indexOf(' READY'))) as {
        parser: number;
        guard: number;
        identity: import('../packages/host/src/index.js').DocumentProcessIdentity;
      };
    owner.stdin.write('DIE');
    expect(await exits.get(owner)).toBe(0);
    const stopped = (pid: number) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };
    await expect.poll(() => stopped(pids.parser), { timeout: 7000 }).toBe(true);
    await expect.poll(() => stopped(pids.guard), { timeout: 7000 }).toBe(true);
    // The Win32 guard can still be completing job teardown when Node's
    // PID-only probe fails. Require the identity-bound observation too.
    await expect
      .poll(async () => (await observeDocumentProcess(pids.identity)).state, { timeout: 5000 })
      .toBe('EXITED');
  }, 15000);
  it('ends an idle parser at the fixed sixty-second wall deadline', async () => {
    const child = await parser(),
      start = Date.now(),
      guard = await attach(child),
      result = await guard.exit;
    expect(result).toMatchObject({ reason: 'TIME_LIMIT', terminationConfirmed: true });
    expect(result.exitCode).not.toBeNull();
    expect(Date.now() - start).toBeGreaterThanOrEqual(59_000);
    expect(Date.now() - start).toBeLessThan(72_000);
    await exits.get(child);
  }, 75000);
});
