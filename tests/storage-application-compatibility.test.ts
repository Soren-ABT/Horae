import Database from 'better-sqlite3';
import { randomUUID, createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ArtifactStore, Store, openStore } from '../packages/storage/src/index.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { NetOperationAuthority } from '../packages/kernel/src/net-operations.js';
import { restoreBackup, verifyBackup } from '../packages/storage/src/backup-restore.js';
import {
  COMPATIBILITY_SOURCES,
  rebuildCompatibilityApplication,
  type CompatibilityApplication,
  type CompatibilityVersion,
} from './fixtures/compatibility-application.js';
import {
  compatibilityAuthority,
  createCompatibilityApplicationData,
  issueCompatibilityTurn,
  settleCompatibilityTurn,
} from './fixtures/compatibility-application-data.js';

const evidence = resolve('research/lifecycle-architecture-audit-20261110');
const applications = new Map<
  CompatibilityVersion,
  Awaited<ReturnType<typeof rebuildCompatibilityApplication>>
>();
const cleanups: Array<() => void> = [];
const currentApplication = { Store, ArtifactStore, Engine } as unknown as CompatibilityApplication;
beforeAll(async () => {
  for (const source of COMPATIBILITY_SOURCES) {
    const rebuilt = await rebuildCompatibilityApplication(source.version);
    applications.set(source.version, rebuilt);
    writeFileSync(
      join(evidence, `compat-provenance-schema${source.version}.json`),
      JSON.stringify(rebuilt.provenance, null, 2) + '\n',
    );
  }
}, 120000);
afterEach(() => {
  vi.restoreAllMocks();
  cleanups
    .splice(0)
    .reverse()
    .forEach((close) => close());
});
afterAll(() => {
  applications.forEach((application) => application.close());
});

function directory(version: CompatibilityVersion, label: string) {
  const path = join(applications.get(version)!.directory, `${label}-${randomUUID()}`);
  mkdirSync(path);
  return path;
}
function openCurrent(dataDir: string) {
  const store = openStore(dataDir);
  cleanups.push(() => store.close());
  return store;
}
function currentEngine(store: Store) {
  const artifacts = new ArtifactStore(store.dataDir),
    id = randomUUID(),
    owner = { id, epoch: store.claimOwner(id, Date.now(), 60_000) },
    engine = new Engine(store, artifacts, owner);
  cleanups.push(() => {
    store.releaseOwner(owner.id, owner.epoch);
    artifacts.close();
  });
  return { engine, artifacts, owner };
}

