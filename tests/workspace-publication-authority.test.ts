import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { canonicalJson, OperationSchema, TaskSchema } from '../packages/contracts/src/index.js';
import type { UserWorkspace } from '../packages/contracts/src/user-task.js';
import {
  ArtifactStore,
  Store,
  restoreBackup,
  withOfflineMaintenance,
} from '../packages/storage/src/index.js';
import { createWorkspaceRevision, executeWorkspaceTool } from '../packages/workspaces/src/index.js';
import { WorkspacePublicationManager } from '../packages/workspaces/src/publication.js';
import { WorkspacePublicationAuthority } from '../packages/kernel/src/workspace-publication-authority.js';

const home = resolve('.cache/workspace-publication-authority-tests');
const directories: string[] = [];
const opened: Array<{ store: Store; artifacts: ArtifactStore }> = [];
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const ownerId = 'publication-fixture-owner';
const loader = `
  const {registerHooks}=await import('node:module');const fs=await import('node:fs');
  registerHooks({resolve(specifier,context,next){
    if(specifier.startsWith('.')&&specifier.endsWith('.js')&&context.parentURL){
      const js=new URL(specifier,context.parentURL),ts=new URL(js.href.slice(0,-3)+'.ts');
      if(!fs.existsSync(js)&&fs.existsSync(ts))return next(ts.href,context);
    }return next(specifier,context);
  }});
`;
afterEach(() => {
  const dataDirs = new Set([
    ...directories.map((directory) => join(directory, 'data')),
    ...opened.map((item) => item.store.dataDir),
  ]);
  for (const item of opened.splice(0)) {
    item.artifacts.close();
    item.store.close();
  }
  for (const dataDir of dataDirs) {
    const manager = new WorkspacePublicationManager(dataDir);
    for (const journal of manager.pending()) {
      if (journal.completion !== null) {
        manager.finish(journal.id, journal.completion);
        continue;
      }
      for (const file of journal.files) {
        const target = join(file.root, file.path);
        if (file.before === null) {
          if (existsSync(target)) rmSync(target);
        } else {
          mkdirSync(resolve(target, '..'), { recursive: true });
          writeFileSync(target, Buffer.from(file.before, 'base64'));
        }
      }
      manager.finish(journal.id, false);
    }
  }
  for (const directory of directories.splice(0)) {
    const rel = relative(home, directory);
    if (!rel || rel.startsWith('..')) throw Error('UNSAFE_FIXTURE_CLEANUP');
    rmSync(directory, { recursive: true, force: true });
  }
});
function fixture() {
  mkdirSync(home, { recursive: true });
  const directory = mkdtempSync(join(home, 'case-'));
  directories.push(directory);
  const dataDir = join(directory, 'data'),
    root = join(directory, 'project');
  mkdirSync(root);
  const store = new Store(dataDir),
    artifacts = new ArtifactStore(dataDir);
  const epoch = store.claimOwner(ownerId, Date.now(), 60000),
    createdAt = new Date().toISOString();
  writeFileSync(join(root, 'old.txt'), 'old');
  writeFileSync(join(root, 'delete.txt'), 'delete');
  const entries = Object.entries({ 'delete.txt': 'delete', 'old.txt': 'old' }).map(
    ([path, text]) => ({
      path,
      ...{ artifactHash: artifacts.put(text).hash, size: Buffer.byteLength(text) },
    }),
  );
  const manifest = {
    version: 1,
    kind: 'project-snapshot',
    policyVersion: 'project-readonly-v1',
    createdAt,
    consistency: 'per-file-capture',
    entries,
    totalBytes: 9,
    excludedCount: 0,
    partial: false,
    exclusions: [],
  };
  const manifestHash = artifacts.put(canonicalJson(manifest)).hash;
  const summary = {
    id: 'project',
    label: 'Real project',
    manifestHash,
    createdAt,
    fileCount: 2,
    totalBytes: 9,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1' as const,
  };
  const from = createWorkspaceRevision(dataDir, 'workspace', summary, root);
  const result = executeWorkspaceTool(dataDir, from.revisionHash, {
    name: 'workspace.edit',
    arguments: {
      expectedRevisionHash: from.revisionHash,
      edits: [
        { op: 'write', path: 'old.txt', expectedHash: sha('old'), content: 'new' },
        { op: 'create', path: 'created.txt', expectedHash: null, content: 'created' },
        { op: 'delete', path: 'delete.txt', expectedHash: sha('delete') },
      ],
    },
  });
  if (result.payload.kind !== 'edit') throw Error(JSON.stringify(result));
  const to = result.payload.nextRevisionHash;
  const task = TaskSchema.parse({
    id: 'task',
    title: 'Publication with unknown debt',
    mode: 'coding',
    revision: 1,
    contractVersion: 1,
    inputVersion: 1,
    ownerEpoch: epoch,
    authorizationVersion: 1,
    allowedCapabilities: ['workspace.edit'],
    status: 'RUNNING',
    stopReason: null,
    budgetLimit: 1000,
    budgetUnit: 'fixture',
    spent: 7,
    criteria: [{ id: 'criterion', description: 'Maintain original debt', checkerId: 'fixture' }],
    frontier: { summary: '', nextSteps: [], unresolved: [] },
    modelBinding: { provider: 'mock', model: 'fixture', revision: 1 },
    createdAt,
    updatedAt: createdAt,
  });
  const unknown = OperationSchema.parse({
    id: 'unknown-effect',
    taskId: 'task',
    attemptId: 'original-attempt',
    ownerEpoch: epoch,
    authorizationVersion: 1,
    inputVersion: 1,
    contractVersion: 1,
    capability: 'workspace.edit',
    resourceKey: 'original-resource',
    reserve: 13,
    actualCost: null,
    status: 'UNKNOWN',
    effectOutcome: 'UNKNOWN',
    arguments: {},
    replayPolicy: 'NEVER',
  });
  const workspace: UserWorkspace = {
    id: 'workspace',
    taskId: 'task',
    baseSnapshotId: 'project',
    baseManifestHash: manifestHash,
    rootPath: root,
    revisionHash: from.revisionHash,
    initialRevisionHash: from.revisionHash,
    sequence: 0,
    state: 'ACTIVE',
    authorizationVersion: 1,
    writtenBytesUsed: 0,
    writtenBytesReserved: 128,
    review: null,
  };
  store.transaction(() => {
    store.putRecord('task', 'task', task);
    store.putRecord('user-workspace', 'task', workspace);
    store.putRecord('operation', unknown.id, unknown);
    store.appendEvent({
      taskId: 'task',
      type: 'PublicationFixtureSeed',
      payload: { operationId: unknown.id, reserve: 13 },
    });
    store.putReceipt('original-command', sha('original'), {
      operationId: unknown.id,
      attemptId: unknown.attemptId,
    });
  });
  const snapshot = {
    task,
    unknown,
    receipt: store.getReceipt('original-command'),
    events: store.events('task'),
  };
  artifacts.close();
  store.close();
  return { directory, dataDir, root, from: from.revisionHash, to, snapshot };
}
function crash(f: ReturnType<typeof fixture>, committed: boolean) {
  const url = (p: string) => JSON.stringify(pathToFileURL(resolve(p)).href);
  const source = `${loader}
    const {Store,ArtifactStore}=await import(${url('packages/storage/src/index.ts')});
    const {WorkspacePublicationAuthority}=await import(${url('packages/kernel/src/workspace-publication-authority.ts')});
    const store=new Store(${JSON.stringify(f.dataDir)}),artifacts=new ArtifactStore(${JSON.stringify(f.dataDir)});
    const owner={id:${JSON.stringify(ownerId)},epoch:store.claimOwner(${JSON.stringify(ownerId)},Date.now(),60000)};
    const authority=new WorkspacePublicationAuthority(store,artifacts,owner);
    if(${committed}){const defer=store.afterTransaction.bind(store);store.afterTransaction=(ok,failed)=>defer(()=>process.kill(process.pid,'SIGKILL'),failed);}
    store.transaction(()=>{
      authority.publish('task','edit-command',${JSON.stringify(f.from)},${JSON.stringify(f.to)});
      const workspace=store.getRecord('user-workspace','task');workspace.revisionHash=${JSON.stringify(f.to)};workspace.sequence=1;store.putRecord('user-workspace','task',workspace);
      store.appendEvent({taskId:'task',type:'WorkspacePublicationAccepted',payload:{commandId:'edit-command'}});
      store.putReceipt('edit-command',${JSON.stringify(sha('edit-command'))},{from:${JSON.stringify(f.from)},to:${JSON.stringify(f.to)}});
      if(!${committed})process.kill(process.pid,'SIGKILL');
    });
  `;
  const result = spawnSync(
    process.execPath,
    ['--no-warnings', '--experimental-transform-types', '--input-type=module', '-e', source],
    { encoding: 'utf8' },
  );
  expect(result.stderr).toBe('');
  expect(result.status).toBe(process.platform === 'win32' ? 1 : null);
  expect(result.signal).toBe(process.platform === 'win32' ? null : 'SIGKILL');
}
function reopen(f: ReturnType<typeof fixture>) {
  const store = new Store(f.dataDir),
    artifacts = new ArtifactStore(f.dataDir);
  opened.push({ store, artifacts });
  // The fixture possesses the exact old lease proof after observing that process exit.
  store.releaseOwner(ownerId, 1);
  const id = 'new-recovery-owner',
    epoch = store.claimOwner(id, Date.now(), 60000);
  return {
    store,
    artifacts,
    authority: new WorkspacePublicationAuthority(store, artifacts, { id, epoch }),
  };
}
for (const committed of [false, true])
  it(`recovers after SIGKILL ${committed ? 'after COMMIT' : 'inside uncommitted transaction'} without releasing UNKNOWN`, async () => {
    const f = fixture();
    crash(f, committed);
    expect(readFileSync(join(f.root, 'old.txt'), 'utf8')).toBe('new');
    expect(readFileSync(join(f.root, 'created.txt'), 'utf8')).toBe('created');
    const { store, authority } = reopen(f);
    expect(store.getRecord<UserWorkspace>('user-workspace', 'task')?.revisionHash).toBe(
      committed ? f.to : f.from,
    );
    await expect(store.backup(join(f.directory, 'blocked-backup'))).rejects.toThrow(
      'WORKSPACE_PUBLICATION_RECOVERY_REQUIRED',
    );
    let entered = false;
    await expect(
      withOfflineMaintenance(f.dataDir, () => {
        entered = true;
      }),
    ).rejects.toThrow('WORKSPACE_PUBLICATION_RECOVERY_REQUIRED');
    expect(entered).toBe(false);
    authority.recover();
    authority.recover();
    expect(readFileSync(join(f.root, 'old.txt'), 'utf8')).toBe(committed ? 'new' : 'old');
    expect(existsSync(join(f.root, 'created.txt'))).toBe(committed);
    expect(existsSync(join(f.root, 'delete.txt'))).toBe(!committed);
    expect(store.getRecord('task', 'task')).toEqual(f.snapshot.task);
    expect(store.getRecord('operation', 'unknown-effect')).toEqual(f.snapshot.unknown);
    expect(store.getReceipt('original-command')).toEqual(f.snapshot.receipt);
    expect(store.events('task').slice(0, f.snapshot.events.length)).toEqual(f.snapshot.events);
    expect(store.events('task')).toHaveLength(f.snapshot.events.length + (committed ? 1 : 0));
    expect(store.getReceipt('edit-command') !== undefined).toBe(committed);
    expect(new WorkspacePublicationManager(f.dataDir).pending()).toEqual([]);
    const marker = store.db
      .prepare("SELECT json FROM metadata WHERE key='workspace-publication-commits'")
      .get() as { json: string } | undefined;
    expect(marker ? JSON.parse(marker.json) : {}).toEqual({});
    await expect(store.backup(join(f.directory, 'settled-backup'))).resolves.toMatchObject({
      artifactCount: expect.any(Number),
    });
  });
