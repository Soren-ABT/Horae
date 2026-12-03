import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { StdioDaemonClient, type StdioDaemonOptions } from '../packages/control/src/transport.js';

const directories: string[] = [];
const clients: StdioDaemonClient[] = [];

function fixture(
  behavior: 'silent' | 'malformed' | 'ignore-close' | 'ack-stays-alive' | 'normal' | 'attempts',
  options: Partial<StdioDaemonOptions> = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'horae-stdio-'));
  directories.push(dataDir);
  const daemonPath = join(dataDir, 'daemon.cjs');
  const program = `
    const fs=require('node:fs');const path=require('node:path');
    const directory=process.argv[process.argv.indexOf('--data-dir')+1];
    const behavior=${JSON.stringify(behavior)};
    const pidPath=path.join(directory,'pid');
    fs.writeFileSync(pidPath+'.tmp',String(process.pid));
    fs.renameSync(pidPath+'.tmp',pidPath);
    const send=(value)=>process.stdout.write(JSON.stringify(value)+'\\n');
    setInterval(()=>{},1000);
    if(behavior==='silent')return;
    if(behavior==='malformed'){process.stdout.write('{invalid\\n');return;}
    send({event:'ready', ...(behavior==='attempts' ? {supportsAttemptId:true} : {})});
    const held=[];
    const reply=(request,result)=>send({id:request.id,attemptId:request.attemptId,result});
    const flush=()=>{for(const request of held.splice(0))reply(request,'drained');};
    require('node:readline').createInterface({input:process.stdin}).on('line',(line)=>{
      const request=JSON.parse(line);
      if(request.method==='close'){
        fs.appendFileSync(path.join(directory,'closes'),'close\\n');
        if(behavior==='ignore-close')return;
        flush();
        reply(request,true);
        if(behavior==='normal'||behavior==='attempts')setTimeout(()=>process.exit(0),5);
      }else if(request.method==='hold'){
        held.push(request);
      }else if(request.method==='hang'){
        return;
      }else{
        if(request.method==='changed')send({event:'changed'});
        if(request.method==='flush')flush();
        reply(request,{id:request.id,value:request.params});
      }
    });
  `;
  writeFileSync(daemonPath, program);
  const client = new StdioDaemonClient({
    nodePath: process.execPath,
    daemonPath,
    dataDir,
    startupTimeoutMs: 2000,
    closeTimeoutMs: 150,
    terminationTimeoutMs: 1000,
    requestTimeoutMs: 80,
    ...options,
  });
  clients.push(client);
  return { client, dataDir };
}

