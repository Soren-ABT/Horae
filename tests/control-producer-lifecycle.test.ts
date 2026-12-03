import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { NetworkCoordinator } from '../packages/control/src/network-coordinator.js';
import { PdfCoordinator } from '../packages/control/src/pdf-coordinator.js';
import { AttachmentCoordinator } from '../packages/control/src/attachment-coordinator.js';
import type { KernelClient } from '../packages/kernel/src/index.js';
import { withOfflineMaintenance } from '../packages/storage/src/index.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    if (
      dirname(root) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-control-producer-')
    )
      throw Error('UNSAFE_TEST_CLEANUP');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function directory() {
  const root = mkdtempSync(join(tmpdir(), 'horae-control-producer-'));
  roots.push(root);
  return root;
}
async function busy(root: string) {
  await expect(withOfflineMaintenance(root, () => true)).rejects.toThrow('DATA_PRODUCER_BUSY');
}

it('keeps a network producer through normal drain and pending cancellation, then retires it after terminal drain', async () => {
  const root = directory();
  let entered!: () => void, resolvePrepare!: (value: unknown) => void;
  const preparing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const prepared = new Promise<unknown>((resolve) => {
    resolvePrepare = resolve;
  });
  const network = new NetworkCoordinator(
    {
      async request<T>(kind: string): Promise<T> {
        expect(kind).toBe('network.prepare');
        entered();
        return (await prepared) as T;
      },
      changed() {},
    },
    root,
  );
  await network.drain();
  await busy(root);
  const work = network.start({
    taskId: randomUUID(),
    operationId: randomUUID(),
    url: 'https://example.test/data',
  });
  const outcome = work.then(
    () => 'unexpected-success',
    () => 'cancelled-before-release',
  );
  await preparing;
  network.stopAdmitting();
  const draining = network.drain();
  await busy(root);
  resolvePrepare({ attempt: { id: 'pending', state: 'PREPARED' } });
  await draining;
  expect(await outcome).toBe('cancelled-before-release');
  expect(readdirSync(join(root, '.horae-writers'))).toEqual([]);
  await expect(withOfflineMaintenance(root, () => true)).resolves.toBe(true);
  await network.drain();
  await expect(
    network.start({ taskId: randomUUID(), url: 'https://example.test/data' }),
  ).rejects.toMatchObject({ code: 'SERVICE_STOPPING' });
});

it.each(['pdf', 'attachment'] as const)(
  'holds the %s producer when exit is unconfirmed and retires it only after confirmed stop',
  async (family) => {
    const root = directory();
    let uncertain = true;
    const client = {
      onStopped: () => () => {},
      async request(kind: string) {
        if (kind === 'control.pdfImportList' || kind === 'control.attachmentIntakeList')
          return {
            items: uncertain ? [{ requestId: 'unconfirmed', state: 'RECOVERY_REQUIRED' }] : [],
            total: uncertain ? 1 : 0,
            nextOffset: null,
          };
        if (kind === 'control.pdfImportInspect' || kind === 'control.attachmentIntakeInspect')
          return {
            requestId: 'unconfirmed',
            attemptId: 'original',
            activeProcess: null,
            exitUnconfirmed: true,
          };
        throw Error('UNEXPECTED_TEST_REQUEST');
      },
    } as unknown as KernelClient;
    const coordinator =
      family === 'pdf'
        ? new PdfCoordinator(client, root, () => {})
        : new AttachmentCoordinator(client, root, () => {});
    await coordinator.drain();
    await busy(root);
    await expect(coordinator.stop()).rejects.toMatchObject({ code: 'STOP_UNCONFIRMED' });
    await busy(root);
    uncertain = false;
    await coordinator.stop();
    await coordinator.stop();
    expect(readdirSync(join(root, '.horae-writers'))).toEqual([]);
    await expect(withOfflineMaintenance(root, () => true)).resolves.toBe(true);
  },
);
