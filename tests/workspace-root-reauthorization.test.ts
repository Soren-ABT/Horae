import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { UserToolReceiptSchema, type UserWorkspace } from '../packages/contracts/src/user-task.js';
import { loadWorkspaceRevision } from '../packages/workspaces/src/index.js';
import {
  prepareReleasedTool,
  type ReleasedToolClient,
} from '../packages/kernel/src/released-tool.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((fixture) => fixture.close()));

function setup() {
  const e = branchFixture(2000);
  fixtures.push(e);
  const sourceRoot = join(e.directory, 'project'),
    extraRoot = join(e.directory, 'extra');
  mkdirSync(sourceRoot);
  mkdirSync(extraRoot);
  writeFileSync(join(sourceRoot, 'facts.txt'), 'Primary project stays unchanged.\n');
  writeFileSync(join(extraRoot, 'notes.txt'), 'Authorized additional root.\n');
  const file = e.artifacts.put(readFileSync(join(sourceRoot, 'facts.txt')));
  const createdAt = new Date().toISOString();
  const manifest = e.artifacts.put(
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
  e.engine.projectRegister({
    id: 'reauthorization-source',
    label: 'Actual project root',
    manifestHash: manifest.hash,
    createdAt,
    fileCount: 1,
    totalBytes: file.size,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1',
  });
  // Trusted import source linkage, matching project import; files and API transitions are real.
  e.store.putRecord('project-source', 'reauthorization-source', { sourceRoot });
  e.engine.userBindProject({
    taskId: e.taskId,
    expectedRevision: e.current().view.task.revision,
    snapshotId: 'reauthorization-source',
  });
  e.engine.userEnableWorkspace({
    taskId: e.taskId,
    expectedRevision: e.current().view.task.revision,
  });
  e.engine.userAddWorkspaceRoot({
    taskId: e.taskId,
    expectedRevision: e.current().view.task.revision,
    path: extraRoot,
  });
  const initial = e.current().workspace!;
  expect(initial.roots).toEqual([{ alias: 'root-1', path: realpathSync.native(extraRoot) }]);
  e.engine.userRevokeWorkspace({
    taskId: e.taskId,
    expectedRevision: e.current().view.task.revision,
    expectedAuthorizationVersion: e.current().view.task.authorizationVersion,
    workspaceId: initial.id,
  });
  e.engine.userEnableWorkspace({
    taskId: e.taskId,
    expectedRevision: e.current().view.task.revision,
  });
  const permission = e.engine.userPermissionGet({ taskId: e.taskId });
  e.engine.userSetPermission({
    taskId: e.taskId,
    expectedRevision: permission.revision,
    mode: 'full',
    confirmed: true,
  });
  return { e, sourceRoot, extraRoot };
}

it('retains explicitly added roots after revoke/re-enable and publishes a legitimate edit in that root', async () => {
  const { e, sourceRoot, extraRoot } = setup();
  const head = e.store.getRecord<UserWorkspace>('user-workspace', e.taskId)!;
  const revision = loadWorkspaceRevision(e.directory, head.revisionHash);
  expect(revision.roots).toEqual([{ alias: 'root-1', path: realpathSync.native(extraRoot) }]);
  const nextText = 'Edited after explicit workspace reauthorization.\n';
  e.start(e.taskId, 2);
  e.settle(e.issue(), {
    ...proposal('tool'),
    tool: {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: head.revisionHash,
        edits: [
          {
            op: 'write',
            path: 'root-1/notes.txt',
            expectedHash: createHash('sha256')
              .update('Authorized additional root.\n')
              .digest('hex'),
            content: nextText,
          },
        ],
      },
    },
  });
  const issued = e.release();
  expect(issued.released).toBe(true);
  const descriptor = issued.descriptor!;
  if (!('summary' in descriptor) || !descriptor.workspace)
    throw Error('WORKSPACE_DESCRIPTOR_REQUIRED');
  const client: ReleasedToolClient = {
    putArtifact: async (text) => e.artifacts.put(text),
    view: async (id) => e.engine.view(id),
    request: async () => {
      throw Error('EXECUTOR_HAS_NO_AUTHORITY');
    },
  };
  const work = await prepareReleasedTool(client, e.directory, issued);
  const result = e.artifacts.put(canonicalJson(work.result));
  const receipt = e.artifacts.put(
    canonicalJson(
      UserToolReceiptSchema.parse({
        version: 1,
        requestId: descriptor.requestId,
        attemptId: descriptor.attemptId,
        argsHash: descriptor.argsHash,
        snapshotId: descriptor.summary.id,
        manifestHash: descriptor.summary.manifestHash,
        resultArtifactHash: result.hash,
        executorVersion: 'workspace-v1',
        workspaceId: descriptor.workspace.id,
        revisionHash: descriptor.workspace.revisionHash,
      }),
    ),
  );
  e.engine.userToolResult({
    id: 'reauthorized-root-edit',
    taskId: e.taskId,
    ownerEpoch: e.current().view.task.ownerEpoch,
    requestId: issued.request!.id,
    receiptArtifactHash: receipt.hash,
  });
  expect(readFileSync(join(extraRoot, 'notes.txt'), 'utf8')).toBe(nextText);
  expect(readFileSync(join(sourceRoot, 'facts.txt'), 'utf8')).toBe(
    'Primary project stays unchanged.\n',
  );
  expect(e.current().workspace!.roots).toEqual(revision.roots);
});
