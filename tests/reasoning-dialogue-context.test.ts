import { afterEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { UserMessageRecord } from '../packages/contracts/src/user-task.js';
import {
  buildBlindDialogueContext,
  freezeDialogueHistory,
} from '../packages/kernel/src/reasoning-dialogue-context.js';
import { addBranchProject, branchFixture } from './helpers/backend-branches.js';

const fixtures: Array<ReturnType<typeof branchFixture>> = [];
afterEach(() => fixtures.splice(0).forEach((fixture) => fixture.close()));

it('binds a blind check to exact originals and discloses whether the object already states a judgment', () => {
  const fixture = branchFixture();
  fixtures.push(fixture);
  const { engine, store, artifacts, taskId } = fixture;
  addBranchProject(fixture);
  const task = engine.view(taskId).task;
  const earlierAnswer: UserMessageRecord = {
    id: randomUUID(),
    taskId,
    sequence: 1,
    role: 'assistant',
    inputVersion: task.inputVersion,
    contractVersion: task.contractVersion,
    artifactHash: artifacts.put('Earlier model judgment favoring an alternative route.').hash,
    operationId: null,
    turnId: null,
    kind: 'answer',
  };
  store.putRecord('user-message', earlierAnswer.id, earlierAnswer);
  const snapshot = freezeDialogueHistory(store, artifacts, task);
  const original = snapshot.materials.find((entry) => entry.label === 'facts.txt')!;
  const target = {
    id: earlierAnswer.id,
    expectedArtifactHash: earlierAnswer.artifactHash,
    offsetBytes: 0,
    maxBytes: 8192,
  };
  const request = {
    question: 'Check the independent boundary condition.',
    sources: [
      {
        id: original.id,
        expectedArtifactHash: original.artifactHash!,
        offsetBytes: 0,
        maxBytes: 8192,
      },
    ],
    outputInstruction: 'Return the evidence and a checkable reason.',
    maxBytes: 8192,
  };
  const check = buildBlindDialogueContext(store, artifacts, task, snapshot, request);
  expect(check.instructions).toContain('仅据原题、获准原件');
  expect(check.packet).toContain('source-token: read-only project content');
  expect(check.packet).not.toContain('Earlier model judgment');
  expect(check.visibleSourceIds).toEqual([original.id]);
  expect(
    canonicalJson(
      buildBlindDialogueContext(store, artifacts, task, snapshot, { ...request, target }),
    ),
  ).toContain('exposedToPreviouslyPublishedJudgment');
  expect(() =>
    buildBlindDialogueContext(store, artifacts, task, snapshot, {
      ...request,
      sources: [target],
    }),
  ).toThrow(/exact object under verification/);
});