it('keeps unknown authoritative binding and external edits blocked without overwriting them', () => {
  const f = fixture();
  crash(f, false);
  const { store, authority } = reopen(f);
  writeFileSync(join(f.root, 'old.txt'), 'human change');
  expect(() => authority.recover()).toThrow('WORKSPACE_PUBLICATION_RECOVERY_REQUIRED');
  expect(readFileSync(join(f.root, 'old.txt'), 'utf8')).toBe('human change');
  expect(store.getRecord('operation', 'unknown-effect')).toEqual(f.snapshot.unknown);
  writeFileSync(join(f.root, 'old.txt'), 'new');
  authority.recover();
  expect(readFileSync(join(f.root, 'old.txt'), 'utf8')).toBe('old');
});
for (const changed of ['revoked', 'authorization', 'workspace', 'root'] as const)
  it(`keeps pending recovery blocked after ${changed} changes`, () => {
    const f = fixture();
    crash(f, false);
    const { store, authority } = reopen(f);
    const workspace = store.getRecord<UserWorkspace>('user-workspace', 'task')!;
    const task = store.getRecord<ReturnType<typeof TaskSchema.parse>>('task', 'task')!;
    if (changed === 'revoked') workspace.state = 'REVOKED';
    if (changed === 'authorization') {
      workspace.authorizationVersion++;
      task.authorizationVersion++;
    }
    if (changed === 'workspace') workspace.id = 'rebound-workspace';
    if (changed === 'root') {
      const root = join(f.directory, 'rebound-root');
      mkdirSync(root);
      writeFileSync(join(root, 'old.txt'), 'current person bytes');
      workspace.rootPath = root;
    }
    store.transaction(() => {
      store.putRecord('user-workspace', 'task', workspace);
      store.putRecord('task', 'task', task);
    });
    const journal = new WorkspacePublicationManager(f.dataDir).pending()[0]!;
    expect(journal.authorityVersion).toBe(1);
    expect(() => authority.recover()).toThrow('WORKSPACE_PUBLICATION_RECOVERY_REQUIRED');
    expect(readFileSync(join(f.root, 'old.txt'), 'utf8')).toBe('new');
    expect(readFileSync(join(f.root, 'created.txt'), 'utf8')).toBe('created');
    if (changed === 'root')
      expect(readFileSync(join(workspace.rootPath!, 'old.txt'), 'utf8')).toBe(
        'current person bytes',
      );
    expect(store.getRecord('operation', 'unknown-effect')).toEqual(f.snapshot.unknown);
  });
