import { afterEach, expect, it } from 'vitest';
import { branchFixture, proposal } from './helpers/backend-branches.js';
import type { UserTaskState } from '../packages/contracts/src/user-task.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.close();
});

it.each([
  'REASONING_PARTICIPATION_UNCONFIRMED',
  'REASONING_DIALOGUE_REQUEST_IN_TEXT',
  'HUMAN_REVIEW_REQUIRED',
  'COLLABORATION_BUDGET_PROTECTED',
  'COLLABORATION_PROTOCOL_ERROR',
])('reopens an old conversation stopped for %s without another model call', (reason) => {
  const f = branchFixture();
  fixtures.push(f);
  f.start();
  const turn = f.issue();
  f.settle(turn, proposal());
  const before = f.current();
  f.store.putRecord('task', f.taskId, {
    ...before.view.task,
    status: 'BLOCKED',
    stopReason: reason,
  });
  f.store.putRecord('user-run', before.run!.id, { ...before.run, state: 'STOPPED', reason });
  f.store.putRecord('user-state', f.taskId, { ...before.state, collaborationId: 'archived-plan' });
  for (let i = 0; i < 2; i++) f.engine.recoverUserRuns();
  const after = f.current();
  expect(after.view.task.status).toBe('READY');
  expect(after.allowedActions.start).toBe(true);
  expect(after.collaboration).toBeNull();
  expect(after.messages).toEqual(before.messages);
  expect(after.view.budget).toEqual(before.view.budget);
  expect(f.store.events(f.taskId).filter((e) => e.type === 'ReviewGateRemoved')).toHaveLength(1);
});

it('detaches an old review setting without clearing an independent stop reason', () => {
  const f = branchFixture();
  fixtures.push(f);
  const before = f.current();
  f.store.putRecord('task', f.taskId, {
    ...before.view.task,
    status: 'BLOCKED',
    stopReason: 'BUDGET_EXHAUSTED',
  });
  f.store.putRecord('user-state', f.taskId, { ...before.state, collaborationId: 'archived' });
  f.engine.recoverUserRuns();
  expect(f.current().view.task).toMatchObject({
    status: 'BLOCKED',
    stopReason: 'BUDGET_EXHAUSTED',
  });
  expect(f.current().state.collaborationId).toBeUndefined();
});

it('releases a legacy VERIFYING gate and retains the delivered answer and its source', () => {
  const f = branchFixture();
  fixtures.push(f);
  f.start();
  f.settle(f.issue(), proposal());
  const before = f.current();
  const answer = before.candidatePortfolio!.candidates[0]!.candidate;
  const state = f.store.getRecord<UserTaskState>('user-state', f.taskId)!;
  f.store.putRecord('user-state', f.taskId, {
    ...state,
    candidate: {
      turnId: answer.turnId,
      artifactHash: answer.artifactHash,
      inputVersion: 1,
      contractVersion: 1,
    },
  });
  f.store.putRecord('task', f.taskId, {
    ...before.view.task,
    status: 'VERIFYING',
    stopReason: 'HUMAN_REVIEW_REQUIRED',
  });
  f.engine.recoverUserRuns();
  const after = f.current();
  expect(after.view.task.status).toBe('READY');
  expect(after.state.candidate).toBeNull();
  expect(after.messages[0]?.artifactHash).toBe(before.messages[0]?.artifactHash);
  expect(after.candidatePortfolio!.candidates[0]!.candidate.artifactHash).toBe(answer.artifactHash);
});
