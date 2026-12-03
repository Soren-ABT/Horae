import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson, type Task } from '../packages/contracts/src/index.js';
import { CandidateAuthority } from '../packages/kernel/src/candidate-state.js';
const envs: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.store.close();
    rmSync(e.dir, { recursive: true, force: true });
  }
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'horae-candidates-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  envs.push({ dir, store });
  const task = {
    id: 'task',
    inputVersion: 1,
    contractVersion: 1,
    authorizationVersion: 1,
    criteria: [{ id: 'criterion', checkerId: 'fixture' }],
  } as Task;
  const candidates = new CandidateAuthority(store, artifacts);
  const propose = (
    id: string,
    scopeId?: string,
    readSet?: Parameters<CandidateAuthority['propose']>[1]['readSet'],
  ) =>
    candidates.propose(task, {
      turnId: id,
      operationId: id,
      artifactHash: artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'candidate',
          message: id,
          frontier: { summary: id, nextSteps: [], unresolved: [] },
        }),
      ).hash,
      workspaceRevisionHash: null,
      ...(scopeId ? { scopeId } : {}),
      ...(readSet ? { readSet } : {}),
    });
  const evidence = (id: string, artifactHash: string, status: string) =>
    store.putRecord('evidence', id, {
      id,
      taskId: task.id,
      artifactHash,
      criterionId: 'criterion',
      checkerId: 'fixture',
      checkerVersion: '1',
      inputVersion: 1,
      contractVersion: 1,
      status,
      reason: 'Explicit fixture evidence',
    });
  return { task, store, artifacts, candidates, propose, evidence };
}
describe('candidate retention and exact validation coverage', () => {
  it('keeps the verified incumbent across failed and unverified challengers', () => {
    const e = setup(),
      first = e.propose('first');
    e.evidence('pass', first.artifactHash, 'PASS');
    e.candidates.refresh(e.task);
    const failed = e.propose('failed');
    e.evidence('fail', failed.artifactHash, 'FAIL');
    const pending = e.propose('pending');
    const portfolio = e.candidates.portfolio(e.task);
    expect(portfolio.incumbentCandidateId).toBe(first.id);
    expect(portfolio.candidates.find((c) => c.candidate.id === failed.id)?.status).toBe(
      'INELIGIBLE',
    );
    expect(portfolio.candidates.find((c) => c.candidate.id === pending.id)?.status).toBe(
      'PROPOSED',
    );
    e.evidence('tie-pass', pending.artifactHash, 'PASS');
    e.candidates.refresh(e.task);
    expect(e.candidates.portfolio(e.task).incumbentCandidateId).toBe(first.id);
  });
  it('rechecks only affected memory dependencies and retains the original candidate', () => {
    const e = setup(),
      version = e.artifacts.put('source one').hash;
    e.store.putRecord('task-memory', 'used', { version, state: 'ACTIVE' });
    const candidate = e.propose('dependent', undefined, [{ kind: 'memory', id: 'used', version }]);
    e.evidence('pass', candidate.artifactHash, 'PASS');
    e.store.putRecord('task-memory', 'other', {
      version: e.artifacts.put('unrelated').hash,
      state: 'ACTIVE',
    });
    expect(e.candidates.assess(e.task, candidate).status).toBe('ELIGIBLE');
    e.store.putRecord('task-memory', 'used', {
      version: e.artifacts.put('new premise').hash,
      state: 'ACTIVE',
    });
    expect(e.candidates.assess(e.task, candidate).reasons).toContain('MEMORY_DEPENDENCY_CHANGED');
    expect(e.candidates.versions(e.task.id)).toEqual([candidate]);
  });
  it('does not transfer a worker check to a newly composed root result', () => {
    const e = setup(),
      worker = e.propose('worker', 'worker');
    e.evidence('worker-pass', worker.artifactHash, 'PASS');
    e.store.putRecord('cluster-scope', 'worker', {
      id: 'worker',
      taskId: e.task.id,
      candidate: { artifactHash: worker.artifactHash },
      resolution: { disposition: 'INCLUDE', candidateArtifactHash: worker.artifactHash },
    });
    const root = e.propose('combined');
    expect(root.readSet).toContainEqual({
      kind: 'candidate',
      id: 'worker',
      version: worker.artifactHash,
    });
    expect(e.candidates.assess(e.task, root)).toMatchObject({
      status: 'PROPOSED',
      coveredConditionIds: [],
    });
    e.store.putRecord('cluster-scope', 'worker', {
      id: 'worker',
      taskId: e.task.id,
      candidate: { artifactHash: e.artifacts.put('revised').hash },
    });
    expect(e.candidates.assess(e.task, root).reasons).toContain('DEPENDENCY_CANDIDATE_CHANGED');
  });
});
