import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_NATIVE_FRAME_BYTES,
  NativePipeServer,
  hostCapabilities,
  protectSecret,
  requestNativePipe,
  unprotectSecret,
} from '../packages/host/src/index.js';

const servers: NativePipeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe.skipIf(process.platform !== 'win32')('actual Windows host helper', () => {
  it('has a built native capability profile', () => {
    expect(hostCapabilities().available).toBe(true);
  });

  it('roundtrips secrets with DPAPI CurrentUser without storing cleartext', async () => {
    const secret = Buffer.from(`horae-test-${randomUUID()}-中文`);
    const protectedBytes = await protectSecret(secret);
    expect(Buffer.from(protectedBytes).includes(secret)).toBe(false);
    expect(protectedBytes.length).toBeGreaterThan(secret.length);
    expect(Buffer.from(await unprotectSecret(protectedBytes))).toEqual(secret);
    secret.fill(0);
  });

  it('rejects tampered credential ciphertext and never falls back to plaintext', async () => {
    const blob = await protectSecret(Buffer.from('fixture-not-a-real-key'));
    blob[Math.floor(blob.length / 2)]! ^= 127;
    await expect(unprotectSecret(blob)).rejects.toThrow('WINDOWS_CREDENTIAL_ERROR');
    await expect(unprotectSecret(Buffer.from('plaintext'))).rejects.toThrow(
      'WINDOWS_CREDENTIAL_ERROR',
    );
    await expect(protectSecret(new Uint8Array())).rejects.toThrow('INVALID_SECRET_LENGTH');
  });

  it('exchanges bounded frames through a restricted native pipe and reconnects', async () => {
    const name = `horae-test-${randomUUID()}`;
    const server = await NativePipeServer.open({
      name,
      onRequest: async (data) => Buffer.from(`reply:${Buffer.from(data).toString()}`),
    });
    servers.push(server);
    expect(Buffer.from(await requestNativePipe(name, Buffer.from('one'))).toString()).toBe(
      'reply:one',
    );
    expect(Buffer.from(await requestNativePipe(name, Buffer.from('two'))).toString()).toBe(
      'reply:two',
    );
  });

  it('fails closed if the pipe name is already owned', async () => {
    const name = `horae-test-${randomUUID()}`;
    servers.push(await NativePipeServer.open({ name, onRequest: async (data) => data }));
    await expect(
      NativePipeServer.open({ name, onRequest: async (data) => data }),
    ).rejects.toThrow();
    expect(
      Buffer.from(await requestNativePipe(name, Buffer.from('still-original'))).toString(),
    ).toBe('still-original');
  });

  it('handles large frames and concurrent callers without replaying released requests', async () => {
    const name = `horae-test-${randomUUID()}`;
    let calls = 0;
    servers.push(
      await NativePipeServer.open({
        name,
        onRequest: async (data) => {
          calls++;
          return data;
        },
      }),
    );
    const payload = Buffer.alloc(300_000, 97);
    expect(Buffer.from(await requestNativePipe(name, payload))).toEqual(payload);
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        requestNativePipe(name, Buffer.from(`request-${index}`)),
      ),
    );
    expect(results.map((value) => Buffer.from(value).toString())).toEqual(
      Array.from({ length: 6 }, (_, i) => `request-${i}`),
    );
    expect(calls).toBe(7);
  });

  it('rejects oversized wire headers before forwarding and keeps the server available', async () => {
    const name = `horae-test-${randomUUID()}`;
    let calls = 0;
    servers.push(
      await NativePipeServer.open({
        name,
        onRequest: async (data) => {
          calls++;
          return data;
        },
      }),
    );
    await new Promise<void>((resolveClose, reject) => {
      const socket = connect(`\\\\.\\pipe\\${name}`);
      const timeout = setTimeout(() => {
        socket.destroy();
        reject(new Error('Malformed client did not close'));
      }, 2000);
      socket.once('connect', () => {
        const size = Buffer.alloc(4);
        size.writeUInt32LE(MAX_NATIVE_FRAME_BYTES + 1);
        socket.write(size);
      });
      socket.on('error', () => {});
      socket.once('close', () => {
        clearTimeout(timeout);
        resolveClose();
      });
    });
    expect(calls).toBe(0);
    expect(Buffer.from(await requestNativePipe(name, Buffer.from('healthy'))).toString()).toBe(
      'healthy',
    );
    expect(calls).toBe(1);
  });

  it('rejects invalid names, oversized frames and absent helper profiles', async () => {
    await expect(
      protectSecret(Buffer.from('test'), { helperPath: 'E:/Horae/native/host/missing.exe' }),
    ).rejects.toThrow('WINDOWS_HOST_UNAVAILABLE');
    expect(() => requestNativePipe('../outside', Buffer.from('x'))).toThrow('INVALID_PIPE_NAME');
    expect(() => requestNativePipe('valid', Buffer.alloc(MAX_NATIVE_FRAME_BYTES + 1))).toThrow(
      'INVALID_FRAME_LENGTH',
    );
  });

  it('releases its pipe after the owning daemon process is forcibly terminated', async () => {
    const name = `horae-test-${randomUUID()}`;
    const helper = hostCapabilities().helperPath;
    const program = `
      const {spawn}=require('node:child_process');
      const child=spawn(process.argv[1],[],{windowsHide:true,stdio:['pipe','pipe','pipe']});
      const name=Buffer.from(process.argv[2]); const header=Buffer.alloc(7);
      header[0]=83; header.writeUInt32LE(process.pid,1); header.writeUInt16LE(name.length,5);
      child.stdin.write(Buffer.concat([header,name]));
      let response=Buffer.alloc(0);
      child.stdout.on('data',(chunk)=>{
        response=Buffer.concat([response,chunk]);
        if(response.length<9)return;
        if(response.readUInt32LE(0)!==5||response.subarray(4,9).toString()!=='READY')process.exit(3);
        process.stdout.write('READY');
      });
      child.on('error',()=>process.exit(2));
      setInterval(()=>{},1000);
    `;
    const owner = spawn(process.execPath, ['-e', program, helper, name], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise<void>((resolveExit) => owner.once('close', () => resolveExit()));
    try {
      await new Promise<void>((resolveReady, reject) => {
        const timer = setTimeout(() => reject(new Error('Owner did not become ready')), 5000);
        owner.stdout.once('data', () => {
          clearTimeout(timer);
          resolveReady();
        });
        owner.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
      owner.kill('SIGKILL');
      await exited;
      await delay(100);
      servers.push(await NativePipeServer.open({ name, onRequest: async (data) => data }));
      expect(Buffer.from(await requestNativePipe(name, Buffer.from('reclaimed'))).toString()).toBe(
        'reclaimed',
      );
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
      await exited;
    }
  });
});
