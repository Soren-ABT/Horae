import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { ClusterAction, ClusterNextResult } from '../packages/contracts/src/cluster.js';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import { getWorkspaceChanges, loadWorkspaceRevision } from '../packages/workspaces/src/index.js';
import { branchFixture } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  fixtures.splice(0).forEach((fixture) => fixture.close());
});

function fixture() {
  const f = branchFixture(2000);
  fixtures.push(f);
  const sourceRoot = join(f.directory, 'project');
  mkdirSync(join(sourceRoot, 'src'), { recursive: true });
  const source = { 'src/base.ts': 'export const value = 1;\n', 'src/remove.ts': 'remove me\n' };
  const entries = Object.entries(source).map(([path, text]) => {
    writeFileSync(join(sourceRoot, path), text);
    const artifact = f.artifacts.put(text);
    return { path, artifactHash: artifact.hash, size: artifact.size };
  });
  const createdAt = new Date().toISOString(),
    totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0),
    manifest = f.artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'project-snapshot',
        policyVersion: 'project-readonly-v1',
        createdAt,
        consistency: 'per-file-capture',
        entries,
        totalBytes,
        excludedCount: 0,
        partial: false,
        exclusions: [],
      }),
    );
  f.engine.projectRegister({
    id: 'direct-project',
    label: 'Real direct project fixture',
    manifestHash: manifest.hash,
    createdAt,
    fileCount: entries.length,
    totalBytes,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1',
  });
  // Trusted actor fixture metadata: identical source linkage to project import; real bytes are above.
  f.store.putRecord('project-source', 'direct-project', { sourceRoot });
  f.engine.userBindProject({
    taskId: f.taskId,
    expectedRevision: f.current().view.task.revision,
    snapshotId: 'direct-project',
  });
  f.engine.userEnableWorkspace({
    taskId: f.taskId,
    expectedRevision: f.current().view.task.revision,
  });
  const root = f.current().root;
  f.engine.userClusterConfigure({
    taskId: f.taskId,
    expectedRevision: f.current().view.task.revision,
    strategy: 'ULTRA',
    roles: [
      {
        id: 'worker',
        label: 'Private edit worker',
        model: {
          connectionId: root.modelBinding.connectionId,
          connectionRevision: root.modelBinding.connectionRevision,
          priceProfile: root.priceProfile,
          maxOutputTokens: root.maxOutputTokens,
        },
        allowedTools: ['workspace.read', 'workspace.edit'],
        writePaths: ['src'],
        canSpawn: false,
      },
    ],
    maxActive: 2,
    maxDepth: 1,
    maxTurnsPerScope: 4,
    reason: 'Direct root publication boundary',
  });
  f.start(f.taskId, 8);
  const query = () => f.engine.userCluster({ taskId: f.taskId });
  const actionInput = (action: ClusterAction, id = randomUUID()) => ({
    id,
    taskId: f.taskId,
    planId: query().plan!.id,
    ownerEpoch: f.current().view.task.ownerEpoch,
    scopeId: 'root',
    scopeEpoch: query().plan!.revision,
    action,
  });
  f.engine.userClusterAction(
    actionInput({
      kind: 'spawn',
      scopeId: 'writer',
      roleId: 'worker',
      dependencies: [],
      packet: {
        goal: 'Edit only the delegated private revision.',
        criterionIds: root.acceptanceCriteria.map((criterion) => criterion.id),
        acceptance: ['Root must explicitly include the exact candidate.'],
        facts: [],
        obligations: [],
        artifactHashes: [],
      },
    }),
  );
  const next = () =>
    f.engine.clusterNext({
      id: randomUUID(),
      taskId: f.taskId,
      planId: query().plan!.id,
      ownerEpoch: f.current().view.task.ownerEpoch,
      scopeId: 'writer',
      scopeEpoch: query().scopes[0]!.epoch,
    });
  const settle = (turn: ClusterNextResult, proposal: WorkProposal) => {
    const execution = turn.execution!,
      candidate = f.artifacts.put(canonicalJson(proposal)),
      stream = f.artifacts.put('Offline scope model result');
    f.engine.modelRelease({
      id: randomUUID(),
      taskId: f.taskId,
      ownerEpoch: f.current().view.task.ownerEpoch,
      operationId: execution.operationId,
    });
    f.engine.modelResult(
      {
        id: randomUUID(),
        taskId: f.taskId,
        ownerEpoch: f.current().view.task.ownerEpoch,
        operationId: execution.operationId,
        streamArtifactHash: stream.hash,
        candidateArtifactHash: candidate.hash,
      },
      {
        reason: 'complete',
        terminal: true,
        hasErrors: false,
        candidateArtifactHash: candidate.hash,
        responseArtifactHash: candidate.hash,
        streamArtifactHash: stream.hash,
        billing: {
          status: 'KNOWN',
          costMicroUsd: 10,
          source: 'reported-usage-price-estimate',
          profileHash: estimateReservation(execution.priceProfile).profileHash,
          unit: 'microUSD',
          tokens: {
            input: '1',
            output: '1',
            cachedInput: '0',
            cacheWriteShort: '0',
            cacheWriteLong: '0',
          },
          exceedsDeclaredTokenCeiling: false,
        },
      },
    );
    f.engine.clusterObserve({ taskId: f.taskId, operationId: execution.operationId });
    return candidate.hash;
  };
  const original = f.current().workspace!,
    baseHash = original.revisionHash;
  const proposal = {
    version: 1 as const,
    kind: 'candidate' as const,
    message: 'Scoped edits await explicit root inclusion.',
    frontier: { summary: 'Local result', nextSteps: [], unresolved: [] },
  };
  settle(next(), {
    ...proposal,
    kind: 'tool',
    tool: {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: baseHash,
        edits: [
          {
            op: 'create',
            path: 'src/added.ts',
            expectedHash: null,
            content: 'export const added = 2;\n',
          },
          {
            op: 'write',
            path: 'src/base.ts',
            expectedHash: entries[0]!.artifactHash,
            content: 'export const value = 2;\n',
          },
          { op: 'delete', path: 'src/remove.ts', expectedHash: entries[1]!.artifactHash },
        ],
      },
    },
  });
  const candidateHash = settle(next(), proposal);
  const merge = actionInput({
    kind: 'merge',
    scopeId: 'writer',
    candidateArtifactHash: candidateHash,
    disposition: 'INCLUDE',
    reason: 'Explicit root integration, not branch publication.',
  });
  const snapshot = () => ({
    records: f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    receipts: f.store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    events: f.store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
  });
  return { ...f, sourceRoot, baseHash, query, merge, snapshot };
}

