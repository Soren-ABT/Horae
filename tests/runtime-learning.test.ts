import { mkdtempSync, rmSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson, type Task } from '../packages/contracts/src/index.js';
import {
  BASELINE_POLICY,
  type ProjectExperience,
} from '../packages/contracts/src/runtime-learning.js';
import { RuntimeAuthority } from '../packages/kernel/src/runtime-state.js';
import { HarnessPolicyAuthority } from '../packages/kernel/src/harness-policy.js';
import { ProjectMemoryAuthority } from '../packages/kernel/src/project-memory.js';
import { TaskMemoryAuthority } from '../packages/kernel/src/context-runtime.js';
import { CandidateAuthority } from '../packages/kernel/src/candidate-state.js';
import { orderReadyWork } from '../packages/kernel/src/team-scheduler.js';
import { ExperienceReview } from '../packages/kernel/src/experience-review.js';
import type { ClusterScope } from '../packages/contracts/src/cluster.js';
const envs: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.dir)) !== resolve(tmpdir()) ||
      !basename(e.dir).startsWith('horae-learning-')
    )
      throw new Error('CLEANUP_PATH');
    rmSync(e.dir, { recursive: true, force: true });
  }
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'horae-learning-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  envs.push({ dir, store });
  const task = {
    id: 'task',
    inputVersion: 1,
    contractVersion: 1,
    authorizationVersion: 1,
    allowedCapabilities: ['workspace.edit'],
    criteria: [],
  } as unknown as Task;
  store.putRecord('task', task.id, task);
  new RuntimeAuthority(store, artifacts).create(task.id, 'SINGLE');
  const snapshotHash = artifacts.put('snapshot').hash;
  store.putRecord('project-snapshot', 'snapshot', { manifestHash: snapshotHash });
  store.putRecord('navigation-project', 'project', {
    id: 'project',
    roots: [{ snapshotId: 'snapshot' }],
    deletedAt: null,
  });
  const attach = (t: Task) => {
    store.putRecord('navigation-conversation', t.id, { taskId: t.id, projectId: 'project' });
    store.putRecord('user-project-grant', t.id, {
      snapshotId: 'snapshot',
      manifestHash: snapshotHash,
      state: 'ACTIVE',
      authorizationVersion: t.authorizationVersion,
    });
  };
  attach(task);
  const memories = new TaskMemoryAuthority(store, artifacts),
    project = new ProjectMemoryAuthority(store, artifacts),
    policies = new HarnessPolicyAuthority(store, artifacts);
  const note = (scopeId: string | null, key: string, kind = 'PROCEDURE') => {
    const op = key,
      source = artifacts.put('Original ' + key).hash;
    store.putRecord('runtime-context-view', op, {
      taskId: task.id,
      scopeId,
      operationId: op,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      sources: [{ id: key, artifactHash: source, exposure: 'CONTENT' }],
    });
    memories.apply(task, scopeId, op, [
      {
        key,
        kind: kind as any,
        content: 'Experience ' + key,
        sources: [{ id: key, artifactHash: source }],
        expectedVersion: null,
        disposition: 'REMEMBER',
      },
    ]);
    return memories.view(task, scopeId).entries.find((e) => e.key === key)!;
  };
  const propose = (
    memory: ReturnType<typeof note>,
    key = memory.key,
    expectedVersion: string | null = null,
  ) => {
    project.apply(task, memory.scopeId, 'proposal-' + memory.key, [
      {
        action: 'PROPOSE',
        memoryId: memory.id,
        memoryVersion: memory.version,
        key,
        expectedVersion,
      },
    ]);
    return store
      .listRecords<ProjectExperience>('project-memory-proposal')
      .find((p) => p.sourceMemoryId === memory.id)!;
  };
  return { store, artifacts, task, attach, memories, project, policies, note, propose };
}
describe('project experience and frozen policies', () => {
  it('does not treat an ask-only edit capability as approval to publish shared project memory', () => {
    const e = setup();
    const proposal = e.propose(e.note(null, 'local'));
    e.store.putRecord('permission-state', e.task.id, {
      taskId: e.task.id,
      revision: 1,
      sandbox: 'read-only',
      approval: 'ask',
      updatedAt: new Date().toISOString(),
      dangerAcknowledgedAt: null,
    });
    const action = {
      action: 'ACCEPT' as const,
      proposalId: proposal.proposalId,
      proposalHash: proposal.proposalHash,
    };
    expect(e.project.apply(e.task, null, 'model-review', [action])).toMatchObject([
      { reason: 'EXPERIENCE_WRITE_REQUIRED' },
    ]);
    expect(e.store.listRecords('project-memory')).toHaveLength(0);
  });
  it('keeps worker notes private, requires root content review, then shares only the accepted version', () => {
    const e = setup();
    e.store.putRecord('cluster-scope', 'worker', {
      id: 'worker',
      taskId: 'task',
      allowedTools: ['project.read'],
    });
    const memory = e.note('worker', 'recipe'),
      proposal = e.propose(memory);
    const review = new ExperienceReview(e.store, e.artifacts, () => e.task);
    const ref = {
      kind: 'experience',
      taskId: e.task.id,
      target: 'PROJECT',
      candidateId: proposal.proposalId,
    };
    expect(review.read({ action: 'inspect', ref })).toMatchObject({
      proposed: 'Experience recipe',
      diff: expect.stringContaining('+Experience recipe'),
    });
    expect(review.read({ action: 'source', ref: { ...ref, sourceIndex: 0 } })).toMatchObject({
      encoding: 'utf8',
      content: 'Original recipe',
      nextOffset: null,
    });
    expect(e.memories.view(e.task, null).entries).toHaveLength(0);
    const action = {
      action: 'ACCEPT' as const,
      proposalId: proposal.proposalId,
      proposalHash: proposal.proposalHash,
    };
    expect(e.project.apply(e.task, 'worker', 'worker-accept', [action])).toMatchObject([
      { reason: 'EXPERIENCE_ROOT_REQUIRED' },
    ]);
    expect(e.project.apply(e.task, null, 'unread', [action])).toMatchObject([
      { reason: 'EXPERIENCE_NOT_REVIEWED' },
    ]);
    expect(
      e.project.apply(e.task, null, 'unread-reject', [
        { ...action, action: 'REJECT', reason: 'No source was loaded' },
      ]),
    ).toMatchObject([{ reason: 'EXPERIENCE_NOT_REVIEWED' }]);
    e.store.putRecord('runtime-context-view', 'review', {
      taskId: 'task',
      scopeId: null,
      authorizationVersion: 1,
      sources: [
        { id: proposal.proposalId, artifactHash: proposal.proposalHash, exposure: 'CONTENT' },
      ],
    });
    expect(e.project.apply(e.task, null, 'review', [action])).toMatchObject([{ status: 'ACTIVE' }]);
    const other = { ...e.task, id: 'other' };
    e.attach(other);
    e.store.putRecord('task', other.id, other);
    expect(e.project.view(other, null).entries).toHaveLength(1);
    expect(e.project.view(other, null).proposals).toHaveLength(0);
    expect(e.project.view(other, 'private').entries).toHaveLength(0);
    e.store.putRecord('user-project-grant', 'other', { state: 'REVOKED', authorizationVersion: 1 });
    expect(e.project.view(other, null).entries).toHaveLength(0);
  });
  it('records conflicts, does not overwrite an incumbent, and retires by exact version', () => {
    const e = setup(),
      a = e.propose(e.note(null, 'a'), 'same-key'),
      b = e.propose(e.note(null, 'b'), 'same-key');
    const accept = (p: ProjectExperience, op: string) =>
      e.project.apply(
        e.task,
        null,
        op,
        [{ action: 'ACCEPT', proposalId: p.proposalId, proposalHash: p.proposalHash }],
        true,
      );
    accept(a, 'a-accept');
    const version = e.project.view(e.task, null).entries[0]!.version;
    expect(accept(b, 'b-accept')).toMatchObject([
      { status: 'CONFLICTED', currentVersion: version },
    ]);
    expect(accept(a, 'a-accept')).toEqual(accept(a, 'a-accept'));
    expect(e.project.view(e.task, null).entries[0]!.sourceMemoryId).toBe(a.sourceMemoryId);
    const candidate = new CandidateAuthority(e.store, e.artifacts).propose(e.task, {
      turnId: 't',
      operationId: 'op',
      artifactHash: e.artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'candidate',
          message: 'done',
          frontier: { summary: 'done', nextSteps: [], unresolved: [] },
        }),
      ).hash,
      workspaceRevisionHash: null,
      readSet: [{ kind: 'project-memory', id: a.id, version }],
    });
    e.project.apply(
      e.task,
      null,
      'retire',
      [{ action: 'RETIRE', entryId: a.id, expectedVersion: version, reason: 'Superseded' }],
      true,
    );
    expect(e.project.view(e.task, null).entries).toHaveLength(0);
    expect(e.store.getRecord<ProjectExperience>('project-memory', a.id)?.previousVersion).toBe(
      version,
    );
    expect(
      new CandidateAuthority(e.store, e.artifacts).assess(e.task, candidate).reasons,
    ).toContain('PROJECT_MEMORY_DEPENDENCY_CHANGED');
  });
  it('withdraws stale, revoked and changed-environment experience and preserves source count', () => {
    const e = setup();
    e.store.putRecord('user-execution-grant', 'task', {
      state: 'ACTIVE',
      environmentHash: 'a'.repeat(64),
    });
    const p = e.propose(e.note(null, 'measured', 'FACT'));
    e.project.apply(
      e.task,
      null,
      'accept',
      [{ action: 'ACCEPT', proposalId: p.proposalId, proposalHash: p.proposalHash }],
      true,
    );
    expect(e.project.view(e.task, null).sourceOriginals).toHaveLength(1);
    e.store.putRecord('user-execution-grant', 'task', {
      state: 'ACTIVE',
      environmentHash: 'b'.repeat(64),
    });
    expect(e.project.view(e.task, null).omitted[0]?.reason).toBe('ENVIRONMENT_CHANGED');
    e.store.putRecord('task', 'task', { ...e.task, authorizationVersion: 2 });
    expect(e.project.view(e.task, null).omitted[0]?.reason).toBe('SOURCE_AUTHORITY_CHANGED');
  });
  it('freezes each run, preserves it across selection and reopen, and requires explicit experimental use', () => {
    const e = setup(),
      baseline = e.policies.freeze('task', 'run1')!;
    e.store.putRecord('user-state', 'task', { runId: 'run1' });
    const candidate = e.policies.publish({
      ...BASELINE_POLICY,
      name: 'source-match',
      memory: { ...BASELINE_POLICY.memory, selector: 'SOURCE_MATCH' },
    });
    expect(() => e.policies.select('task', candidate.hash, false)).toThrow('Experimental');
    e.policies.select('task', candidate.hash, true);
    expect(e.policies.current('task').hash).toBe(baseline.policyHash);
    expect(e.policies.freeze('task', 'run1')!.policyHash).toBe(baseline.policyHash);
    expect(e.policies.freeze('task', 'run2')!.policyHash).toBe(candidate.hash);
    e.store.putRecord('user-state', 'task', { runId: 'run2' });
    expect(new HarnessPolicyAuthority(e.store, e.artifacts).current('task').hash).toBe(
      candidate.hash,
    );
    expect(() =>
      e.policies.publish({ ...BASELINE_POLICY, acceptance: 'MODEL_SELF_CERTIFIED' }),
    ).toThrow();
  });
  it('uses conditional budget order without changing eligibility or dependencies', () => {
    const ready = (id: string, estimatedRemainingTurns: number, readySequence: number) => {
      const scope: Pick<
        ClusterScope,
        'id' | 'dependencies' | 'state' | 'estimatedRemainingTurns' | 'readySequence'
      > = {
        id,
        dependencies: [],
        state: 'READY',
        estimatedRemainingTurns,
        readySequence,
      };
      return scope as ClusterScope;
    };
    const scopes = [ready('long', 8, 1), ready('short', 2, 2)];
    expect(orderReadyWork(scopes, () => true)[0]!.scopeId).toBe('long');
    expect(
      orderReadyWork(scopes, () => true, { mode: 'CONDITIONAL', availableTurns: 3 })[0]!.scopeId,
    ).toBe('short');
    expect(
      orderReadyWork(scopes, (s) => s.id !== 'short', { mode: 'CONDITIONAL', availableTurns: 3 }),
    ).toHaveLength(1);
  });
});
