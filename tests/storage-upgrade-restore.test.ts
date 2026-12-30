import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ArtifactStore,
  openStore,
  CURRENT_SCHEMA_VERSION,
  type Store,
} from '../packages/storage/src/index.js';
import { restoreBackup, verifyBackup } from '../packages/storage/src/backup-restore.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { NetOperationAuthority } from '../packages/kernel/src/net-operations.js';
import { branchFixture } from './helpers/backend-branches.js';
import { loadSchema1, type LegacyStore } from './fixtures/storage-upgrade-schema1.js';

const directories: string[] = [];
const stores: Array<Pick<Store, 'close'>> = [];
const branches: ReturnType<typeof branchFixture>[] = [];
function temporary(): string {
  const directory = mkdtempSync(join(tmpdir(), 'horae-upgrade-restore-'));
  directories.push(directory);
  return directory;
}
function current(directory = temporary()): Store {
  const store = openStore(directory);
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const fixture of branches.splice(0)) fixture.close();
  for (const directory of directories.splice(0)) {
    const target = resolve(directory);
    if (
      dirname(target) !== resolve(tmpdir()) ||
      !basename(target).startsWith('horae-upgrade-restore-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function authoritative(store: Pick<Store, 'db'>) {
  return {
    records: store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    receipts: store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    events: store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
  };
}
function seedLegacy(store: LegacyStore, artifacts: Pick<ArtifactStore, 'put'>) {
  const evidence = artifacts.put('frozen schema1 storage-level evidence');
  store.transaction(() => {
    store.putRecord('task', 'historical-task', {
      id: 'historical-task',
      title: 'Historical task',
      status: 'READY',
      revision: 3,
      createdAt: '2026-11-01T00:00:00Z',
      budgetSpent: 7,
      artifactHash: evidence.hash,
    });
    store.putRecord('user-root', 'historical-task', { taskId: 'historical-task' });
    store.putRecord('navigation-preferences', 'current', { workspaceEdits: false });
    store.putRecord('historical-fixture-operation', 'pending-operation', {
      operationId: 'pending-operation',
      state: 'UNKNOWN',
      evidenceHash: evidence.hash,
    });
    store.putReceipt('historical-command', 'original-command-hash', { revision: 3 });
    store.appendEvent({ taskId: 'historical-task', type: 'FIXTURE_EVIDENCE', payload: evidence });
  });
  return evidence;
}
async function backupFixture() {
  const writer = current();
  const evidence = new ArtifactStore(writer.dataDir).put('verified backup artifact');
  writer.putRecord('fixture', 'record', { artifactHash: evidence.hash });
  const directory = join(temporary(), 'backup');
  await writer.backup(directory);
  return { writer, directory, evidence };
}

describe.skipIf(process.env.HORAE_TEST_INPUTS === 'checkout')(
  'historical implementation provenance and upgrade',
  () => {
    it('rebuilds captured schema1, upgrades without authority rewrites and repeats safely', async () => {
      const legacy = await loadSchema1(temporary());
      const directory = temporary();
      const old = new legacy.Store(directory);
      stores.push(old);
      const evidence = seedLegacy(old, new legacy.ArtifactStore(directory));
      expect(old.db.pragma('user_version', { simple: true })).toBe(1);
      const before = authoritative(old);
      const backup = join(temporary(), 'pre-upgrade');
      await old.backup(backup);
      old.close();
      const upgraded = current(directory);
      expect(upgraded.db.pragma('user_version', { simple: true })).toBe(7);
      expect(authoritative(upgraded)).toEqual(before);
      expect(new ArtifactStore(directory).read(evidence.hash).toString()).toContain('schema1');
      expect(
        upgraded.db.prepare('SELECT total FROM desktop_conversation_totals WHERE archived=0').get(),
      ).toEqual({ total: 1 });
      upgraded.close();
      expect(authoritative(current(directory))).toEqual(before);
      expect(() => new legacy.Store(directory)).toThrow('UNSUPPORTED_SCHEMA: 7');

      // A downgrade uses the untouched pre-upgrade copy and its old implementation.
      const rollback = join(temporary(), 'legacy-data');
      cpSync(backup, rollback, { recursive: true });
      const rolledBack = new legacy.Store(rollback);
      stores.push(rolledBack);
      expect(authoritative(rolledBack)).toEqual(before);
      expect(new legacy.ArtifactStore(rollback).read(evidence.hash).toString()).toContain(
        'schema1',
      );

      const restored = join(temporary(), 'current-data');
      expect(restoreBackup(backup, restored).schemaVersion).toBe(7);
      const live = current(restored);
      expect(authoritative(live)).toEqual(before);
      live.transaction(() => {
        live.putRecord('fixture', 'continued', { previous: 'historical-command' });
        live.putReceipt('continued-command', 'next-hash', { ok: true });
        live.appendEvent({ taskId: 'historical-task', type: 'CONTINUED', payload: {} });
      });
      expect(live.getReceipt('historical-command')?.hash).toBe('original-command-hash');
      expect(live.events('historical-task')).toHaveLength(2);
      expect(verifyBackup(backup).schemaVersion).toBe(1);
    });

    it('rolls back a real schema1 migration interruption and retries the same data', async () => {
      const legacy = await loadSchema1(temporary());
      const directory = temporary();
      const old = new legacy.Store(directory);
      stores.push(old);
      seedLegacy(old, new legacy.ArtifactStore(directory));
      const before = authoritative(old);
      old.db.exec(`CREATE TRIGGER fixture_interrupt BEFORE INSERT ON metadata
      WHEN NEW.key='desktop-read-model-version' BEGIN SELECT RAISE(ABORT,'fixture migration interruption'); END;`);
      old.close();
      expect(() => openStore(directory)).toThrow('fixture migration interruption');
      const raw = new Database(join(directory, 'horae.db'));
      expect(raw.pragma('user_version', { simple: true })).toBe(1);
      expect(authoritative({ db: raw })).toEqual(before);
      expect(
        raw.prepare("SELECT name FROM sqlite_master WHERE name='desktop_conversations'").get(),
      ).toBeUndefined();
      raw.exec('DROP TRIGGER fixture_interrupt');
      raw.close();
      expect(authoritative(current(directory))).toEqual(before);
    });
  },
);

describe('verified offline restore', () => {
  it('requires fresh authorization for companion devices, gateways and named locations on a restored profile', async () => {
    const source = current();
    source.putRecord('companion-ticket', 'open', { id: 'open', state: 'OPEN' });
    source.putRecord('companion-device', 'phone', { id: 'phone', revokedAt: null });
    source.putRecord('companion-lease', 'task', {
      taskId: 'task',
      deviceId: 'phone',
      epoch: 3,
      changedAt: 0,
    });
    source.putRecord('gateway-route', 'callback', { id: 'callback', active: true, revision: 4 });
    source.putRecord('gateway-receipt', 'job', {
      id: 'job',
      routeId: 'callback',
      state: 'DELIVERED',
      externalId: 'confirmed',
    });
    source.putRecord('execution-location', 'work', { id: 'work', active: true, revision: 7 });
    const backup = join(temporary(), 'backup');
    const target = join(temporary(), 'restored');
    await source.backup(backup);
    restoreBackup(backup, target);
    const restored = current(target);
    expect(restored.getRecord('companion-ticket', 'open')).toMatchObject({ state: 'REVOKED' });
    expect(restored.getRecord('companion-device', 'phone')).toMatchObject({
      revokedAt: expect.any(Number),
    });
    expect(restored.getRecord('companion-lease', 'task')).toMatchObject({
      deviceId: null,
      epoch: 4,
    });
    expect(restored.getRecord('gateway-route', 'callback')).toMatchObject({
      active: false,
      revision: 5,
    });
    expect(restored.getRecord('gateway-receipt', 'job')).toMatchObject({
      state: 'DELIVERED',
      externalId: 'confirmed',
    });
    expect(restored.getRecord('execution-location', 'work')).toMatchObject({
      active: false,
      revision: 7,
    });
    expect(source.getRecord('gateway-route', 'callback')).toMatchObject({
      active: true,
      revision: 4,
    });
  });

  it.each(['missing', 'invalid', 'modified-database'] as const)(
    'rejects format2 %s persisted database checksum evidence before publication',
    async (fault) => {
      const fixture = await backupFixture();
      const manifestPath = join(fixture.directory, 'backup-manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      expect(manifest.format).toBe(2);
      if (fault === 'missing') delete manifest.databaseSha256;
      if (fault === 'invalid') manifest.databaseSha256 = 'not-a-sha256';
      writeFileSync(manifestPath, JSON.stringify(manifest));
      if (fault === 'modified-database') {
        const raw = new Database(join(fixture.directory, 'horae.db'));
        // Trusted fault injection intentionally writes behind the current Store API.
        raw.function('horae_writer_version', () => CURRENT_SCHEMA_VERSION);
        raw.prepare('INSERT INTO metadata(key,json) VALUES(?,?)').run('fixture-tamper', '{}');
        raw.close();
      }
      const target = join(temporary(), 'live');
      expect(() => restoreBackup(fixture.directory, target)).toThrow(
        fault === 'modified-database'
          ? 'BACKUP_DATABASE_HASH_MISMATCH'
          : 'INVALID_BACKUP_DATABASE_HASH',
      );
      expect(existsSync(target)).toBe(false);
    },
  );

  it('leaves the offline backup unchanged and preserves an unexpired writer lease', async () => {
    const writer = current();
    const now = Date.now();
    const epoch = writer.claimOwner('previous-process', now, 60_000);
    const backup = join(temporary(), 'backup');
    await writer.backup(backup);
    const files = readdirSync(backup);
    const bytes = readFileSync(join(backup, 'horae.db'));
    const checked = verifyBackup(backup);
    expect(verifyBackup(backup).databaseHash).toBe(checked.databaseHash);
    expect(readdirSync(backup)).toEqual(files);
    expect(readFileSync(join(backup, 'horae.db'))).toEqual(bytes);
    const target = join(temporary(), 'live');
    restoreBackup(backup, target);
    const restored = current(target);
    expect(() => restored.claimOwner('new-process', now + 1, 60_000)).toThrow('OWNER_BUSY');
    expect(restored.claimOwner('new-process', now + 60_000, 60_000)).toBe(epoch + 1);
  });

  it('preserves RELEASED identity, confirmed receipts, budget and evidence across backup/recovery', async () => {
    const fixture = branchFixture();
    branches.push(fixture);
    fixture.engine.userEnableNetwork({
      taskId: fixture.taskId,
      expectedRevision: fixture.engine.view(fixture.taskId).task.revision,
      domains: ['public.example.test'],
    });
    const authority = new NetOperationAuthority(fixture.store, fixture.artifacts, fixture.owner);
    const input = {
      taskId: fixture.taskId,
      operationId: 'restored-network',
      url: 'https://public.example.test/a',
    };
    const attempt = authority.prepare(input).attempt!;
    authority.release({ id: attempt.id, token: randomUUID() });
    const evidence = fixture.artifacts.put('already confirmed evidence');
    fixture.store.transaction(() => {
      fixture.store.putReceipt('confirmed-command', 'stable-hash', { artifactHash: evidence.hash });
      fixture.store.appendEvent({ taskId: fixture.taskId, type: 'CONFIRMED', payload: evidence });
    });
    fixture.store.releaseOwner(fixture.owner.id, fixture.owner.epoch);
    const before = authoritative(fixture.store);
    const backup = join(temporary(), 'backup');
    await fixture.store.backup(backup);
    const target = join(temporary(), 'restored');
    restoreBackup(backup, target);
    expect(existsSync(join(target, 'backup-manifest.json'))).toBe(false);
    const restored = current(target);
    expect(authoritative(restored)).toEqual(before);
    const artifacts = new ArtifactStore(target);
    expect(artifacts.read(evidence.hash).toString()).toBe('already confirmed evidence');
    const id = randomUUID();
    const owner = { id, epoch: restored.claimOwner(id, Date.now(), 60_000) };
    const recovered = new NetOperationAuthority(restored, artifacts, owner);
    recovered.recover();
    expect(recovered.inspect({ id: attempt.id })).toMatchObject({
      id: attempt.id,
      state: 'UNKNOWN',
      reason: 'PROCESS_RESTART',
    });
    expect(recovered.prepare(input).attempt).toMatchObject({ id: attempt.id, state: 'UNKNOWN' });
    expect(recovered.release({ id: attempt.id, token: randomUUID() }).released).toBe(false);
    expect(restored.getRecord('task', fixture.taskId)).toEqual(
      fixture.store.getRecord('task', fixture.taskId),
    );
    expect(restored.getReceipt('confirmed-command')).toEqual(
      fixture.store.getReceipt('confirmed-command'),
    );
    const engine = new Engine(restored, artifacts, owner);
    const task = engine.view(fixture.taskId).task;
    engine.command({
      id: 'continue-after-restore',
      protocolVersion: 1,
      type: 'task.cancel',
      payload: { taskId: task.id, expectedRevision: task.revision, ownerEpoch: task.ownerEpoch },
    });
    expect(engine.view(task.id).task.status).toBe('CANCELLED');
    expect(verifyBackup(backup).schemaVersion).toBe(7);
  });

  it('rejects an interrupted backup before creating a destination', async () => {
    const fixture = await backupFixture();
    rmSync(join(fixture.directory, 'backup-manifest.json'));
    const target = join(temporary(), 'restored');
    expect(() => restoreBackup(fixture.directory, target)).toThrow('BACKUP_INCOMPLETE');
    expect(existsSync(target)).toBe(false);
  });

  it('rejects invalid completion metadata, active sidecars and a damaged database', async () => {
    const fixture = await backupFixture();
    const manifestPath = join(fixture.directory, 'backup-manifest.json');
    const original = readFileSync(manifestPath, 'utf8');
    const manifest = JSON.parse(original);
    manifest.createdAt = 'not a timestamp';
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(() => verifyBackup(fixture.directory)).toThrow('INVALID_BACKUP_MANIFEST');
    writeFileSync(manifestPath, original);
    const sidecar = join(fixture.directory, 'horae.db-wal');
    writeFileSync(sidecar, 'unfinished transaction');
    expect(() => verifyBackup(fixture.directory)).toThrow('BACKUP_NOT_OFFLINE');
    rmSync(sidecar);
    writeFileSync(join(fixture.directory, 'horae.db'), 'damaged SQLite file');
    expect(() => verifyBackup(fixture.directory)).toThrow();
  });

  it.each(['duplicate', 'size', 'schema', 'missing', 'extra', 'corrupt'] as const)(
    'rejects %s backup content and keeps the original database intact',
    async (fault) => {
      const fixture = await backupFixture();
      const manifestPath = join(fixture.directory, 'backup-manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (fault === 'duplicate') manifest.artifacts.push(manifest.artifacts[0]);
      if (fault === 'size') manifest.artifacts[0].size += 1;
      if (fault === 'schema') manifest.schemaVersion += 1;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const artifact = join(fixture.directory, 'artifacts', fixture.evidence.hash);
      if (fault === 'missing') rmSync(artifact);
      if (fault === 'extra')
        writeFileSync(join(fixture.directory, 'artifacts', '0'.repeat(64)), 'extra');
      if (fault === 'corrupt') writeFileSync(artifact, 'modified');
      const target = join(temporary(), 'restored');
      expect(() => restoreBackup(fixture.directory, target)).toThrow();
      expect(existsSync(target)).toBe(false);
      expect(fixture.writer.getRecord('fixture', 'record')).toEqual({
        artifactHash: fixture.evidence.hash,
      });
    },
  );

  it('refuses source-contained/existing destinations and never overwrites their contents', async () => {
    const fixture = await backupFixture();
    expect(() => restoreBackup(fixture.directory, join(fixture.directory, 'live'))).toThrow(
      'RESTORE_DESTINATION_INSIDE_BACKUP',
    );
    const target = temporary();
    writeFileSync(join(target, 'keep.txt'), 'existing data');
    expect(() => restoreBackup(fixture.directory, target)).toThrow('RESTORE_DESTINATION_EXISTS');
    expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('existing data');
    expect(readdirSync(target)).toEqual(['keep.txt']);
  });

  it('rejects linked artifact directories without traversing or changing their target', async () => {
    const fixture = await backupFixture();
    const original = join(fixture.directory, 'artifacts');
    const external = temporary();
    cpSync(original, external, { recursive: true });
    rmSync(original, { recursive: true });
    symlinkSync(external, original, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => verifyBackup(fixture.directory)).toThrow('UNSAFE_BACKUP_DIRECTORY');
    expect(readFileSync(join(external, fixture.evidence.hash), 'utf8')).toBe(
      'verified backup artifact',
    );
  });

  it('does not publish unsupported schemas or stale staging files as a live restore', async () => {
    const fixture = await backupFixture();
    const raw = new Database(join(fixture.directory, 'horae.db'));
    raw.pragma('user_version = 99');
    raw.close();
    const manifestPath = join(fixture.directory, 'backup-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.schemaVersion = 99;
    manifest.databaseSha256 = createHash('sha256')
      .update(readFileSync(join(fixture.directory, 'horae.db')))
      .digest('hex');
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const parent = temporary();
    const abandoned = join(parent, '.horae-restore-abandoned');
    mkdirSync(abandoned);
    writeFileSync(join(abandoned, 'partial.db'), 'interrupted earlier attempt');
    expect(() => restoreBackup(fixture.directory, join(parent, 'live'))).toThrow(
      'UNSUPPORTED_SCHEMA: 99',
    );
    expect(readdirSync(parent)).toEqual(['.horae-restore-abandoned']);
    expect(verifyBackup(fixture.directory).schemaVersion).toBe(99);
  });
});
