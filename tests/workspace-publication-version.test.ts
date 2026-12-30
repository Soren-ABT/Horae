import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import {
  Store,
  ArtifactStore,
  restoreBackup,
  withOfflineMaintenance,
} from '../packages/storage/src/index.js';
import { Engine } from '../packages/kernel/src/engine.js';
import {
  createCompatibilityApplicationData,
  compatibilityAuthority,
} from './fixtures/compatibility-application-data.js';
import type { CompatibilityApplication } from './fixtures/compatibility-application.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});
function temporary() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-publication-version-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
async function oldApplication(): Promise<CompatibilityApplication> {
  // This is the actual frozen model-serving application, not a current DB with its version edited.
  const directory = resolve(
    'research/lifecycle-architecture-audit-20261110/l5-model-serving-build/dist/packages',
  );
  const storage = await import(
    /* @vite-ignore */ pathToFileURL(join(directory, 'storage/src/index.js')).href
  );
  const kernel = await import(
    /* @vite-ignore */ pathToFileURL(join(directory, 'kernel/src/engine.js')).href
  );
  return { ...storage, ...kernel } as CompatibilityApplication;
}

const archiveTest = it.skipIf(process.env.HORAE_TEST_INPUTS === 'checkout');

archiveTest(
  'upgrades a real schema6 application with original receipts and UNKNOWN identity intact',
  async () => {
    const directory = temporary(),
      old = await oldApplication();
    const original = createCompatibilityApplicationData(old, directory);
    expect(original.store.db.pragma('user_version', { simple: true })).toBe(6);
    original.releaseOwner();
    const before = compatibilityAuthority(original.store),
      pending = original.pending;
    original.close();
    const current = new Store(directory);
    cleanup.push(() => current.close());
    expect(current.db.pragma('user_version', { simple: true })).toBe(7);
    expect(compatibilityAuthority(current)).toEqual(before);
    const artifacts = new ArtifactStore(directory);
    cleanup.push(() => artifacts.close());
    const id = randomUUID(),
      epoch = current.claimOwner(id, Date.now(), 60000);
    const engine = new Engine(current, artifacts, { id, epoch });
    engine.recoverUserRuns();
    expect(engine.view(pending.taskId).budget.unknown).toBe(10);
    expect(
      current.getRecord<{ status: string }>('operation', pending.issued.execution!.operationId)
        ?.status,
    ).toBe('UNKNOWN');
    expect(() => new old.Store(directory)).toThrow('UNSUPPORTED_SCHEMA: 7');
  },
);

archiveTest('fences a still-open schema6 writer after schema7 is published', async () => {
  const directory = temporary(),
    old = await oldApplication();
  const previous = new old.Store(directory);
  cleanup.push(() => previous.close());
  const current = new Store(directory);
  cleanup.push(() => current.close());
  expect(() => previous.putRecord('fixture', 'old-writer', { value: 1 })).toThrow(
    'UNSUPPORTED_WRITER_VERSION',
  );
  current.putRecord('fixture', 'new-writer', { value: 2 });
  expect(current.getRecord('fixture', 'old-writer')).toBeUndefined();
});

archiveTest(
  'restores a real schema6 backup as schema7 without replaying its released model',
  async () => {
    const directory = temporary(),
      old = await oldApplication(),
      source = join(directory, 'source');
    const original = createCompatibilityApplicationData(old, source);
    original.releaseOwner();
    const before = compatibilityAuthority(original.store),
      backup = join(directory, 'backup');
    await original.store.backup(backup);
    original.close();
    const restored = join(directory, 'restored');
    expect(restoreBackup(backup, restored).schemaVersion).toBe(7);
    const current = new Store(restored);
    cleanup.push(() => current.close());
    expect(compatibilityAuthority(current)).toEqual(before);
  },
);

it('blocks backup and offline collection before either can omit a pending project intent', async () => {
  const directory = temporary(),
    store = new Store(directory);
  cleanup.push(() => store.close());
  const journals = join(directory, 'workspace-publications');
  mkdirSync(journals);
  writeFileSync(join(journals, 'unresolved.json'), '{}');
  await expect(store.backup(join(temporary(), 'backup'))).rejects.toThrow(
    'WORKSPACE_PUBLICATION_RECOVERY_REQUIRED',
  );
  store.close();
  await expect(
    withOfflineMaintenance(directory, () => {
      throw Error('must not enter maintenance');
    }),
  ).rejects.toThrow('WORKSPACE_PUBLICATION_RECOVERY_REQUIRED');
});
