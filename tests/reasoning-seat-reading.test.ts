import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { BilateralDialogueState } from '../packages/contracts/src/reasoning-dialogue.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { UserMessageRecord, WorkProposal } from '../packages/contracts/src/user-task.js';
import { branchFixture } from './helpers/backend-branches.js';
import {
  recordDeliveredReadings,
  projectDeliveredReadings,
} from '../packages/kernel/src/directed-dialogue-readings.js';

it('restores each reader’s actually delivered original ranges without merging gaps or granting access', () => {
  const state: Pick<BilateralDialogueState, 'deliveredReadings'> = {};
  const id = 'shared-original',
    artifactHash = 'a'.repeat(64);
  function deliver(start: number, text: string) {
    const lengthBytes = Buffer.byteLength(text);
    recordDeliveredReadings(state, 'A', {
      readPages: [
        {
          kind: 'source',
          id,
          artifactHash,
          offsetBytes: start,
          lengthBytes,
          nextOffsetBytes: start + lengthBytes,
          contentHash: 'b'.repeat(64),
          content: text,
        },
      ],
    });
  }
  deliver(0, '甲乙');
  deliver(3, '乙甲');
  deliver(3, '乙甲');
  deliver(15, '尾');
  recordDeliveredReadings(state, 'B', {
    speechPage: { turnId: 'speech-a', content: '🧪乙', offset: 5, view: 'message' },
  });
  const restored = structuredClone(state.deliveredReadings)!;
  const grants = (source: string, hash: string) => source === id && hash === artifactHash;
  const sources = projectDeliveredReadings(restored.A!, new Set(['speech-a']), grants, 512);
  expect(sources.readingPage).toEqual({ offset: 0, total: 2, nextOffset: null });
  expect(sources.ownReadPages).toEqual([
    {
      kind: 'source',
      id,
      artifactHash,
      byteRanges: [
        [0, 9],
        [15, 18],
      ],
    },
  ]);
  expect(projectDeliveredReadings(restored.A!, new Set(), () => false, 512)).toEqual({});
  expect(projectDeliveredReadings(restored.B!, new Set(), grants, 512)).toEqual({});
  expect(
    projectDeliveredReadings(restored.B!, new Set(['speech-a']), grants, 512).ownReadPages,
  ).toEqual([{ kind: 'speech', turnId: 'speech-a', view: 'message', codePointRanges: [[5, 7]] }]);
});

it('visits every disjoint range of an eligible original and excludes revoked entries before assigning offsets', () => {
  const ranges: [number, number][] = Array.from({ length: 63 }, (_, i) => [i * 10, i * 10 + 3]);
  const records: NonNullable<NonNullable<BilateralDialogueState['deliveredReadings']>['A']> = [
    { kind: 'source', id: 'source', artifactHash: 'c'.repeat(64), byteRanges: ranges },
    { kind: 'source', id: 'revoked', artifactHash: 'd'.repeat(64), byteRanges: [[2, 8]] },
    { kind: 'speech', turnId: 'previous-topic', view: 'message', codePointRanges: [[8, 19]] },
  ];
  const read = (offset: number, budget: number) =>
    projectDeliveredReadings(
      records,
      new Set(),
      (id, h) => id === 'source' && h === 'c'.repeat(64),
      budget,
      offset,
    );
  const received: [number, number][] = [];
  let offset: number | null = 0;
  do {
    const page = read(offset, 325);
    expect(Buffer.byteLength(canonicalJson(page))).toBeLessThanOrEqual(325);
    expect(page.readingPage).toMatchObject({ total: ranges.length, offset });
    expect(page.ownReadPages).toHaveLength(1);
    const part = page.ownReadPages![0]!;
    if (part.kind !== 'source') throw Error('Expected the authorized original');
    received.push(...part.byteRanges);
    const next = page.readingPage!.nextOffset;
    if (next !== null) expect(next).toBeGreaterThan(offset);
    offset = next;
  } while (offset !== null);
  expect(received.sort((a, b) => a[0] - b[0])).toEqual(ranges);
  expect(read(63, 325)).toEqual({});
  expect(read(0, 128)).toEqual({
    readingPage: { offset: 0, total: 63, nextOffset: 0, windowLimited: true },
  });
});

