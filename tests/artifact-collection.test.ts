import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  ArtifactStore,
  Store,
  withOfflineMaintenance,
  verifyBackup,
  restoreBackup,
} from '../packages/storage/src/index.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import {
  collectArtifacts,
  recoverArtifactCollection,
} from '../packages/kernel/src/artifact-collection.js';
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import ts from 'typescript';
import { branchFixture, proposal } from './helpers/backend-branches.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { randomUUID } from 'node:crypto';
import { settleCompatibilityTurn } from './fixtures/compatibility-application-data.js';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) {
    if (dirname(folder) !== resolve(tmpdir()) || !basename(folder).startsWith('horae-gc-'))
      throw Error('UNSAFE_CLEANUP');
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-gc-'));
  folders.push(directory);
  const dataDir = join(directory, 'data'),
    store = new Store(dataDir),
    artifacts = new ArtifactStore(dataDir);
  return { directory, dataDir, store, artifacts, backupDir: join(directory, 'backup') };
}
async function collectClosedFixture(f: ReturnType<typeof fixture>, expectedStamp: string) {
  f.artifacts.close();
  f.store.close();
  try {
    return await collectArtifacts({ dataDir: f.dataDir, expectedStamp, backupDir: f.backupDir });
  } finally {
    f.store = new Store(f.dataDir);
    f.artifacts = new ArtifactStore(f.dataDir);
  }
}
describe('offline artifact collection', () => {
  it('backs up under an unchanged expired crash-owner lease without rewriting it or relaxing normal backup fencing', async () => {
    const f = fixture();
    try {
      f.store.claimOwner('crashed-owner', 1, 1);
      const owner = f.store.db.prepare("SELECT json FROM metadata WHERE key='writer-owner'").get();
      const orphan = f.artifacts.put('orphan after an expired crash owner');
      await expect(f.store.backup(join(f.directory, 'normal-expired-backup'))).rejects.toThrow(
        'STALE_OWNER',
      );
      const plan = planArtifactRetention(f.store, f.artifacts);
      expect(await collectClosedFixture(f, plan.stamp)).toMatchObject({
        outcome: 'COLLECTED',
        artifacts: 1,
      });
      expect(
        f.store.db.prepare("SELECT json FROM metadata WHERE key='writer-owner'").get(),
      ).toEqual(owner);
      const backup = new Database(join(f.backupDir, 'horae.db'), {
        readonly: true,
        fileMustExist: true,
      });
      try {
        expect(backup.prepare("SELECT json FROM metadata WHERE key='writer-owner'").get()).toEqual(
          owner,
        );
      } finally {
        backup.close();
      }
      expect(f.artifacts.has(orphan.hash)).toBe(false);
    } finally {
      f.artifacts.close();
      f.store.close();
    }
  });
  it('collects beside a completed real model task, preserves every authority row and lets original and restored tasks continue', async () => {
    const f = branchFixture(2000),
      directory = mkdtempSync(join(tmpdir(), 'horae-gc-'));
    folders.push(directory);
    try {
      f.start(f.taskId, 1);
      f.settle(f.issue(), proposal('candidate', 'Keep the original completed model evidence'));
      const orphan = f.artifacts.put(
        'actual orphan beside model, context and historical receipt roots',
      );
      f.store.releaseOwner(f.owner.id, f.owner.epoch);
      const authority = (store: Store) =>
        ['records', 'receipts', 'events', 'metadata'].map((table) =>
          store.db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all(),
        );
      const before = authority(f.store),
        plan = planArtifactRetention(f.store, f.artifacts);
      expect(plan.blockers).toEqual([]);
      expect(plan.status).toBe('READY');
      expect(plan.orphanCandidates).toContainEqual({ hash: orphan.hash, bytes: orphan.size });
      const backupDir = join(directory, 'backup');
      f.artifacts.close();
      f.store.close();
      await collectArtifacts({ dataDir: f.directory, expectedStamp: plan.stamp, backupDir });
      const liveStore = new Store(f.directory),
        liveArtifacts = new ArtifactStore(f.directory);
      try {
        expect(authority(liveStore)).toEqual(before);
        expect(liveArtifacts.has(orphan.hash)).toBe(false);
        for (const retained of plan.retained)
          expect(liveArtifacts.read(retained.hash)).toBeDefined();
        f.owner.epoch = liveStore.claimOwner(f.owner.id, Date.now(), 60000);
        const live = new Engine(liveStore, liveArtifacts, f.owner);
        live.userStart({
          taskId: f.taskId,
          expectedRevision: live.view(f.taskId).task.revision,
          maxSteps: 1,
        });
        const issued = live.userNextTurn({
          id: randomUUID(),
          taskId: f.taskId,
          ownerEpoch: live.view(f.taskId).task.ownerEpoch,
          runId: live.userGet({ taskId: f.taskId })!.run!.id,
        });
        live.modelRelease({
          id: randomUUID(),
          taskId: f.taskId,
          ownerEpoch: live.view(f.taskId).task.ownerEpoch,
          operationId: issued.execution!.operationId,
        });
        settleCompatibilityTurn(
          live,
          liveArtifacts,
          issued,
          'Continued after actual offline collection',
        );
        expect(live.view(f.taskId).budget.spent).toBe(20);
      } finally {
        liveArtifacts.close();
        liveStore.close();
      }
      const restored = restoreBackup(backupDir, join(directory, 'restored'));
      const store = new Store(restored.directory),
        artifacts = new ArtifactStore(restored.directory);
      try {
        const owner = {
          id: 'restored-owner',
          epoch: store.claimOwner('restored-owner', Date.now(), 60000),
        };
        const engine = new Engine(store, artifacts, owner);
        expect(engine.view(f.taskId).budget.spent).toBe(10);
        expect(artifacts.read(orphan.hash).toString()).toContain('actual orphan beside model');
        engine.userAppend({
          taskId: f.taskId,
          expectedRevision: engine.view(f.taskId).task.revision,
          message: 'Continue the original task from the pre-collection backup',
        });
        expect(engine.userGet({ taskId: f.taskId })!.messages.at(-1)?.role).toBe('user');
      } finally {
        artifacts.close();
        store.close();
      }
    } finally {
      f.artifacts.close();
      f.close();
    }
  });
  it('blocks both database publication and artifact puts throughout async maintenance, including direct SQL', async () => {
    const f = fixture();
    f.artifacts.close();
    f.store.close();
    try {
      await withOfflineMaintenance(f.dataDir, async () => {
        f.store = new Store(f.dataDir);
        f.artifacts = new ArtifactStore(f.dataDir);
        expect(() => f.artifacts.put('not published')).toThrow('OFFLINE_MAINTENANCE');
        expect(() => f.store.putRecord('task', 'not-published', {})).toThrow('OFFLINE_MAINTENANCE');
        expect(() => f.store.heartbeat('old', 1, Date.now(), 1000)).toThrow('OFFLINE_MAINTENANCE');
        await new Promise((resolve) => setTimeout(resolve, 1));
        const late = new ArtifactStore(f.dataDir);
        try {
          expect(() => late.put('late publication')).toThrow('OFFLINE_MAINTENANCE');
        } finally {
          late.close();
        }
        expect(() => f.store.transaction(() => {})).toThrow('OFFLINE_MAINTENANCE');
        expect(() =>
          f.store.db.prepare("INSERT INTO records VALUES ('task','raw','{}')").run(),
        ).toThrow('OFFLINE_MAINTENANCE');
        expect(() => f.store.db.prepare("INSERT INTO metadata VALUES ('raw','{}')").run()).toThrow(
          'OFFLINE_MAINTENANCE',
        );
        expect(f.store.getRecord('task', 'raw')).toBeUndefined();
      });
      expect(f.artifacts.put('after unlock').size).toBe(12);
    } finally {
      f.artifacts.close();
      f.store.close();
    }
  });
  it('rejects same-context put-before-reference producers until every Store and ArtifactStore closes', async () => {
    const f = fixture(),
      pending = f.artifacts.put('pending same-context reference');
    const plan = planArtifactRetention(f.store, f.artifacts);
    await expect(
      collectArtifacts({ dataDir: f.dataDir, expectedStamp: plan.stamp, backupDir: f.backupDir }),
    ).rejects.toThrow('DATA_PRODUCER_BUSY');
    expect(f.artifacts.has(pending.hash)).toBe(true);
    f.store.close();
    await expect(withOfflineMaintenance(f.dataDir, () => {})).rejects.toThrow('DATA_PRODUCER_BUSY');
    f.artifacts.close();
    expect(
      await collectArtifacts({
        dataDir: f.dataDir,
        expectedStamp: plan.stamp,
        backupDir: f.backupDir,
      }),
    ).toMatchObject({ outcome: 'COLLECTED', artifacts: 1 });
  });
  it('makes a verified full backup before real unlink and restores the original orphan bytes from that backup', async () => {
    const f = fixture();
    const orphan = f.artifacts.put('a verified but unreferenced artifact');
    const plan = planArtifactRetention(f.store, f.artifacts);
    expect(plan.status).toBe('READY');
    expect(plan.orphanCandidates.map((x) => x.hash)).toEqual([orphan.hash]);
    const result = await collectClosedFixture(f, plan.stamp);
    expect(result).toMatchObject({ outcome: 'COLLECTED', artifacts: 1, bytes: orphan.size });
    expect(f.artifacts.has(orphan.hash)).toBe(false);
    expect(verifyBackup(f.backupDir).schemaVersion).toBe(7);
    const restored = restoreBackup(f.backupDir, join(f.directory, 'restored'));
    const source = new ArtifactStore(restored.directory, { readOnly: true });
    expect(source.read(orphan.hash).toString()).toBe('a verified but unreferenced artifact');
    source.close();
    f.artifacts.close();
    f.store.close();
  });
  it('refuses a stale preview, unsupported roots and a still-live owner without deleting bytes', async () => {
    const f = fixture();
    try {
      const orphan = f.artifacts.put('original'),
        plan = planArtifactRetention(f.store, f.artifacts);
      f.artifacts.put('changed inventory');
      await expect(collectClosedFixture(f, plan.stamp)).rejects.toThrow('GC_PLAN_STALE');
      f.store.putRecord('future-root', 'new-format', { version: 99 });
      const blocked = planArtifactRetention(f.store, f.artifacts);
      await expect(collectClosedFixture(f, blocked.stamp)).rejects.toThrow(
        'GC_PLAN_STALE_OR_BLOCKED',
      );
      f.store.deleteRecords('future-root', ['new-format']);
      f.store.claimOwner('active', Date.now(), 60000);
      const owned = planArtifactRetention(f.store, f.artifacts);
      await expect(collectClosedFixture(f, owned.stamp)).rejects.toThrow('STOPPED_OWNER');
      expect(f.artifacts.read(orphan.hash).toString()).toBe('original');
    } finally {
      f.artifacts.close();
      f.store.close();
    }
  });
  it.each(['process', 'worker'] as const)(
    'pins a real %s across put-before-reference, including another thread in this PID',
    async (mode) => {
      const f = fixture(),
        compiled = join(f.directory, 'compiled');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(compiled);
      // Rebuild exactly the three owning storage files; no shared dist or altered guard algorithm.
      for (const name of ['maintenance', 'files', 'artifacts'])
        writeFileSync(
          join(compiled, name + '.mjs'),
          ts
            .transpileModule(readFileSync(`packages/storage/src/${name}.ts`, 'utf8'), {
              compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
            })
            .outputText.replaceAll("'./files.js'", "'./files.mjs'")
            .replaceAll("'./maintenance.js'", "'./maintenance.mjs'"),
        );
      writeFileSync(
        join(compiled, 'producer.mjs'),
        `import{ArtifactStore}from'./artifacts.mjs';import{parentPort}from'node:worker_threads';
      const a=new ArtifactStore(process.argv[2]);const ref=a.put('pending reference');
      if(parentPort){parentPort.postMessage({...ref,pid:process.pid});parentPort.on('message',()=>{a.close();process.exit(0)});}
      else{process.send({...ref,pid:process.pid});process.on('message',()=>{a.close();process.exit(0)});}`,
      );
      const child =
        mode === 'process'
          ? spawn(process.execPath, [join(compiled, 'producer.mjs'), f.dataDir], {
              stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
            })
          : new Worker(join(compiled, 'producer.mjs'), { argv: [f.dataDir] });
      let finished = false;
      child.once('exit', () => {
        finished = true;
      });
      try {
        const reference = await new Promise<{ hash: string; pid: number }>((resolve, reject) => {
          child.once('message', (value) => resolve(value as { hash: string; pid: number }));
          child.once('error', reject);
          child.once('exit', (code) => reject(Error(`PRODUCER_EXIT:${code}`)));
        });
        expect(reference.pid === process.pid).toBe(mode === 'worker');
        f.artifacts.close();
        f.store.close();
        await expect(withOfflineMaintenance(f.dataDir, () => {})).rejects.toThrow(
          'DATA_PRODUCER_BUSY',
        );
        expect(readFileSync(join(f.dataDir, 'artifacts', reference.hash), 'utf8')).toBe(
          'pending reference',
        );
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        if (child instanceof Worker) child.postMessage('close');
        else child.kill();
        await exited;
        f.store = new Store(f.dataDir);
        f.artifacts = new ArtifactStore(f.dataDir);
        const plan = planArtifactRetention(f.store, f.artifacts);
        const result = await collectClosedFixture(f, plan.stamp);
        expect(result.artifacts).toBe(1);
        expect(f.artifacts.has(reference.hash)).toBe(false);
      } finally {
        if (!finished) {
          if (child instanceof Worker) await child.terminate();
          else child.kill();
        }
        f.artifacts.close();
        f.store.close();
      }
    },
  );
});