function expectBefore(f: ReturnType<typeof fixture>) {
  expect(readFileSync(join(f.sourceRoot, 'src/base.ts'), 'utf8')).toBe('export const value = 1;\n');
  expect(existsSync(join(f.sourceRoot, 'src/added.ts'))).toBe(false);
  expect(existsSync(join(f.sourceRoot, 'src/remove.ts'))).toBe(true);
}
function expectPublished(f: ReturnType<typeof fixture>) {
  expect(readFileSync(join(f.sourceRoot, 'src/base.ts'), 'utf8')).toBe('export const value = 2;\n');
  expect(readFileSync(join(f.sourceRoot, 'src/added.ts'), 'utf8')).toBe(
    'export const added = 2;\n',
  );
  expect(existsSync(join(f.sourceRoot, 'src/remove.ts'))).toBe(false);
}

describe('explicit root merge into a direct project directory', () => {
  it('keeps worker edits private, publishes only on root INCLUDE, and survives the next disk refresh', () => {
    const f = fixture();
    expectBefore(f);
    expect(f.current().workspace!.revisionHash).toBe(f.baseHash);
    expect(f.query().scopes[0]!.workspaceRevisionHash).not.toBe(f.baseHash);
    f.engine.userClusterAction(f.merge);
    expectPublished(f);
    const head = f.current().workspace!.revisionHash;
    expect(loadWorkspaceRevision(f.directory, head).sourceRoot).toBe(f.sourceRoot);
    expect(getWorkspaceChanges(f.directory, f.current().projectSnapshot!, head).totalChanges).toBe(
      3,
    );
    const next = f.issue();
    expect(next.execution).toBeTruthy();
    expect(f.current().workspace!.revisionHash).toBe(head);
    expectPublished(f);
    const after = f.snapshot();
    f.engine.userClusterAction(f.merge);
    expect(f.snapshot()).toEqual(after);
  });

  it('rejects external drift before publishing any root file or advancing database authority', () => {
    const f = fixture();
    writeFileSync(join(f.sourceRoot, 'src/base.ts'), 'external person edit\n');
    const before = f.snapshot();
    expect(() => f.engine.userClusterAction(f.merge)).toThrow(
      expect.objectContaining({ code: 'CLUSTER_MERGE_CONFLICT' }),
    );
    expect(f.snapshot()).toEqual(before);
    expect(readFileSync(join(f.sourceRoot, 'src/base.ts'), 'utf8')).toBe('external person edit\n');
    expect(existsSync(join(f.sourceRoot, 'src/added.ts'))).toBe(false);
    expect(existsSync(join(f.sourceRoot, 'src/remove.ts'))).toBe(true);
  });

  it.each(['IntegrationAssembled', 'ClusterActionCommitted'])(
    'restores real files and SQLite together after %s fails, then accepts the original retry',
    (failureType) => {
      const f = fixture(),
        before = f.snapshot(),
        append = f.store.appendEvent.bind(f.store);
      const fault = vi.spyOn(f.store, 'appendEvent').mockImplementation((event) => {
        if (event.type === failureType) throw new Error('post-materialize database fault');
        return append(event);
      });
      expect(() => f.engine.userClusterAction(f.merge)).toThrow('post-materialize database fault');
      expect(f.snapshot()).toEqual(before);
      expect(f.current().workspace!.revisionHash).toBe(f.baseHash);
      expect(f.query().scopes[0]!.resolution).toBeNull();
      expectBefore(f);
      fault.mockRestore();
      // The original frozen action can now retry without a synthetic new identity.
      f.engine.userClusterAction(f.merge);
      expectPublished(f);
    },
  );
});