function processAlive(dataDir: string): boolean {
  const pid = Number(readFileSync(join(dataDir, 'pid'), 'utf8'));
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid test PID');
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.close()));
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-stdio-')
    )
      throw new Error('Unsafe cleanup target');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('owned stdio daemon lifecycle', () => {
  it('terminates its owned child after a missing startup handshake', async () => {
    const { client, dataDir } = fixture('silent', { startupTimeoutMs: 400 });
    await expect(client.ready).rejects.toMatchObject({ code: 'DAEMON_TIMEOUT' });
    await client.close();
    expect(processAlive(dataDir)).toBe(false);
  });

  it('terminates a process that emits malformed startup output', async () => {
    const { client, dataDir } = fixture('malformed');
    await expect(client.ready).rejects.toMatchObject({ code: 'DAEMON_PROTOCOL_ERROR' });
    await client.close();
    expect(processAlive(dataDir)).toBe(false);
  });

  it('cleans up an unsuccessful spawn without hanging close', async () => {
    const { client, dataDir } = fixture('silent', {
      nodePath: join(tmpdir(), 'horae-missing-runtime.exe'),
    });
    await expect(client.ready).rejects.toMatchObject({ code: 'DAEMON_UNAVAILABLE' });
    await expect(client.close()).resolves.toBeUndefined();
    expect(existsSync(join(dataDir, 'pid'))).toBe(false);
  });

  it.each(['ignore-close', 'ack-stays-alive'] as const)(
    'bounds %s cleanup and does not claim graceful shutdown',
    async (behavior) => {
      const { client, dataDir } = fixture(behavior);
      await client.ready;
      await expect(client.close()).rejects.toMatchObject({ code: 'DAEMON_CLOSE_UNCONFIRMED' });
      expect(processAlive(dataDir)).toBe(false);
      await expect(client.request('echo')).rejects.toMatchObject({ code: 'DAEMON_CLOSING' });
    },
  );

  it('coalesces normal close and sends only one close request', async () => {
    // Coalescing is independent of the OS/observer exit latency. The diagnostic
    // trace shows an already-acknowledged natural exit can be observed after
    // 150 ms under scheduler pressure. Timeout-negative fixtures stay at 150 ms.
    const { client, dataDir } = fixture('normal', { closeTimeoutMs: 2000 });
    await client.ready;
    await Promise.all([client.close(), client.close(), client.close()]);
    expect(readFileSync(join(dataDir, 'closes'), 'utf8')).toBe('close\n');
    expect(processAlive(dataDir)).toBe(false);
  });

  it('drains a full request queue before closing the owned daemon', async () => {
    const { client, dataDir } = fixture('normal', { requestTimeoutMs: 2000, closeTimeoutMs: 2000 });
    await client.ready;
    const requests = Promise.allSettled(Array.from({ length: 64 }, () => client.request('hold')));
    await expect(client.request('echo')).rejects.toMatchObject({ code: 'BACKPRESSURE' });
    await client.close();
    expect(await requests).toEqual(Array(64).fill({ status: 'fulfilled', value: 'drained' }));
    expect(processAlive(dataDir)).toBe(false);
  });

  it('cancels startup without waiting for the handshake deadline', async () => {
    const { client, dataDir } = fixture('silent');
    const readiness = client.ready.catch((error: unknown) => error);
    const deadline = Date.now() + 1000;
    while (!existsSync(join(dataDir, 'pid')) && Date.now() < deadline) await delay(10);
    await client.close();
    expect(await readiness).toMatchObject({ code: 'DAEMON_CLIENT_CLOSED' });
    expect(processAlive(dataDir)).toBe(false);
  });

  it('keeps a live daemon after a request observation timeout and preserves explicit IDs', async () => {
    // This test bounds request observation, not OS process-exit scheduling. Keep
    // the 80 ms hung-request deadline, but allow normal child cleanup under the
    // full native test load. The explicit unconfirmed-close cases stay at 150 ms.
    const { client, dataDir } = fixture('normal', { closeTimeoutMs: 2000 });
    await client.ready;
    await expect(client.request('hang')).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
    expect(processAlive(dataDir)).toBe(true);
    expect(await client.request('echo', { value: 7 }, 'stable-request')).toEqual({
      id: 'stable-request',
      value: { value: 7 },
    });
    await client.close();
  });

  it('does not terminate the daemon when a UI change observer throws', async () => {
    const { client, dataDir } = fixture('normal', { closeTimeoutMs: 2000 });
    await client.ready;
    client.onChange(() => {
      throw new Error('UI observer failed');
    });
    await expect(client.request('changed', null)).resolves.toMatchObject({ value: null });
    expect(processAlive(dataDir)).toBe(true);
    await client.close();
  });

  it('keeps a durable request ID on retry while ignoring the earlier attempt arriving first', async () => {
    const { client } = fixture('attempts', { closeTimeoutMs: 2000 });
    await expect(client.request('hold', undefined, 'stable')).rejects.toMatchObject({
      code: 'RESULT_UNKNOWN',
    });
    await expect(client.request('flush', 'fresh', 'stable')).resolves.toEqual({
      id: 'stable',
      value: 'fresh',
    });
  });

  it('fences unconfirmed IDs from a legacy daemon until its late acknowledgement arrives', async () => {
    const { client } = fixture('normal', { closeTimeoutMs: 2000 });
    await expect(client.request('hold', undefined, 'stable')).rejects.toMatchObject({
      code: 'RESULT_UNKNOWN',
    });
    await expect(client.request('echo', 'fresh', 'stable')).rejects.toMatchObject({
      code: 'REQUEST_IN_FLIGHT',
    });
    await client.request('flush');
    await expect(client.request('echo', 'fresh', 'stable')).resolves.toEqual({
      id: 'stable',
      value: 'fresh',
    });
  });
});
