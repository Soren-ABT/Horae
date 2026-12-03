import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { canonicalJson, TaskSchema } from '../packages/contracts/src/index.js';
import type { UserWorkspace } from '../packages/contracts/src/user-task.js';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { createWorkspaceRevision, executeWorkspaceTool } from '../packages/workspaces/src/index.js';
import { WorkspacePublicationAuthority } from '../packages/kernel/src/workspace-publication-authority.js';

const home = resolve('.cache/workspace-publication-root-identity-tests');
const fixtures: Array<{ directory: string; store: Store; artifacts: ArtifactStore }> = [];
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

afterEach(() => {
  for (const { directory, store, artifacts } of fixtures.splice(0)) {
    artifacts.close();
    store.close();
    const path = relative(home, directory);
    if (!path || path.startsWith('..')) throw Error('UNSAFE_FIXTURE_CLEANUP');
    rmSync(directory, { recursive: true, force: true });
  }
});

function fixture() {
  mkdirSync(home, { recursive: true });
  const directory = mkdtempSync(join(home, 'case-'));
  const root = join(directory, 'approved-parent', 'project');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'old.txt'), 'old');
  const dataDir = join(directory, 'data'),
    store = new Store(dataDir),
    artifacts = new ArtifactStore(dataDir);
  fixtures.push({ directory, store, artifacts });
  const id = 'root-identity-owner',
    epoch = store.claimOwner(id, Date.now(), 60000),
    createdAt = new Date().toISOString();
  const entries = [{ path: 'old.txt', artifactHash: artifacts.put('old').hash, size: 3 }];
  const manifestHash = artifacts.put(
    canonicalJson({
      version: 1,
      kind: 'project-snapshot',
      policyVersion: 'project-readonly-v1',
      createdAt,
      consistency: 'per-file-capture',
      entries,
      totalBytes: 3,
      excludedCount: 0,
      partial: false,
      exclusions: [],
    }),
  ).hash;
  const from = createWorkspaceRevision(
    dataDir,
    'workspace',
    {
      id: 'project',
      label: 'Approved real directory',
      manifestHash,
      createdAt,
      fileCount: 1,
      totalBytes: 3,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    },
    root,
  );
  const result = executeWorkspaceTool(dataDir, from.revisionHash, {
    name: 'workspace.edit',
    arguments: {
      expectedRevisionHash: from.revisionHash,
      edits: [{ op: 'write', path: 'old.txt', expectedHash: hash('old'), content: 'new' }],
    },
  });
  if (result.payload.kind !== 'edit') throw Error('FIXTURE_EDIT_NOT_PREPARED');
  const task = TaskSchema.parse({
    id: 'task',
    title: 'Keep the approved directory identity',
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
    criteria: [{ id: 'criterion', description: 'Preserve source directory', checkerId: 'fixture' }],
    frontier: { summary: '', nextSteps: [], unresolved: [] },
    modelBinding: { provider: 'mock', model: 'fixture', revision: 1 },
    createdAt,
    updatedAt: createdAt,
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
    store.putRecord('task', task.id, task);
    store.putRecord('user-workspace', task.id, workspace);
  });
  return {
    directory,
    dataDir,
    root,
    store,
    workspace,
    from: from.revisionHash,
    to: result.payload.nextRevisionHash,
    authority: new WorkspacePublicationAuthority(store, artifacts, { id, epoch }),
  };
}

it.each(['root', 'ancestor'] as const)(
  'rejects a replaced approved %s even when the redirected tree has the exact expected before bytes',
  (kind) => {
    const f = fixture();
    const redirected = join(f.directory, 'outside-approved-tree');
    const linked = kind === 'root' ? f.root : dirname(f.root);
    const preserved = join(f.directory, 'preserved-original');
    const redirectedRoot = kind === 'root' ? redirected : join(redirected, 'project');
    mkdirSync(redirectedRoot, { recursive: true });
    writeFileSync(join(redirectedRoot, 'old.txt'), 'old');
    renameSync(linked, preserved);
    symlinkSync(redirected, linked, process.platform === 'win32' ? 'junction' : 'dir');
    const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();

    expect(() =>
      f.store.transaction(() => {
        f.authority.publish('task', 'original-edit-command', f.from, f.to);
        f.store.putRecord('user-workspace', 'task', {
          ...f.workspace,
          revisionHash: f.to,
          sequence: 1,
        });
      }),
    ).toThrow('WORKSPACE_PUBLICATION_ROOT_CHANGED');

    expect(readFileSync(join(redirectedRoot, 'old.txt'), 'utf8')).toBe('old');
    const preservedRoot = kind === 'root' ? preserved : join(preserved, 'project');
    expect(readFileSync(join(preservedRoot, 'old.txt'), 'utf8')).toBe('old');
    expect(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all()).toEqual(before);
    const journals = join(f.dataDir, 'workspace-publications');
    expect(existsSync(journals) ? readdirSync(journals) : []).toEqual([]);
  },
);
