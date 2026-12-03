import { fork } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { NetworkCoordinator } from '../packages/control/src/network-coordinator.js';

it.each(['prepared', 'released'] as const)(
  'survives actual process death after network %s without resending a released identity',
  async (phase) => {
    const directory = mkdtempSync(join(tmpdir(), 'horae-network-crash-'));
    const child = fork(
      new URL('./fixtures/network-crash-worker.mjs', import.meta.url),
      [directory, phase],
      {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      },
    );
    const exited = new Promise<void>((done) => child.once('exit', () => done()));
    let client: KernelClient | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const input = await new Promise<{ taskId: string; operationId: string; url: string }>(
        (done, reject) => {
          timer = setTimeout(() => reject(new Error('CRASH_FIXTURE_START_TIMEOUT')), 5000);
          child.once('error', reject);
          child.once(
            'message',
            (message: {
              error?: string;
              input: { taskId: string; operationId: string; url: string };
              phase: string;
            }) => {
              clearTimeout(timer);
              if (message.error) reject(new Error(message.error));
              else if (message.phase !== phase) reject(new Error('Unexpected crash phase'));
              else done(message.input);
            },
          );
          child.once('exit', () => reject(new Error('CRASH_FIXTURE_EARLY_EXIT')));
        },
      );
      child.kill('SIGKILL');
      await exited;
      const deadline = Date.now() + 4000;
      for (;;) {
        try {
          client = await KernelClient.open(directory);
          break;
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !error.message.includes('OWNER_BUSY') ||
            Date.now() > deadline
          )
            throw error;
          await delay(25);
        }
      }
      const active = client;
      const coordinator = new NetworkCoordinator(
        { request: (kind, raw) => active.request(kind, raw), changed() {} },
        directory,
        {
          resolve: async () => ['93.184.216.34'],
          fetch: async () => {
            appendFileSync(join(directory, 'offline-sends.log'), 'sent\n');
            return new Response('offline', { headers: { 'content-type': 'text/plain' } });
          },
        },
      );
      if (phase === 'released') {
        await expect(coordinator.start(input)).rejects.toMatchObject({
          code: 'NET_RESULT_UNKNOWN',
        });
        expect(await client.request('network.inspect', { id: 'net-crash-original' })).toMatchObject(
          { state: 'UNKNOWN', reason: 'PROCESS_RESTART' },
        );
      } else
        await expect(coordinator.start(input)).resolves.toMatchObject({
          id: 'net-crash-original',
          taskId: input.taskId,
        });
      await coordinator.drain();
      const log = join(directory, 'offline-sends.log');
      expect(existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []).toEqual(['sent']);
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      child.stderr?.destroy();
      await client?.close();
      if (
        dirname(resolve(directory)) !== resolve(tmpdir()) ||
        !basename(directory).startsWith('horae-network-crash-')
      )
        throw new Error('UNSAFE_TEST_CLEANUP');
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  },
);