describe('full frozen application upgrade and offline rollback matrix', () => {
  it.each(COMPATIBILITY_SOURCES)(
    'upgrades real schema$version application data to 6 and continues the original task without reissuing UNKNOWN',
    async ({ version }) => {
      const historical = applications.get(version)!,
        dataDir = directory(version, 'application'),
        old = createCompatibilityApplicationData(historical.application, dataDir);
      expect(old.store.db.pragma('user_version', { simple: true })).toBe(version);
      expect(old.engine.userGet({ taskId: old.completed.taskId })!.totalTurns).toBe(1);
      expect(old.engine.view(old.completed.taskId).budget.spent).toBe(10);
      old.releaseOwner();
      const before = compatibilityAuthority(old.store),
        backup = join(directory(version, 'before-upgrade'), 'backup');
      await old.store.backup(backup);
      old.close();
      expect(JSON.parse(readFileSync(join(backup, 'backup-manifest.json'), 'utf8')).format).toBe(1);
      const backupHash = verifyBackup(backup).databaseHash;

      const upgraded = openCurrent(dataDir);
      expect(upgraded.db.pragma('user_version', { simple: true })).toBe(7);
      expect(compatibilityAuthority(upgraded)).toEqual(before);
      upgraded.close();
      const reopened = openCurrent(dataDir);
      expect(compatibilityAuthority(reopened)).toEqual(before);
      const { engine, artifacts } = currentEngine(reopened);
      engine.recoverUserRuns();
      expect(
        engine
          .view(old.pending.taskId)
          .operations.find(
            (operation) => operation.id === old.pending.issued.execution!.operationId,
          ),
      ).toMatchObject({ status: 'UNKNOWN', effectOutcome: 'UNKNOWN' });
      expect(engine.view(old.pending.taskId).budget).toMatchObject({
        spent: 0,
        unknown: 10,
        available: 1990,
      });
      expect(engine.modelRelease({ ...old.pending.release, id: randomUUID() }).released).toBe(
        false,
      );
      expect(reopened.getReceipt(`model:${old.pending.release.id}`)).toEqual(
        (before.receipts as Array<{ id: string; hash: string; json: string }>)
          .filter((receipt) => receipt.id === `model:${old.pending.release.id}`)
          .map(({ hash, json }) => ({ hash, result: JSON.parse(json) }))[0],
      );
      expect(artifacts.read(old.proof.candidate).toString('utf8')).toContain(
        'Historical completed model result.',
      );
      const original = engine.userGet({ taskId: old.completed.taskId })!;
      engine.userAppend({
        taskId: old.completed.taskId,
        expectedRevision: original.view.task.revision,
        message: 'Continue the same task after the real application upgrade.',
      });
      engine.userStart({
        taskId: old.completed.taskId,
        expectedRevision: engine.view(old.completed.taskId).task.revision,
        maxSteps: 1,
      });
      const continued = issueCompatibilityTurn(engine, old.completed.taskId);
      expect(continued.execution!.operationId).not.toBe(
        old.completed.issued.execution!.operationId,
      );
      engine.modelRelease({
        id: randomUUID(),
        taskId: old.completed.taskId,
        ownerEpoch: engine.view(old.completed.taskId).task.ownerEpoch,
        operationId: continued.execution!.operationId,
      });
      settleCompatibilityTurn(engine, artifacts, continued, 'Continued after application upgrade.');
      expect(engine.userGet({ taskId: old.completed.taskId })!.run).toMatchObject({
        state: 'STOPPED',
        reason: 'DELIVERED',
      });
      expect(engine.view(old.completed.taskId).budget.spent).toBe(20);

      // The public restore path also upgrades each independently built historical backup.
      const restoredDirectory = join(directory(version, 'historical-restore'), 'data');
      expect(restoreBackup(backup, restoredDirectory).schemaVersion).toBe(7);
      const restoredStore = openCurrent(restoredDirectory);
      expect(compatibilityAuthority(restoredStore)).toEqual(before);
      const restoredApplication = currentEngine(restoredStore);
      restoredApplication.engine.recoverUserRuns();
      expect(restoredApplication.engine.view(old.pending.taskId).budget.unknown).toBe(10);
      const restoredTask = restoredApplication.engine.view(old.completed.taskId).task;
      restoredApplication.engine.userAppend({
        taskId: restoredTask.id,
        expectedRevision: restoredTask.revision,
        message: 'Continue the original task after historical backup restoration.',
      });
      restoredApplication.engine.userStart({
        taskId: restoredTask.id,
        expectedRevision: restoredApplication.engine.view(restoredTask.id).task.revision,
        maxSteps: 1,
      });
      const restoredTurn = issueCompatibilityTurn(restoredApplication.engine, restoredTask.id);
      expect(
        restoredApplication.engine.modelRelease({
          id: randomUUID(),
          taskId: restoredTask.id,
          ownerEpoch: restoredApplication.engine.view(restoredTask.id).task.ownerEpoch,
          operationId: restoredTurn.execution!.operationId,
        }).released,
      ).toBe(true);
      settleCompatibilityTurn(
        restoredApplication.engine,
        restoredApplication.artifacts,
        restoredTurn,
        'Historical application restored and continued.',
      );
      expect(restoredApplication.engine.view(restoredTask.id).budget.spent).toBe(20);
      expect(verifyBackup(backup).databaseHash).toBe(backupHash);

      // Real old writer rejects the new schema; rollback is an untouched pre-upgrade copy.
      expect(() => new historical.application.Store(dataDir)).toThrow('UNSUPPORTED_SCHEMA: 7');
      const fallback = join(directory(version, 'fallback'), 'data');
      cpSync(backup, fallback, { recursive: true, errorOnExist: true });
      const fallbackStore = new historical.application.Store(fallback),
        fallbackArtifacts = new historical.application.ArtifactStore(fallback),
        id = randomUUID(),
        epoch = fallbackStore.claimOwner(id, Date.now(), 60_000),
        fallbackEngine = new historical.application.Engine(fallbackStore, fallbackArtifacts, {
          id,
          epoch,
        });
      try {
        expect(fallbackStore.db.pragma('user_version', { simple: true })).toBe(version);
        expect(compatibilityAuthority(fallbackStore)).toEqual(before);
        expect(fallbackEngine.userGet({ taskId: old.completed.taskId })!.view.budget.spent).toBe(
          10,
        );
        const task = fallbackEngine.view(old.completed.taskId).task;
        fallbackEngine.userAppend({
          taskId: task.id,
          expectedRevision: task.revision,
          message: 'Old application can continue its pre-upgrade backup.',
        });
        expect(fallbackEngine.view(task.id).task.inputVersion).toBeGreaterThan(task.inputVersion);
      } finally {
        fallbackStore.releaseOwner(id, epoch);
        fallbackArtifacts.close?.();
        fallbackStore.close();
      }
    },
  );

  it.each(COMPATIBILITY_SOURCES)(
    'fences a schema$version real application connection that was already open before upgrade',
    ({ version }) => {
      const historical = applications.get(version)!,
        dataDir = directory(version, 'already-open-old-writer'),
        old = createCompatibilityApplicationData(historical.application, dataDir);
      // A live old authority must stop before upgrading: its filesystem effects
      // can precede SQL. Afterwards its still-open raw connection is SQL-fenced.
      const before = compatibilityAuthority(old.store);
      try {
        expect(() => openCurrent(dataDir)).toThrow('UPGRADE_REQUIRES_OWNER_SHUTDOWN');
        expect(compatibilityAuthority(old.store)).toEqual(before);
        old.releaseOwner();
        const upgraded = openCurrent(dataDir);
        expect(upgraded.db.pragma('user_version', { simple: true })).toBe(7);
        expect(old.engine.userGet({ taskId: old.completed.taskId })!.view.budget.spent).toBe(10);
        expect(() =>
          old.store.putRecord('fixture', 'obsolete-writer', { rejected: false }),
        ).toThrow(/horae_writer_version|WRITER_VERSION/);
        const task = old.engine.view(old.completed.taskId).task;
        expect(() =>
          old.engine.userAppend({
            taskId: task.id,
            expectedRevision: task.revision,
            message: 'This old application was opened before upgrade and must not publish.',
          }),
        ).toThrow(/OWNER|horae_writer_version|WRITER_VERSION/);
        expect(compatibilityAuthority(upgraded)).toEqual(before);
      } finally {
        old.close();
      }
    },
  );

  it.each(COMPATIBILITY_SOURCES)(
    'rolls an interrupted schema$version application migration back before reopening safely',
    ({ version }) => {
      const historical = applications.get(version)!,
        dataDir = directory(version, 'interrupted'),
        old = createCompatibilityApplicationData(historical.application, dataDir);
      old.releaseOwner();
      const before = compatibilityAuthority(old.store);
      old.close();
      const pragma = Database.prototype.pragma;
      const fault = vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
        this: Database.Database,
        text: string,
        options?: Database.PragmaOptions,
      ) {
        const result = pragma.call(this, text, options);
        if (text === 'user_version = 7') throw new Error('AFTER_SCHEMA7_PUBLICATION_FAULT');
        return result;
      });
      expect(() => openStore(dataDir)).toThrow('AFTER_SCHEMA7_PUBLICATION_FAULT');
      fault.mockRestore();
      const historicalAgain = new historical.application.Store(dataDir);
      expect(historicalAgain.db.pragma('user_version', { simple: true })).toBe(version);
      expect(compatibilityAuthority(historicalAgain)).toEqual(before);
      expect(
        historicalAgain.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'writer_v7_%'",
          )
          .all(),
      ).toEqual([]);
      expect(() =>
        historicalAgain.transaction(() => {
          historicalAgain.putRecord('fixture', 'migration-rollback-probe', {
            oldWriterWorks: true,
          });
          throw new Error('OLD_WRITER_SUCCESS_THEN_DELIBERATE_ROLLBACK');
        }),
      ).toThrow('OLD_WRITER_SUCCESS_THEN_DELIBERATE_ROLLBACK');
      expect(compatibilityAuthority(historicalAgain)).toEqual(before);
      historicalAgain.close();
      expect(compatibilityAuthority(openCurrent(dataDir))).toEqual(before);
    },
  );

  it('restores a complete current application format2 backup and continues its original task', async () => {
    const dataDir = directory(5, 'current'),
      current = createCompatibilityApplicationData(currentApplication, dataDir);
    current.releaseOwner();
    const before = compatibilityAuthority(current.store),
      backup = join(directory(5, 'current-backup'), 'backup');
    await current.store.backup(backup);
    current.close();
    const manifest = JSON.parse(readFileSync(join(backup, 'backup-manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({
      format: 2,
      schemaVersion: 7,
      databaseSha256: createHash('sha256')
        .update(readFileSync(join(backup, 'horae.db')))
        .digest('hex'),
    });
    expect(verifyBackup(backup).schemaVersion).toBe(7);
    const restored = join(directory(5, 'current-restore'), 'data');
    restoreBackup(backup, restored);
    const store = openCurrent(restored);
    expect(compatibilityAuthority(store)).toEqual(before);
    const { engine, artifacts } = currentEngine(store);
    engine.recoverUserRuns();
    expect(engine.view(current.pending.taskId).budget.unknown).toBe(10);
    const task = engine.view(current.completed.taskId).task;
    engine.userAppend({
      taskId: task.id,
      expectedRevision: task.revision,
      message: 'Continue a restored current application.',
    });
    engine.userStart({
      taskId: task.id,
      expectedRevision: engine.view(task.id).task.revision,
      maxSteps: 1,
    });
    const issued = issueCompatibilityTurn(engine, task.id);
    engine.modelRelease({
      id: randomUUID(),
      taskId: task.id,
      ownerEpoch: engine.view(task.id).task.ownerEpoch,
      operationId: issued.execution!.operationId,
    });
    settleCompatibilityTurn(
      engine,
      artifacts,
      issued,
      'Current application restored and continued.',
    );
    expect(engine.view(task.id).budget.spent).toBe(20);
  });

  it('preserves a real frozen schema5 released network identity across offline restore and recovery', async () => {
    const historical = applications.get(5)!,
      dataDir = directory(5, 'network'),
      old = createCompatibilityApplicationData(historical.application, dataDir);
    old.engine.userEnableNetwork({
      taskId: old.completed.taskId,
      expectedRevision: old.engine.view(old.completed.taskId).task.revision,
      domains: ['public.example.test'],
    });
    const authority = new historical.application.NetOperationAuthority!(
        old.store,
        old.artifacts,
        old.owner,
      ),
      input = {
        taskId: old.completed.taskId,
        operationId: 'frozen-schema5-network',
        url: 'https://public.example.test/a',
      },
      attempt = authority.prepare(input).attempt!;
    expect(authority.release({ id: attempt.id, token: randomUUID() }).released).toBe(true);
    old.releaseOwner();
    const before = compatibilityAuthority(old.store),
      confirmed = old.store.getReceipt(`model:${old.completed.release.id}`),
      backup = join(directory(5, 'network-backup'), 'backup');
    await old.store.backup(backup);
    old.close();
    const restored = join(directory(5, 'network-restored'), 'data');
    restoreBackup(backup, restored);
    const store = openCurrent(restored);
    expect(compatibilityAuthority(store)).toEqual(before);
    const current = currentEngine(store),
      recovered = new NetOperationAuthority(store, current.artifacts, current.owner);
    recovered.recover();
    expect(recovered.inspect({ id: attempt.id })).toMatchObject({
      id: attempt.id,
      state: 'UNKNOWN',
      reason: 'PROCESS_RESTART',
    });
    expect(recovered.prepare(input).attempt).toMatchObject({ id: attempt.id, state: 'UNKNOWN' });
    expect(recovered.release({ id: attempt.id, token: randomUUID() }).released).toBe(false);
    expect(store.getReceipt(`model:${old.completed.release.id}`)).toEqual(confirmed);
  });
});
