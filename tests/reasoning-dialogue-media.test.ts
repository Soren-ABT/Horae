import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { addDialogueImage, fixtureJpeg } from './fixtures/reasoning-image.js';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import { freezeDialogueHistory } from '../packages/kernel/src/reasoning-dialogue-context.js';
import { replayRouting } from './helpers/discussion-replay.js';
import { buildRequest } from '../packages/providers/src/adapter.js';
import { branchFixture } from './helpers/backend-branches.js';

const fixtures: Array<ReturnType<typeof branchFixture>> = [];
afterEach(() => fixtures.splice(0).forEach((fixture) => fixture.close()));

function setup() {
  const e = branchFixture();
  fixtures.push(e);
  addDialogueImage(e);
  const task = e.current().view.task;
  const source = freezeDialogueHistory(e.store, e.artifacts, task).entries[0]!;
  if (!source.artifactHash) throw Error('Fixture is missing the original media');
  e.start(e.taskId, 25);
  const { view, run } = e.current();
  const model = {
    connectionId: e.input.connectionId,
    connectionRevision: e.input.connectionRevision,
    maxOutputTokens: e.input.maxOutputTokens,
    priceProfile: e.input.priceProfile,
  };
  e.engine.userReasoningStart({
    taskId: e.taskId,
    workUnitId: randomUUID(),
    expectedRevision: view.task.revision,
    expectedOwnerEpoch: view.task.ownerEpoch,
    expectedRunId: run!.id,
    question: 'Describe the underlying visual evidence.',
    maxCalls: 23,
    execution: {
      kind: 'BILATERAL_DIALOGUE',
      minDiscussionRounds: 4,
      purpose: 'EXPLORE',
      a: {
        ...model,
        priceProfile: { ...model.priceProfile, id: 'vision-price', requestShape: 'vision-text-v1' },
      },
      b: model,
    },
  });
  e.settle(e.issue(), replayRouting('EXPLORE') as unknown as WorkProposal);
  const recall = {
    recall: {
      kind: 'source',
      id: source.id,
      expectedArtifactHash: source.artifactHash,
      offsetBytes: 0,
      maxBytes: 8192,
    },
  } as unknown as WorkProposal;
  return { e, source, recall };
}

it('recalls the exact original JPEG through a vision seat and shows a gap for a text-only seat', () => {
  const { e, source, recall } = setup();
  const ask = e.issue();
  expect(ask.turn!.reasoning!.dialogue!.seat).toBe('A');
  expect(ask.execution!.request.prompt).toContain('image/jpeg');
  expect(ask.execution!.request.images).toBeUndefined();
  e.settle(ask, recall);

  const withImage = e.issue();
  expect(withImage.execution!.binding.adapterProfile).toBe('vision-text-v1');
  expect(withImage.execution!.request.images).toEqual([
    {
      artifactHash: source.artifactHash,
      mimeType: 'image/jpeg',
      width: 8,
      height: 5,
      data: fixtureJpeg,
    },
  ]);
  expect(withImage.execution!.request.prompt).not.toContain(fixtureJpeg);
  const visionContext = JSON.parse(
    e.artifacts.read(withImage.turn!.contextArtifactHash).toString('utf8'),
  );
  expect(visionContext.manifest.dialogueSources).toContain(source.id);
  const request = buildRequest(withImage.execution!.config, withImage.execution!.request);
  const outbound = canonicalJson(request);
  expect(outbound).toContain('data:image/jpeg;base64,' + fixtureJpeg);
  expect(outbound).toContain('保持你自己的思考');
  e.settle(withImage, {
    proposal: {
      version: 1,
      kind: 'candidate',
      message: 'The approved image is visible to me.',
      frontier: { summary: 'There is a uniformly dark rectangle.', nextSteps: [], unresolved: [] },
    },
    points: [
      {
        id: 'visual-point',
        addresses: ['q1'],
        kind: 'finding',
        text: 'The original shows a dark rectangle.',
        basis: '原件',
        conditions: [],
        sources: [source.id],
      },
    ],
    replies: [],
    followUps: [],
  } as unknown as WorkProposal);
  const peer = e.issue();
  expect(peer.turn!.reasoning!.dialogue!.seat).toBe('B');
  expect(peer.execution!.request.images).toBeUndefined();
  expect(peer.execution!.request.prompt).not.toContain('uniformly dark');
  e.settle(peer, recall);
  const withoutImage = e.issue();
  expect(withoutImage.execution!.request.images).toBeUndefined();
  expect(withoutImage.execution!.request.prompt).toContain('VISION_REQUIRED');
  const context = JSON.parse(
    e.artifacts.read(withoutImage.turn!.contextArtifactHash).toString('utf8'),
  );
  expect(context.manifest.dialogueSources).not.toContain(source.id);
  e.settle(withoutImage, {
    proposal: {
      version: 1,
      kind: 'candidate',
      message: 'This seat has only the original image metadata.',
      frontier: { summary: 'Visual evidence remains unavailable.', nextSteps: [], unresolved: [] },
    },
    points: [
      {
        id: 'missing',
        kind: 'assumption',
        addresses: ['q1'],
        text: 'Visual evidence is unavailable.',
        basis: '推断',
        sources: [],
        conditions: [],
      },
    ],
    replies: [],
    followUps: [],
  } as unknown as WorkProposal);
  expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
});
