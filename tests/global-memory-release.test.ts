import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { UserTaskState, UserTurnRecord } from '../packages/contracts/src/user-task.js';
import {
  initializeDesktopMemory,
  manageGlobalMemory,
} from '../packages/kernel/src/global-memory.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { stageVideoInput } from '../packages/kernel/src/video-input.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';
import { retentionContextFixture } from './helpers/retention-context-fixture.js';

type Fixture = ReturnType<typeof branchFixture> | ReturnType<typeof retentionContextFixture>;
const fixtures: Fixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.artifacts.close();
    f.close();
  }
});

const previous = 'PREFERENCE_BEFORE_RELEASE';
const replacement = 'EDITED_PREFERENCE';

function memoryFor(f: Fixture) {
  fixtures.push(f);
  const { engine, store, artifacts, taskId, owner } = f;
  if (!store.getRecord('navigation-conversation', taskId))
    new NavigationAuthority(store, artifacts, owner).attachTask(taskId, {});
  initializeDesktopMemory(store, taskId, false);
  const change = (input: unknown) => manageGlobalMemory(store, artifacts, input);
  const preference = { category: 'work', domain: 'all', text: previous };
  const { id } = change({
    action: 'save',
    origin: 'manual',
    preference,
    expectedRevision: 0,
  }).profile.items[0]!;
  change({ action: 'enable', enabled: true, expectedRevision: 1 });
  const release = (operationId: string) =>
    engine.modelRelease({
      id: randomUUID(),
      taskId,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      operationId,
    });
  const pause = () => change({ action: 'scope', taskId, paused: true, expectedRevision: 0 });
  const edit = () =>
    change({
      action: 'save',
      id,
      origin: 'manual',
      expectedRevision: 2,
      preference: { ...preference, text: replacement },
    });
  return { releaseModel: release, pause, edit, change, id };
}

function setup(f = branchFixture()) {
  return { ...f, ...memoryFor(f) };
}

