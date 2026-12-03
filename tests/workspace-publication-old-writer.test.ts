import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { UserWorkspace } from '../packages/contracts/src/user-task.js';
import type { Engine } from '../packages/kernel/src/engine.js';
import { Store } from '../packages/storage/src/index.js';
import type * as WorkspaceApplication from '../packages/workspaces/src/index.js';
import {
  compatibilityAuthority,
  createCompatibilityApplicationData,
} from './fixtures/compatibility-application-data.js';
import type { CompatibilityApplication } from './fixtures/compatibility-application.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});
async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-publication-old-writer-'));
  cleanup.push(() => {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-publication-old-writer-')
    )
      throw Error('UNSAFE_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const frozen = resolve(
    'research/lifecycle-architecture-audit-20261110/l5-model-serving-build/dist/packages',
  );
  const module = async (name: string) =>
    import(/* @vite-ignore */ pathToFileURL(join(frozen, name)).href);
  const application = {
    ...(await module('storage/src/index.js')),
    ...(await module('kernel/src/engine.js')),
  } as CompatibilityApplication;
  const workspaces = (await module('workspaces/src/index.js')) as typeof WorkspaceApplication;
  const previous = createCompatibilityApplicationData(application, join(directory, 'data'));
  cleanup.push(() => previous.close());
  // Type-only current interface: all executed methods belong to the archived schema6 application.
  const engine = previous.engine as Engine;
  const taskId = previous.completed.taskId;
  expect(previous.store.db.pragma('user_version', { simple: true })).toBe(6);
  const sourceRoot = join(directory, 'project');
  mkdirSync(sourceRoot);
  const content = 'original project bytes\n',
    edited = 'published by the schema6 application\n';
  writeFileSync(join(sourceRoot, 'facts.txt'), content);
  const file = previous.artifacts.put(content),
    createdAt = new Date().toISOString();
  const manifest = previous.artifacts.put(
    canonicalJson({
      version: 1,
      kind: 'project-snapshot',
      policyVersion: 'project-readonly-v1',
      createdAt,
      consistency: 'per-file-capture',
      entries: [{ path: 'facts.txt', artifactHash: file.hash, size: file.size }],
      totalBytes: file.size,
      excludedCount: 0,
      partial: false,
      exclusions: [],
    }),
  );
  engine.projectRegister({
    id: 'direct-project',
    label: 'Frozen writer direct directory',
    manifestHash: manifest.hash,
    createdAt,
    fileCount: 1,
    totalBytes: file.size,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1',
  });
  // Trusted import linkage; real file bytes and all revision operations use the frozen implementation.
  previous.store.putRecord('project-source', 'direct-project', { sourceRoot });
  engine.userBindProject({
    taskId,
    expectedRevision: engine.view(taskId).task.revision,
    snapshotId: 'direct-project',
  });
  engine.userEnableWorkspace({ taskId, expectedRevision: engine.view(taskId).task.revision });
  const permission = engine.userPermissionGet({ taskId });
  engine.userSetPermission({
    taskId,
    expectedRevision: permission.revision,
    mode: 'full',
    confirmed: true,
  });
  const head = previous.store.getRecord<UserWorkspace>('user-workspace', taskId)!;
  const baseHash = head.revisionHash;
  expect(workspaces.loadWorkspaceRevision(join(directory, 'data'), baseHash).sourceRoot).toBe(
    sourceRoot,
  );
  const result = workspaces.executeWorkspaceTool(join(directory, 'data'), baseHash, {
    name: 'workspace.edit',
    arguments: {
      expectedRevisionHash: baseHash,
      edits: [{ op: 'write', path: 'facts.txt', expectedHash: file.hash, content: edited }],
    },
  });
  expect(result.status).toBe('OK');
  if (result.status !== 'OK' || result.payload.kind !== 'edit') throw Error('EDIT_NOT_PRODUCED');
  const editedHash = result.payload.nextRevisionHash;
  workspaces.materializeWorkspaceRevision(join(directory, 'data'), baseHash, editedHash);
  const revision = workspaces.loadWorkspaceRevision(join(directory, 'data'), editedHash);
  previous.store.putRecord('workspace-revision', editedHash, {
    taskId,
    workspaceId: head.id,
    revisionHash: editedHash,
  });
  previous.store.putRecord('user-workspace', taskId, {
    ...head,
    revisionHash: editedHash,
    sequence: revision.sequence,
  });
  const revert = (target: string) =>
    engine.userRevertChangeSet({
      taskId,
      expectedRevision: engine.view(taskId).task.revision,
      expectedHead: previous.store.getRecord<UserWorkspace>('user-workspace', taskId)!.revisionHash,
      revisionHash: target,
      reason: 'Actual frozen writer public filesystem transition',
    });
  revert(baseHash);
  expect(readFileSync(join(sourceRoot, 'facts.txt'), 'utf8')).toBe(content);
  revert(editedHash);
  expect(readFileSync(join(sourceRoot, 'facts.txt'), 'utf8')).toBe(edited);
  return {
    previous,
    engine,
    directory,
    sourceRoot,
    taskId,
    baseHash,
    editedHash,
    revert,
    content,
    edited,
  };
}
function snapshot(e: Awaited<ReturnType<typeof fixture>>, store = e.previous.store) {
  return {
    ...compatibilityAuthority(store),
    metadata: store.db.prepare('SELECT * FROM metadata ORDER BY key').all(),
    schema: store.db.prepare('SELECT name,type,sql FROM sqlite_master ORDER BY name').all(),
    version: store.db.pragma('user_version', { simple: true }),
    disk: readFileSync(join(e.sourceRoot, 'facts.txt'), 'utf8'),
    paths: readdirSync(e.sourceRoot).sort(),
  };
}
describe('real schema6 filesystem writer and schema7 upgrade fencing', () => {
  it('refuses migration under a live old owner without taking its lease or changing DB/disk', async () => {
    const e = await fixture();
    const before = snapshot(e);
    expect(() => new Store(join(e.directory, 'data'))).toThrow('UPGRADE_REQUIRES_OWNER_SHUTDOWN');
    expect(snapshot(e)).toEqual(before);
    e.revert(e.baseHash);
    expect(readFileSync(join(e.sourceRoot, 'facts.txt'), 'utf8')).toBe(e.content);
    e.revert(e.editedHash);
    expect(readFileSync(join(e.sourceRoot, 'facts.txt'), 'utf8')).toBe(e.edited);
  });
  it.each(['released', 'expired'] as const)(
    'upgrades after %s lease and blocks old public revert before filesystem publication',
    async (lease) => {
      const e = await fixture();
      if (lease === 'released') e.previous.releaseOwner();
      else {
        // Public frozen lease API with an injected past clock, rather than editing owner metadata.
        expect(e.previous.store.claimOwner(e.previous.owner.id, Date.now() - 120000, 60000)).toBe(
          e.previous.owner.epoch,
        );
      }
      const current = new Store(join(e.directory, 'data'));
      cleanup.push(() => current.close());
      expect(current.db.pragma('user_version', { simple: true })).toBe(7);
      const before = snapshot(e, current);
      expect(() => e.revert(e.baseHash)).toThrow('STALE_OWNER');
      expect(snapshot(e, current)).toEqual(before);
      expect(() => e.previous.store.putRecord('fixture', randomUUID(), { old: true })).toThrow(
        'UNSUPPORTED_WRITER_VERSION',
      );
      expect(snapshot(e, current)).toEqual(before);
    },
  );
});
