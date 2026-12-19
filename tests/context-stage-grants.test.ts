import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import type { ContextJob } from '../packages/contracts/src/context-management.js';
import { contextCandidates } from '../packages/kernel/src/context-candidates.js';
import { ContextManagementState } from '../packages/kernel/src/context-management-state.js';
import { stageHistory } from '../packages/kernel/src/stage-recall.js';
import { openLegacyReview } from './fixtures/legacy-review-history.js';

const sessions: Array<ReturnType<typeof openLegacyReview>> = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

function setup(sample: 'unicode' | 'paired' = 'unicode') {
  const session = openLegacyReview(sample);
  sessions.push(session);
  const { engine, store, artifacts, taskId } = session;
  const current = () => engine.userGet({ taskId })!;
  const stages = stageHistory(store, current().view.task);
  const blocks = contextCandidates(
    { prompt: 'BEGIN_TASK_PACKET\n{}\nEND_TASK_PACKET', packet: { stageHistory: stages } },
    artifacts,
  );
  const state = new ContextManagementState(store, artifacts);
  const source = stages.at(-1)!;
  const job = {
    consumer: { taskId, scopeId: null, scopeEpoch: 1, runId: randomUUID() },
    blocks,
    reads: [] as ContextJob['reads'],
  } as ContextJob;
  const read = () => state.sourceDirectory(current().view.task, job).source('stage:' + source.id);
  expect(read().artifactHash).toBe(source.artifactHash);
  const revoke = () => {
    const {
      view: { task },
      workspace,
    } = current();
    engine.userRevokeWorkspace({
      taskId,
      expectedRevision: task.revision,
      workspaceId: workspace!.id,
      expectedAuthorizationVersion: task.authorizationVersion,
    });
  };
  return { ...session, current, stages, source, read, revoke };
}

it('keeps revoked stage metadata in history without offering its original to the context manager', () => {
  const { engine, taskId, current, source, revoke, artifacts } = setup();
  revoke();
  engine.userStart({ taskId, expectedRevision: current().view.task.revision, maxSteps: 2 });
  const issued = engine.userNextTurn({
    id: randomUUID(),
    taskId,
    ownerEpoch: current().view.task.ownerEpoch,
    runId: current().run!.id,
  });
  const context = JSON.parse(artifacts.read(issued.turn!.contextArtifactHash).toString('utf8'));
  expect(context.prompt).toContain('AUTHORIZATION_CHANGED');
  expect(
    contextCandidates(context, artifacts).some((b) => b.artifactHash === source.artifactHash),
  ).toBe(false);
});

it('rechecks old manager directories after the workspace grant changes', () => {
  const { revoke, read } = setup();
  revoke();
  expect(read).toThrowError(expect.objectContaining({ code: 'STAGE_RECALL_NOT_AUTHORIZED' }));
});

it('checks the pinned review chain before releasing a revision to the context manager', () => {
  const { artifacts, stages, read } = setup('paired');
  writeFileSync(artifacts.pathFor(stages[1]!.artifactHash), 'corrupt review');
  expect(read).toThrowError(expect.objectContaining({ code: 'STAGE_RECALL_ARTIFACT_INVALID' }));
});