describe('global memory at the last local model release boundary', () => {
  it.each(['pause', 'remove', 'edit', 'disable', 'toggle', 'clear'])(
    'withdraws the queued request on %s and returns its step and fee',
    (action) => {
      const f = setup();
      f.start(f.taskId, 1);
      const pending = f.issue();
      const execution = pending.execution!;
      expect(execution.request.prompt).toContain(previous);
      expect(f.current().run!.stepsAllocated).toBe(1);
      if (action === 'pause') f.pause();
      if (action === 'edit') f.edit();
      if (action === 'remove') f.change({ action, id: f.id, expectedRevision: 2 });
      if (action === 'disable') f.change({ action: 'enable', enabled: false, expectedRevision: 2 });
      if (action === 'toggle') f.change({ action, id: f.id, enabled: false, expectedRevision: 2 });
      if (action === 'clear') f.change({ action, expectedRevision: 2 });
      const result = f.releaseModel(execution.operationId);
      expect(result.released).toBe(false);
      expect(result.view.operations.find((op) => op.id === execution.operationId)).toMatchObject({
        status: 'CANCELLED',
        actualCost: 0,
      });
      expect(f.store.getRecord<UserTurnRecord>('user-turn', pending.turn!.id)?.status).toBe(
        'SUPERSEDED',
      );
      expect(f.current().run!.stepsAllocated).toBe(0);
      expect(f.releaseModel(execution.operationId).released).toBe(false);
      const next = f.issue();
      expect(next.execution!.operationId).not.toBe(execution.operationId);
      expect(JSON.stringify(next.execution!.request)).not.toContain(previous);
      expect(next.execution!.request.prompt.includes(replacement)).toBe(action === 'edit');
      expect(f.releaseModel(next.execution!.operationId).released).toBe(true);
    },
  );

  it('does not cancel a memory-free turn containing a quoted key or recall an already released turn', () => {
    const f = setup();
    f.pause();
    f.engine.userAppend({
      taskId: f.taskId,
      expectedRevision: f.engine.view(f.taskId).task.revision,
      message: 'Explain this object: {"personalMemory":{"revision":2}}',
    });
    f.start();
    const empty = f.issue();
    expect(empty.execution!.request.prompt).not.toContain(previous);
    f.change({ action: 'scope', taskId: f.taskId, paused: false, expectedRevision: 1 });
    expect(f.releaseModel(empty.execution!.operationId).released).toBe(true);
    f.finish(empty, proposal('progress'));
    const active = f.issue().execution!;
    expect(active.request.prompt).toContain(previous);
    expect(f.releaseModel(active.operationId).released).toBe(true);
    f.change({ action: 'clear', expectedRevision: 2 });
    expect(f.releaseModel(active.operationId).released).toBe(false);
    expect(
      f.engine.view(f.taskId).operations.find((op) => op.id === active.operationId)?.status,
    ).toBe('DISPATCHED');
  });

  it('keeps the staged video for the first request that can actually be sent', () => {
    const f = setup(branchFixture(500, true));
    const prompt = 'Use this video.';
    const file = f.artifacts.put('local media fixture');
    stageVideoInput(f.store, f.artifacts, f.owner, {
      taskId: f.taskId,
      inputVersion: 2,
      promptHash: f.artifacts.put(prompt).hash,
      artifactHash: file.hash,
      size: file.size,
      durationMs: 1000,
      strategy: 'frames',
      mimeType: 'video/mp4',
      frames: [
        {
          artifactHash: f.artifacts.put('local frame').hash,
          timestampMs: 50,
          width: 128,
          height: 128,
        },
      ],
    });
    f.engine.userAppend({
      taskId: f.taskId,
      expectedRevision: f.engine.view(f.taskId).task.revision,
      message: prompt,
    });
    f.start();
    const first = f.issue().execution!;
    expect(first.request.video?.artifactHash).toBe(file.hash);
    expect(first.request.native).toBeDefined();
    f.pause();
    expect(f.releaseModel(first.operationId).released).toBe(false);
    const next = f.issue().execution!;
    expect(next.request.video?.artifactHash).toBe(file.hash);
    expect(JSON.stringify(next.request)).not.toContain(previous);
    expect(f.releaseModel(next.operationId).released).toBe(true);
  });

  it('does not consume a pending source read until its replacement can be sent', () => {
    const f = setup();
    f.start();
    f.settle(f.issue(), proposal('progress', 'Source text for a paged read.'));
    const source = f.current().messages.find((message) => message.role === 'assistant')!;
    const state = () => f.store.getRecord<UserTaskState>('user-state', f.taskId)!;
    const page = {
      kind: 'message',
      id: source.id,
      expectedArtifactHash: source.artifactHash,
      offsetBytes: 0,
      maxBytes: 64,
    };
    f.store.putRecord('user-state', f.taskId, { ...state(), recallSources: [page] });
    const first = f.issue().execution!;
    f.edit();
    expect(f.releaseModel(first.operationId).released).toBe(false);
    expect(state().recallSources).toEqual([page]);
    const next = f.issue().execution!;
    expect(next.request.prompt).toContain('"sourceRecallPages":[{');
    expect(f.releaseModel(next.operationId).released).toBe(true);
    expect(state().recallSources).toBeUndefined();
  });

  it('lets the main model consume a pending automatic reasoning report after withdrawal', () => {
    const f = setup();
    f.start(f.taskId, 16);
    f.engine.userReasoningPolicyConfigure({
      taskId: f.taskId,
      expectedRevision: f.engine.view(f.taskId).task.revision,
      mode: 'AUTO',
      reason: 'Exercise automatic reasoning locally.',
    });
    const progress = proposal('progress', 'Repeated root proposal');
    f.settle(f.issue(), progress);
    f.settle(f.issue(), progress);
    const advice = f.issue();
    expect(advice.turn?.reasoning).toBeDefined();
    expect(advice.execution!.request.prompt).not.toContain(previous);
    f.settle(advice, {
      ...proposal(),
      reasoningReport: {
        result: 'RESOLVED_IN_SCOPE',
        claims: [{ id: 'claim', text: 'A local reasoning result.' }],
        assumptions: [],
        unresolved: [],
      },
    });
    const pending = f.issue();
    const marker = pending.turn!.reasoningAdvisory!;
    expect(marker).toBeDefined();
    expect(pending.execution!.request.prompt).toContain(previous);
    f.pause();
    expect(f.releaseModel(pending.execution!.operationId).released).toBe(false);
    const retry = f.issue();
    expect(retry.turn?.reasoningAdvisory).toEqual(marker);
    expect(retry.execution!.request.prompt).not.toContain(previous);
    expect(f.releaseModel(retry.execution!.operationId).released).toBe(true);
  });

  it('rechecks the final managed root packet without canceling the context manager', () => {
    const f = retentionContextFixture();
    const memory = memoryFor(f);
    const pending = f.next();
    const manager = f.engine.contextNext({
      taskId: f.taskId,
      jobId: pending.contextJobId!,
      ownerEpoch: f.task().ownerEpoch,
    });
    expect(manager.execution!.request.prompt).not.toContain(previous);
    f.finish(manager.execution!, {
      version: 1,
      jobId: manager.job.id,
      snapshotHash: manager.job.snapshotHash,
      action: 'PROPOSE',
      selection: [],
      summaries: [],
      gaps: [],
      memoryUpdates: [],
      compaction: { mode: 'KEEP' },
      reason: 'Keep original sources',
    });
    const root = f.next().execution!;
    expect(root.request.prompt).toContain(previous);
    memory.pause();
    expect(memory.releaseModel(root.operationId).released).toBe(false);
    const next = f.next().execution!;
    expect(JSON.stringify(next.request)).not.toContain(previous);
    expect(next.request.prompt).toContain('"managedContext":');
    f.finish(next, proposal());
  });
});