it('opens the issued reader directory, pages older originals in the same turn, and denies the peer access', () => {
  const f = branchFixture(3000);
  try {
    const task = f.current().view.task,
      taskId = task.id,
      workUnitId = 'reading-directory';
    const sources = Array.from({ length: 25 }, (_, i) => {
      const source: UserMessageRecord = {
        taskId,
        id: randomUUID(),
        sequence: i + 1,
        role: 'user',
        kind: 'supplement',
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        artifactHash: f.artifacts.put('甲是第' + i + '份资料的原始条件。').hash,
        operationId: null,
        turnId: null,
      };
      f.store.putRecord('user-message', source.id, source);
      return source;
    });
    f.engine.userReasoningStart({
      taskId,
      workUnitId,
      expectedRevision: task.revision,
      expectedOwnerEpoch: task.ownerEpoch,
      expectedRunId: null,
      question: '核对资料的共同条件。',
      maxCalls: 47,
      execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 2 },
      runPolicy: { maxSteps: 55 },
    });
    const unit = () => f.engine.userReasoningGet({ taskId, workUnitId }).unit;
    const send = (t: ReturnType<typeof f.issue>, body: unknown) => {
      expect(t.execution, unit().reason ?? '').toBeTruthy();
      f.settle(t, body as WorkProposal);
    };
    const packet = (t: ReturnType<typeof f.issue>) =>
      JSON.parse(
        JSON.parse(f.artifacts.read(t.turn!.requestArtifactHash).toString('utf8'))
          .request.prompt.split('\n')
          .at(-1),
      );
    send(f.issue(), {
      relation: 'START',
      affected: [],
      intent: {
        purpose: 'DIAGNOSE',
        stageGoal: 'EVALUATION',
        subject: '资料条件',
        deliverable: '评价已有条件',
        requirements: ['评价覆盖范围'],
      },
    });
    for (const source of sources)
      send(f.issue(), {
        recall: {
          kind: 'source',
          id: source.id,
          expectedArtifactHash: source.artifactHash,
          offsetBytes: 0,
          maxBytes: 4,
        },
      });
    let t = f.issue();
    const auto = packet(t);
    expect(auto.readingPage.nextOffset).toBeGreaterThan(0);
    expect(auto.readingPage.nextOffset).toBeLessThan(auto.readingPage.total);
    let offset: number | null = 0;
    const ids: string[] = [];
    let pageCount = 0;
    do {
      send(t, { readDiscussion: { kind: 'readings', offset } });
      t = f.issue();
      const p = packet(t);
      expect(t.turn?.reasoning?.dialogue?.position).toBe(1);
      expect(p.readingPage).toMatchObject({ offset, total: sources.length });
      for (const entry of p.ownReadPages) {
        expect(entry.byteRanges).toEqual([[0, 3]]);
        ids.push(entry.id);
      }
      pageCount++;
      const next = p.readingPage.nextOffset;
      if (next !== null) expect(next).toBeGreaterThan(offset);
      offset = next;
    } while (offset !== null);
    expect(pageCount).toBeGreaterThan(1);
    expect(ids.sort()).toEqual(sources.map((s) => s.id).sort());
    send(t, {
      proposal: {
        kind: 'candidate',
        version: 1,
        message: '核对公开条件。',
        frontier: { summary: '核对公开条件。', nextSteps: [], unresolved: [] },
      },
      points: [
        {
          id: 'known',
          kind: 'finding',
          text: '原件可分别查证。',
          basis: '推断',
          addresses: ['q1'],
          conditions: [],
          sources: [],
        },
      ],
      replies: [],
      followUps: [],
    });
    const peer = f.issue();
    expect(packet(peer).ownReadPages).toBeUndefined();
    expect(packet(peer).readingPage).toBeUndefined();
    send(peer, { readDiscussion: { kind: 'readings', offset: 0 } });
    expect(unit().reason).toBe('REASONING_DIALOGUE_INVALID');
    const before = unit();
    f.engine.userReasoningControl({
      taskId,
      workUnitId,
      expectedEpoch: before.epoch,
      expectedRevision: before.revision,
      action: 'ANSWER',
      message: '更换问题，评价城市平均温度。',
    });
    send(f.issue(), {
      relation: 'REPLACE',
      affected: [],
      intent: {
        purpose: 'DIAGNOSE',
        stageGoal: 'EVALUATION',
        subject: '平均温度',
        deliverable: '评价平均温度',
        requirements: ['说明时间窗'],
      },
    });
    const newTopic = f.issue();
    expect(newTopic.turn?.reasoning?.dialogue).toMatchObject({ seat: 'A', topicVersion: 2 });
    expect(packet(newTopic).readingPage).toBeUndefined();
    expect(unit().dialogue?.deliveredReadings).toBeUndefined();
  } finally {
    f.close();
  }
});
