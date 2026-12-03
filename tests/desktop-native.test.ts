import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { createDesktopController } from '../dist/packages/control/src/index.js';
import { requestNativePipe } from '../packages/host/src/index.js';

describe('Windows independent background control', () => {
  it('authenticates, disconnects/reconnects without stopping daemon, and protects credentials', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'horae-native-control-'));
    const options = {
      dataDir,
      nodePath: process.execPath,
      daemonPath: resolve('dist/apps/daemon/src/main.js'),
      backend: 'native' as const,
    };
    let controller: Awaited<ReturnType<typeof createDesktopController>> | undefined;
    try {
      controller = await createDesktopController(options);
      const initial = await controller.getSnapshot();
      expect(initial.capabilities.background).toBe(true);
      expect(initial.capabilities.credentials).toBe(true);
      const endpoint = JSON.parse(readFileSync(join(dataDir, 'control-endpoint.json'), 'utf8'));
      const rejected = JSON.parse(
        Buffer.from(
          await requestNativePipe(endpoint.pipeName, Buffer.from('{"kind":"request"}')),
        ).toString(),
      );
      expect(rejected.error).toBe('AUTH_FAILED');
      const created = await controller.createTask({
        mode: 'coding',
        budgetLimit: 20,
        title: '后台接续验证',
      });
      await controller.runTask(created.task.id);
      await controller.close();
      controller = undefined;
      controller = await createDesktopController(options);
      let current = await controller.getSnapshot();
      for (let i = 0; i < 30 && current.tasks[0]?.task.status !== 'ACCEPTED'; i++) {
        await delay(50);
        current = await controller.getSnapshot();
      }
      expect(current.runtime.ownerEpoch).toBe(initial.runtime.ownerEpoch);
      expect(current.tasks[0]?.task.status).toBe('ACCEPTED');
      expect(
        JSON.parse(readFileSync(join(dataDir, 'control-endpoint.json'), 'utf8')).instanceId,
      ).toBe(endpoint.instanceId);
      const secret = 'fake-local-only-credential-for-dpapi-test';
      await controller.saveConnection({
        label: '未联网测试',
        provider: 'openai',
        model: 'unverified-model',
        apiKey: secret,
      });
      const connections = await controller.listConnections();
      expect(connections[0]).toMatchObject({ hasCredential: true, verification: 'UNTESTED' });
      expect(JSON.stringify(connections)).not.toContain(secret);
      for (const file of readdirSync(join(dataDir, '.credentials')))
        expect(
          readFileSync(join(dataDir, '.credentials', file)).includes(Buffer.from(secret)),
        ).toBe(false);
      await controller.shutdown();
      controller = undefined;
      await delay(500);
    } finally {
      await controller?.shutdown();
      await delay(300);
      if (
        dirname(resolve(dataDir)) !== resolve(tmpdir()) ||
        !basename(dataDir).startsWith('horae-native-control-')
      )
        throw new Error('UNSAFE_CLEANUP');
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    }
  }, 30000);
});