it('a restored direct workspace requires explicit root reauthorization before fresh publication', async () => {
  const f = fixture(),
    source = new Store(f.dataDir);
  opened.push({ store: source, artifacts: new ArtifactStore(f.dataDir) });
  const backup = join(f.directory, 'restore-source-backup');
  await source.backup(backup);
  const immutableBackup = readFileSync(join(backup, 'horae.db'));
  const target = join(f.directory, 'restored-data');
  restoreBackup(backup, target);
  const store = new Store(target),
    artifacts = new ArtifactStore(target);
  opened.push({ store, artifacts });
  const owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), 60000) };
  const authority = new WorkspacePublicationAuthority(store, artifacts, owner);
  expect(authority.isRootRevalidationRequired('workspace')).toBe(true);
  expect(() =>
    store.transaction(() => authority.publish('task', 'restored-edit', f.from, f.to)),
  ).toThrow('RESTORED_WORKSPACE_REAUTHORIZATION_REQUIRED');
  expect(new WorkspacePublicationManager(target).pending()).toEqual([]);
  expect(readFileSync(join(f.root, 'old.txt'), 'utf8')).toBe('old');
  expect(existsSync(join(f.root, 'created.txt'))).toBe(false);
  expect(store.getRecord('task', 'task')).toEqual(f.snapshot.task);
  expect(store.getRecord('operation', 'unknown-effect')).toEqual(f.snapshot.unknown);
  expect(store.getReceipt('original-command')).toEqual(f.snapshot.receipt);
  // This is an explicit trusted approval transaction, not restore or startup implicitly following sourceRoot.
  store.transaction(() => authority.reauthorize('workspace'));
  expect(authority.isRootRevalidationRequired('workspace')).toBe(false);
  store.transaction(() => {
    authority.publish('task', 'restored-edit', f.from, f.to);
    const workspace = store.getRecord<UserWorkspace>('user-workspace', 'task')!;
    workspace.revisionHash = f.to;
    workspace.sequence = 1;
    store.putRecord('user-workspace', 'task', workspace);
  });
  expect(readFileSync(join(f.root, 'old.txt'), 'utf8')).toBe('new');
  expect(readFileSync(join(f.root, 'created.txt'), 'utf8')).toBe('created');
  expect(existsSync(join(f.root, 'delete.txt'))).toBe(false);
  expect(store.getRecord('task', 'task')).toEqual(f.snapshot.task);
  expect(store.getRecord('operation', 'unknown-effect')).toEqual(f.snapshot.unknown);
  expect(store.getReceipt('original-command')).toEqual(f.snapshot.receipt);
  expect(source.getRecord<UserWorkspace>('user-workspace', 'task')?.revisionHash).toBe(f.from);
  expect(readFileSync(join(backup, 'horae.db'))).toEqual(immutableBackup);
});
