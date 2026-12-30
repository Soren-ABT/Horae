import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { DialogueAnswer } from '../packages/contracts/src/reasoning-dialogue.js';
import type { StartUserReasoningInput } from '../packages/contracts/src/reasoning-assist.js';
import { nativeToolProposal } from '../packages/kernel/src/native-tool-proposal.js';
import { NATIVE_DIALOGUE_FUNCTION } from '../packages/kernel/src/native-dialogue-control.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import { createBilateralDialogueState } from '../packages/kernel/src/reasoning-dialogue.js';
import { ReasoningDialogueAuthority } from '../packages/kernel/src/reasoning-dialogue-authority.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { openStore } from '../packages/storage/src/index.js';
import type {
  UserMessageRecord,
  UserNextTurnResult,
  WorkProposal,
} from '../packages/contracts/src/user-task.js';
import {
  freezeDialogueHistory,
  projectDialogueHistory,
  readDialogueHistory,
} from '../packages/kernel/src/reasoning-dialogue-context.js';
import { setToolRuleLayer } from '../packages/kernel/src/tool-rule-state.js';
import { executeProjectTool } from '../packages/projects/src/index.js';
import { addBranchProject, branchFixture, proposal } from './helpers/backend-branches.js';

const fixtures: Array<ReturnType<typeof branchFixture>> = [];
afterEach(() => fixtures.splice(0).forEach((fixture) => fixture.close()));
function setup(native = false) {
  const fixture = branchFixture(500, native);
  fixtures.push(fixture);
  return fixture;
}
type Fixture = ReturnType<typeof setup>;

function storedMessage(
  e: Fixture,
  taskId: string,
  sequence: number,
  text: string,
  privateWork?: string,
) {
  const task = e.current(taskId).view.task;
  const ref = {
    id: randomUUID(),
    taskId,
    sequence,
    role: 'assistant',
    inputVersion: task.inputVersion,
    contractVersion: task.contractVersion,
    artifactHash: e.artifacts.put(text).hash,
    operationId: null,
    turnId: null,
    kind: 'answer',
    ...(privateWork ? { reasoningWorkUnitId: privateWork } : {}),
  } satisfies UserMessageRecord;
  e.store.putRecord('user-message', ref.id, ref);
  return ref;
}

describe('shared history for bilateral dialogue', () => {
  it('quotes both ends of a long user message and locates a literal match in the omitted middle', () => {
    const e = setup();
    const start = '请沿用我给的原始定义。';
    const middle = '边界[例].*🔎';
    const end = '最后评估只能用盲测集。';
    const text = start + '🧪旧讨论'.repeat(1300) + middle + '后半段'.repeat(900) + end;
    const source = { ...storedMessage(e, e.taskId, 1, text), role: 'user' as const };
    e.store.putRecord('user-message', source.id, source);
    const task = e.current().view.task;
    const snapshot = freezeDialogueHistory(e.store, e.artifacts, task);
    const packet = projectDialogueHistory(e.store, e.artifacts, task, snapshot, 3000);
    const entry = packet.entries.find((x) => x.id === source.id)!;
    expect(packet.hasMore).toBe(true);
    expect(entry.content).toBeUndefined();
    expect(entry.excerpts?.[0]?.content).toContain(start);
    expect(entry.excerpts?.at(-1)?.content).toContain(end);
    expect(canonicalJson(packet)).not.toContain(middle);
    expect(Buffer.byteLength(canonicalJson(packet))).toBeLessThanOrEqual(3000);
    for (const excerpt of entry.excerpts!) {
      expect(
        readDialogueHistory(e.store, e.artifacts, task, snapshot, {
          kind: 'source',
          id: source.id,
          expectedArtifactHash: source.artifactHash,
          offsetBytes: excerpt.offsetBytes,
          maxBytes: Buffer.byteLength(excerpt.content),
        }),
      ).toMatchObject({ content: excerpt.content });
    }
    const search = readDialogueHistory(e.store, e.artifacts, task, snapshot, {
      kind: 'history',
      query: middle,
      offset: 0,
    });
    if (search.kind !== 'history') throw Error('Expected the history directory');
    const hit = search.entries.find((x) => x.id === source.id)!;
    expect(hit.matchOffsetBytes).toBe(Buffer.byteLength(text.slice(0, text.indexOf(middle))));
    expect(
      readDialogueHistory(e.store, e.artifacts, task, snapshot, {
        kind: 'source',
        id: hit.id,
        expectedArtifactHash: hit.artifactHash!,
        offsetBytes: hit.matchOffsetBytes!,
        maxBytes: Buffer.byteLength(middle),
      }),
    ).toMatchObject({ content: middle });
  });

  it('freezes the complete public conversation and retrieves the last UTF-8 page of an old source', () => {
    const e = setup();
    const early = '内容🧪\n'.repeat(1700) + '历史原文末尾标记';
    const source = storedMessage(e, e.taskId, 1, early);
    for (let index = 2; index <= 45; index++)
      storedMessage(e, e.taskId, index, '公开对话 ' + index);
    storedMessage(e, e.taskId, 46, '第一个助手的私有对话', 'private-unit');
    const task = e.current().view.task;
    const snapshot = freezeDialogueHistory(e.store, e.artifacts, task);
    const restored = JSON.parse(canonicalJson(snapshot)) as typeof snapshot;
    const search = readDialogueHistory(e.store, e.artifacts, task, restored, {
      kind: 'history',
      offset: 0,
      query: '历史原文末尾标记',
    });
    expect(search.kind).toBe('history');
    if (search.kind !== 'history') throw Error('Missing history search result');
    expect(search.entries.map((entry) => entry.id)).toEqual([source.id]);
    const firstPacket = projectDialogueHistory(e.store, e.artifacts, task, restored, 3500);
    expect(firstPacket.total).toBe(45);
    expect(firstPacket.hasMore).toBe(true);
    expect(firstPacket.visibleSourceIds).not.toContain(source.id);
    const fullPacket = projectDialogueHistory(e.store, e.artifacts, task, restored, 48 * 1024);
    expect(fullPacket.entries.map((entry) => entry.content)).toContain(early);
    expect(fullPacket.hasMore).toBe(false);
    expect(canonicalJson(fullPacket)).not.toContain('第一个助手的私有对话');
    let offset: number | null = 0;
    let recovered = '';
    while (offset !== null) {
      const page = readDialogueHistory(e.store, e.artifacts, task, restored, {
        kind: 'source',
        id: source.id,
        expectedArtifactHash: source.artifactHash,
        offsetBytes: offset,
        maxBytes: 8192,
      });
      if (page.kind !== 'source') throw Error('Missing original source page');
      recovered += page.content;
      offset = page.nextOffsetBytes;
    }
    expect(recovered).toBe(early);
    expect(
      readDialogueHistory(e.store, e.artifacts, task, restored, { kind: 'history', offset: 36 }),
    ).toMatchObject({ total: 45, entries: Array.from({ length: 9 }, () => expect.anything()) });
  });

  it('retains a branch prefix once and confines project reads to the branch grant', () => {
    const e = setup();
    addBranchProject(e, { 'note.txt': '旧原件中的正文' });
    storedMessage(e, e.taskId, 1, '父对话共同前缀');
    storedMessage(e, e.taskId, 2, '父对话后来内容');
    const child = randomUUID();
    const sibling = randomUUID();
    for (const taskId of [child, sibling]) {
      e.engine.userFork({
        requestId: randomUUID(),
        taskId: e.taskId,
        forkTaskId: taskId,
        expectedRevision: e.current().view.task.revision,
        throughSequence: 1,
        budgetLimit: 500,
      });
    }
    storedMessage(e, child, 2, '本分支消息');
    storedMessage(e, sibling, 2, '兄弟分支消息');
    const task = e.current(child).view.task;
    const history = freezeDialogueHistory(e.store, e.artifacts, task);
    const visible = projectDialogueHistory(e.store, e.artifacts, task, history, 8192);
    expect(visible.entries.map((entry) => entry.content)).toEqual(['父对话共同前缀', '本分支消息']);
    const file = history.materials.find((entry) => entry.label === 'note.txt')!;
    const recall = {
      kind: 'source' as const,
      id: file.id,
      expectedArtifactHash: file.artifactHash!,
      offsetBytes: 0,
      maxBytes: 8192,
    };
    expect(readDialogueHistory(e.store, e.artifacts, task, history, recall)).toMatchObject({
      id: file.id,
      content: '旧原件中的正文',
    });
    setToolRuleLayer(e.store, task.id, {
      scope: 'TASK',
      expectedRevision: 0,
      text: 'deny project.read path note.txt',
    });
    expect(() => readDialogueHistory(e.store, e.artifacts, task, history, recall)).toThrow(
      /currently authorized/,
    );
    e.store.putRecord('task', task.id, {
      ...task,
      authorizationVersion: task.authorizationVersion + 1,
    });
    expect(() => readDialogueHistory(e.store, e.artifacts, task, history, recall)).toThrow(
      /authorization has changed/,
    );
  });
});

function restoreLegacyDialogue(
  e: Fixture,
  maxCalls = 8,
  verification?: Extract<
    StartUserReasoningInput['execution'],
    { kind: 'BILATERAL_DIALOGUE' }
  >['verification'],
  minDiscussionRounds?: number,
) {
  const { view, run } = e.current();
  const model = {
    connectionId: e.input.connectionId,
    connectionRevision: e.input.connectionRevision,
    maxOutputTokens: e.input.maxOutputTokens,
    priceProfile: e.input.priceProfile,
  };
  const workUnitId = randomUUID();
  // Seed the persisted v1 state at the admission boundary. All subsequent turns,
  // recovery, authorization, and billing use the real engine.
  const legacy = vi
    .spyOn(ReasoningDialogueAuthority.prototype, 'prepare')
    .mockImplementationOnce(function (
      this: ReasoningDialogueAuthority,
      task,
      input,
      selected,
      slot,
      _run,
      freeze,
    ) {
      const dialogue = createBilateralDialogueState(
        { purpose: 'EXPLORE', minDiscussionRounds },
        { A: selected.a ? freeze(selected.a) : slot, B: selected.b ? freeze(selected.b) : slot },
      );
      dialogue.admissionHistoryHash = this.freezeDialogueHistory(task, input.consumer?.scopeId);
      if (verification) {
        const { model: verifier, ...request } = verification;
        dialogue.verification = { ...request, slot: verifier ? freeze(verifier) : slot };
      }
      return dialogue;
    });
  try {
    e.engine.userReasoningStart({
      taskId: e.taskId,
      workUnitId,
      expectedRevision: view.task.revision,
      expectedOwnerEpoch: view.task.ownerEpoch,
      expectedRunId: run!.id,
      question: 'What explains the shared-equipment scheduling constraint?',
      maxCalls,
      ...(run?.state === 'STOPPED' ? { runPolicy: { maxSteps: maxCalls } } : {}),
      execution: {
        kind: 'BILATERAL_DIALOGUE',
        purpose: 'EXPLORE',
        a: model,
        b: model,
        ...(minDiscussionRounds === undefined ? {} : { minDiscussionRounds }),
        ...(verification ? { verification } : {}),
      },
    });
  } finally {
    legacy.mockRestore();
  }
  return () => e.engine.userReasoningGet({ taskId: e.taskId, workUnitId });
}

function answer(message: string, sources: string[], replies: DialogueAnswer['replies'] = []) {
  return {
    proposal: proposal('candidate', message),
    points: [
      {
        id: 'point',
        kind: 'finding',
        text: message,
        basis: sources.length ? '原件' : '推断',
        sources,
        conditions: ['Only for public source constraints.'],
      },
    ],
    replies,
    followUps: [],
  } as unknown as WorkProposal;
}

function requestBody(e: Fixture, result: UserNextTurnResult) {
  if (!result.turn) throw Error('The kernel did not issue a dialogue turn');
  return JSON.parse(e.artifacts.read(result.turn.requestArtifactHash).toString('utf8')) as {
    prompt?: string;
    request?: { prompt?: string; native?: { body: unknown } };
  };
}

function rootPacket(e: Fixture, root: UserNextTurnResult) {
  const prompt = requestBody(e, root).request?.prompt ?? '';
  return JSON.parse(prompt.split('BEGIN_TASK_PACKET\n').at(-1)!.split('\nEND_TASK_PACKET')[0]!);
}

describe('complete discussions through the root engine', () => {
  it.each(['AUTO', 'MANUAL'] as const)(
    'uses the actual single-turn run to identify direct replies in %s mode',
    (mode) => {
      const e = setup();
      e.engine.userReasoningPolicyConfigure({
        taskId: e.taskId,
        expectedRevision: e.current().view.task.revision,
        mode,
        reason: 'Check the recorded participants in this reply',
        dialogue: { enabled: true, maxDiscussionRounds: 1, maxCalls: 4, maxBudgetMicroUsd: 390 },
      });
      e.start(e.taskId, 12);
      const issued = e.issue();
      e.settle(issued, proposal('candidate', 'Both assistants agree.'));
      const delivered = e.current().messages.find((message) => message.turnId === issued.turn!.id);
      expect(delivered?.directDialogueReply).toBe(mode === 'AUTO' ? true : undefined);
      expect(delivered?.excerpt).toBe('Both assistants agree.');
    },
  );

  it.each([
    { mode: 'OFF', steps: 28 },
    { mode: 'MANUAL', steps: 28 },
    { mode: 'AUTO', steps: 5 },
  ])('does not offer automation for $mode with $steps steps', ({ mode, steps }) => {
    const e = setup();
    e.engine.userReasoningPolicyConfigure({
      taskId: e.taskId,
      expectedRevision: e.current().view.task.revision,
      mode,
      dialogue: { enabled: mode === 'AUTO', maxDiscussionRounds: 4 },
      reason: 'Test the automatic dispatch boundary',
    });
    e.start(e.taskId, steps);
    expect(rootPacket(e, e.issue()).dialogueRequest).toBeUndefined();
    expect(e.engine.userReasoningList({ taskId: e.taskId }).total).toBe(0);
  });

  it('retains completed exchanges when the user supplies a new premise', () => {
    const e = setup();
    e.start(e.taskId, 25);
    const read = restoreLegacyDialogue(e, 20, undefined, 4);
    const a = e.issue();
    e.settle(a, answer('Earlier position for M03', []));
    const b = e.issue();
    e.settle(b, answer('Earlier alternative for M03', []));
    const agree = (target: string) => ({
      target,
      disposition: 'ACCEPT' as const,
      reason: 'Accept its stated scope',
    });
    const ref = a.turn!.id + '#point';
    for (const peerRef of [b.turn!.id + '#point', ref]) {
      e.settle(e.issue(), {
        ...answer('Earlier revision', [], [agree(peerRef)]),
        discussion: { status: 'RESOLVED', agreedRefs: [ref] },
      } as WorkProposal);
    }
    const sealed = read();
    expect(sealed.allowedActions.answer).toBe(true);
    const corrected = e.engine.userReasoningControl({
      taskId: e.taskId,
      workUnitId: sealed.unit.workUnitId,
      expectedRevision: sealed.unit.revision,
      expectedEpoch: sealed.unit.epoch,
      action: 'ANSWER',
      message: 'The shared equipment is unavailable after noon.',
    });
    expect(corrected.unit.dialogue?.discussion).toMatchObject({
      completedBeforeSupplement: 1,
      results: [],
    });
    expect(corrected.unit.dialogueInterventions?.[0]?.discussionResults).toMatchObject([
      { number: 1 },
    ]);
    const firstAfterCorrection = e.issue();
    const next = canonicalJson(requestBody(e, firstAfterCorrection));
    expect(next).toContain('The shared equipment is unavailable after noon.');
    expect(next).not.toContain('Earlier position for M03');
    e.settle(firstAfterCorrection, answer('Use the morning availability constraint', []));
    expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
  });

  it.each(['MANUAL', 'STANDALONE'] as const)(
    'seals four exchanges and hands the final shared point to the main answer in %s',
    (mode) => {
      const e = setup();
      e.start(e.taskId, mode === 'STANDALONE' ? 1 : 28);
      const root = e.issue();
      expect(rootPacket(e, root).dialogueRequest).toBeUndefined();
      e.settle(root, proposal('progress', 'The main conversation already discussed M03.'));
      restoreLegacyDialogue(e, 24, undefined, 4);

      let workUnitId = '';
      let previous = '';
      const agree = (target: string) => ({
        target,
        disposition: 'ACCEPT' as const,
        reason: 'Mutual exclusion applies to both routes.',
      });
      for (let number = 1; number <= 4; number++) {
        const openingA = e.issue();
        expect(
          openingA.turn,
          `Discussion ${number}: ${openingA.run.reason}, ${openingA.view.task.stopReason}`,
        ).not.toBeNull();
        workUnitId = openingA.turn!.reasoning!.workUnitId;
        expect(openingA.turn!.reasoning!.dialogue).toMatchObject({ phase: 'DRAFT', seat: 'A' });
        const openingBody = canonicalJson(requestBody(e, openingA));
        expect(openingBody).toContain('保持你自己的思考');
        if (previous) expect(openingBody).toContain(previous);
        const seed = `Schedule M03 exclusively in discussion ${number}`;
        e.settle(openingA, answer(seed, []));
        const openingB = e.issue();
        expect(openingB.turn!.reasoning!.dialogue).toMatchObject({ phase: 'DRAFT', seat: 'B' });
        expect(canonicalJson(requestBody(e, openingB))).not.toContain(seed);
        e.settle(openingB, answer(`Compare the two routes for discussion ${number}`, []));
        const agreedRef = openingA.turn!.id + '#point';
        const reviewedA = e.issue();
        expect(reviewedA.turn!.reasoning!.dialogue).toMatchObject({ phase: 'RESPOND', seat: 'A' });
        expect(canonicalJson(requestBody(e, reviewedA))).toContain(seed);
        expect(canonicalJson(requestBody(e, reviewedA))).toContain(
          `Compare the two routes for discussion ${number}`,
        );
        e.settle(reviewedA, {
          ...answer(
            `A revises the route in discussion ${number}`,
            [],
            [agree(openingB.turn!.id + '#point')],
          ),
          discussion: { status: 'RESOLVED', agreedRefs: [agreedRef] },
        } as WorkProposal);
        const reviewedB = e.issue();
        expect(reviewedB.turn!.reasoning!.dialogue).toMatchObject({ phase: 'RESPOND', seat: 'B' });
        expect(canonicalJson(requestBody(e, reviewedB))).not.toContain(
          `A revises the route in discussion ${number}`,
        );
        e.settle(reviewedB, {
          ...answer(`B revises the route in discussion ${number}`, [], [agree(agreedRef)]),
          discussion: { status: 'RESOLVED', agreedRefs: [agreedRef] },
        } as WorkProposal);
        const { unit } = e.engine.userReasoningGet({ taskId: e.taskId, workUnitId });
        expect(unit.dialogue?.discussion?.results).toHaveLength(number);
        expect(unit.dialogue?.discussion?.results.at(-1)?.agreedRefs).toEqual([agreedRef]);
        expect(unit.state === 'RETURNED').toBe(number === 4);
        previous = seed;
      }

      const returned = e.engine.userReasoningGet({ taskId: e.taskId, workUnitId }).unit;
      expect(returned.origin).toBe('MANUAL');
      if (mode === 'STANDALONE') {
        const { view, state } = e.current();
        e.engine.userSubmitMessage({
          taskId: e.taskId,
          submissionId: 'continue-complete-discussion',
          expectedInputVersion: view.task.inputVersion,
          expectedContractVersion: view.task.contractVersion,
          expectedAuthorizationVersion: view.task.authorizationVersion,
          expectedOwnerEpoch: view.task.ownerEpoch,
          expectedRunId: state.runId,
          intent: 'ADVANCE',
          message: 'Use the discussion to answer the scheduling question.',
          runPolicy: { maxSteps: 3 },
        });
      }
      const main = e.issue();
      const packet = rootPacket(e, main);
      expect(main.turn?.reasoning).toBeUndefined();
      expect(packet.dialogueReports?.[0]).toMatchObject({
        workUnitId,
        reportArtifactHash: returned.dialogue?.reportArtifactHash,
        report: {
          discussionResults: [{ number: 4 }],
          points: expect.arrayContaining([
            expect.objectContaining({
              text: previous,
              conditions: ['Only for public source constraints.'],
            }),
          ]),
        },
      });
      expect(canonicalJson(packet.dialogueReports)).not.toContain(
        'Schedule M03 exclusively in discussion 1',
      );
      e.settle(
        main,
        proposal('candidate', 'Use one exclusive M03 allocation under the public constraints.'),
      );
      expect(
        e.engine.userReasoningGet({ taskId: e.taskId, workUnitId }).unit.dialogue?.deliveredTurnId,
      ).toBe(main.turn!.id);
      expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
    },
  );
});

describe('bilateral dialogue through the root engine', () => {
  it('preserves the first receipt across disk recovery and replaces only an unreleased peer call', () => {
    const e = setup();
    e.start(e.taskId, 16);
    const get = restoreLegacyDialogue(e, 6);
    const a = e.issue();
    e.settle(a, answer('A paid and saved', []));
    const b = e.issue();
    const before = get().unit;
    const disk = openStore(e.directory);
    try {
      const restarted = new Engine(disk, e.artifacts, e.owner);
      restarted.recoverUserRuns();
      const getAfter = () =>
        restarted.userReasoningGet({
          taskId: e.taskId,
          workUnitId: before.workUnitId,
        });
      const pause = getAfter();
      expect(pause.run?.state).toBe('PAUSED');
      expect(pause.unit.dialogue?.rounds[0]?.replies.A?.turnId).toBe(a.turn!.id);
      expect(pause.usage.spent).toBe(10);
      restarted.userResume({
        taskId: e.taskId,
        runId: before.sourceRunId,
        expectedRevision: pause.view.task.revision,
      });
      const afterRun = getAfter();
      restarted.userReasoningControl({
        taskId: e.taskId,
        workUnitId: before.workUnitId,
        action: 'RESUME',
        expectedRevision: afterRun.unit.revision,
        expectedEpoch: afterRun.unit.epoch,
      });
      const peer = restarted.userNextTurn({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: pause.view.task.ownerEpoch,
        runId: before.sourceRunId,
      });
      expect(peer.turn?.reasoning?.dialogue).toMatchObject({
        seat: 'B',
        phase: 'DRAFT',
        snapshotHash: a.turn!.reasoning!.dialogue!.snapshotHash,
      });
      expect(peer.turn?.operationId).not.toBe(b.turn!.operationId);
      expect(canonicalJson(requestBody(e, peer))).not.toContain('A paid and saved');
    } finally {
      disk.close();
    }
  });

  it('records a correction between sealed exchanges and a fresh round without carrying old replies into it', () => {
    const e = setup();
    e.start(e.taskId, 16);
    const get = restoreLegacyDialogue(e, 12);
    const a = e.issue();
    e.settle(a, answer('Old draft by A', []));
    const b = e.issue();
    e.settle(b, answer('Old draft by B', []));
    e.settle(e.issue(), answer('Unpaired old critique by A', []));
    const late = e.issue();
    e.engine.modelRelease({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.current().view.task.ownerEpoch,
      operationId: late.turn!.operationId,
    });
    const current = get().unit;
    const amended = e.engine.userReasoningControl({
      taskId: e.taskId,
      workUnitId: current.workUnitId,
      action: 'ANSWER',
      expectedRevision: current.revision,
      expectedEpoch: current.epoch,
      message: 'Correction: M03 allows one job at a time.',
    });
    expect(amended.unit.epoch).toBeGreaterThan(current.epoch);
    expect(amended.unit.dialogueInterventions).toEqual([
      {
        supplementId: amended.unit.userMessages![0]!.id,
        rounds: [
          expect.objectContaining({
            phase: 'DRAFT',
            replies: {
              A: expect.objectContaining({ turnId: a.turn!.id }),
              B: expect.objectContaining({ turnId: b.turn!.id }),
            },
          }),
        ],
      },
    ]);
    e.finish(late, answer('Old response from B', []));
    const refreshed = e.issue();
    expect(refreshed.turn?.reasoning?.dialogue).toMatchObject({ seat: 'A', phase: 'DRAFT' });
    const body = canonicalJson(requestBody(e, refreshed));
    expect(body).toContain('M03 allows one job at a time.');
    expect(body).not.toContain('Old draft by A');
    expect(body).not.toContain('Unpaired old critique by A');
    expect(body).not.toContain('Old response from B');
    expect(get().usage.spent).toBe(40);
    expect(get().unit.dialogue?.reportArtifactHash).toBeUndefined();
    e.settle(refreshed, answer('Revised draft by A', []));
    expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
    const disk = openStore(e.directory);
    try {
      const reopened = new Engine(disk, e.artifacts, e.owner).userReasoningGet({
        taskId: e.taskId,
        workUnitId: current.workUnitId,
      });
      expect(reopened.unit.dialogueInterventions).toEqual(amended.unit.dialogueInterventions);
      expect(reopened.unit.userMessages).toEqual(amended.unit.userMessages);
    } finally {
      disk.close();
    }
  });

  it('advertises and admits the ordinary root auto request only under the dialogue policy', () => {
    const e = setup();
    e.engine.userReasoningPolicyConfigure({
      taskId: e.taskId,
      expectedRevision: e.current().view.task.revision,
      mode: 'AUTO',
      reason: 'Permit one focused bilateral episode',
      dialogue: { enabled: true, maxDiscussionRounds: 50, maxCalls: 4, maxBudgetMicroUsd: 390 },
    });
    e.start(e.taskId, 6);
    const root = e.issue();
    const prompt = requestBody(e, root).request?.prompt ?? '';
    const packet = JSON.parse(
      prompt.split('BEGIN_TASK_PACKET\n').at(-1)!.split('\nEND_TASK_PACKET')[0]!,
    );
    const consumer = packet.dialogueRequest.consumer;
    e.settle(root, {
      ...proposal('progress', 'Compare the pairwise routes first'),
      kind: 'request_reasoning',
      requestReasoning: {
        question: 'Which route is supported under M03?',
        reason: 'The unresolved resource constraint could reverse the recommended route',
        premiseVersion: consumer.premiseVersion,
        dialogue: {
          purpose: 'EXPLORE',
          dependsOnResult: true,
          intent: {
            purpose: 'EXPLORE',
            stageGoal: 'OPTIONS',
            subject: 'M03',
            deliverable: '可行的调度路线',
            requirements: ['处理共享设备约束'],
          },
          alternatives: ['同一时刻占用需要串行', '时间窗分离时可并行'],
        },
      },
    } as WorkProposal);
    const first = e.issue();
    expect(first.turn?.reasoning?.dialogue).toMatchObject({ seat: 'A', phase: 'DRAFT' });
    const selected = { taskId: e.taskId, workUnitId: first.turn!.reasoning!.workUnitId };
    expect(e.engine.userReasoningGet(selected).unit.origin).toBe('AUTO');
    const updated = e.engine.userReasoningPolicyConfigure({
      taskId: e.taskId,
      expectedRevision: e.current().view.task.revision,
      mode: 'AUTO',
      reason: 'Apply a new cap to future discussions',
      dialogue: { enabled: true, maxDiscussionRounds: 5, maxCalls: 4, maxBudgetMicroUsd: 390 },
    });
    expect(updated.effect).toBeNull();
    expect(e.engine.userReasoningGet(selected).unit).toMatchObject({
      autoPolicyRevision: updated.policy.revision,
      dialogue: { discussion: { maximumRounds: 50 } },
    });
  });

  it('admits the declared native dialogue request only when judgments change the decision', () => {
    const e = setup(true);
    e.engine.userReasoningPolicyConfigure({
      taskId: e.taskId,
      expectedRevision: e.current().view.task.revision,
      mode: 'AUTO',
      reason: 'Compare two genuine alternatives',
      dialogue: { enabled: true, maxDiscussionRounds: 1, maxCalls: 4, maxBudgetMicroUsd: 390 },
    });
    e.start(e.taskId, 8);
    const issued = (turn: UserNextTurnResult) => {
      const request = requestBody(e, turn).request!;
      const body = request.native!.body as { instructions: string; tools: { name: string }[] };
      expect(body.instructions).toContain('可直接验证的事实和例行执行留在主线');
      expect(body.instructions).toMatch(
        /不把自己的推演写成两位助手的发言|只以自己的名义回答，简要说明本次未进行双席核对/,
      );
      expect(body.instructions).toContain(NATIVE_DIALOGUE_FUNCTION);
      expect(body.instructions).not.toContain('复制 dialogueRequest.consumer.premiseVersion');
      expect(body.instructions).not.toContain('"kind":"request_reasoning"');
      const envelope = nativeToolProposal(
        {
          version: 1,
          provider: 'openai',
          items: [],
          calls: [
            {
              name: NATIVE_DIALOGUE_FUNCTION,
              id: 'ask',
              providerId: 'ask',
              arguments: {
                question: '是否需要串行排程？',
                reason: '共享设备时段可能相互重叠。',
                dialogue: {
                  purpose: 'DIAGNOSE',
                  dependsOnResult: true,
                  intent: {
                    purpose: 'DIAGNOSE',
                    stageGoal: 'DECISION',
                    subject: '共享设备',
                    deliverable: '排程',
                    requirements: ['判断能否并行'],
                  },
                  alternatives: ['串行排程', '串行排程'],
                },
              },
            },
          ],
        },
        request.prompt,
        false,
        body.tools.map((tool) => tool.name),
      )!;
      expect(envelope.requestReasoning!.premiseVersion).toEqual(
        rootPacket(e, turn).dialogueRequest.consumer.premiseVersion,
      );
      return envelope;
    };
    const root = e.issue();
    e.settle(root, issued(root));
    const retry = e.issue();
    expect(rootPacket(e, retry).dialogueRequest.lastDeclined.reason).toBe(
      'REASONING_DECISION_UNCHANGED',
    );
    const envelope = issued(retry),
      request = envelope.requestReasoning!;
    envelope.message = '比较两种排程';
    envelope.frontier.summary = '设备时段可能重叠';
    request.question = '是否需要串行排程？';
    request.reason = '共享时段是否重叠会改变可并行性';
    Object.assign(request.dialogue!.intent!, {
      subject: '共享设备时段',
      deliverable: '可用排程',
      requirements: ['判断是否能并行'],
    });
    request.dialogue!.alternatives = ['占用同一时段时串行排程', '时段完全分离时独立排程'];
    e.settle(retry, envelope);
    const first = e.issue();
    expect(first.turn?.reasoning?.dialogue).toMatchObject({ seat: 'A', phase: 'DRAFT' });
    expect(
      e.engine.userReasoningGet({ taskId: e.taskId, workUnitId: first.turn!.reasoning!.workUnitId })
        .unit.origin,
    ).toBe('AUTO');
  });

  it('tells the root once when both consequences are identical and admits a genuine mathematical distinction', () => {
    const e = setup();
    e.engine.userReasoningPolicyConfigure({
      taskId: e.taskId,
      expectedRevision: e.current().view.task.revision,
      mode: 'AUTO',
      reason: 'Check when a disputed domain changes the deliverable',
      dialogue: { enabled: true, maxCalls: 4, maxBudgetMicroUsd: 390 },
    });
    e.start(e.taskId, 12);
    const request = (turn: UserNextTurnResult, alternatives: [string, string]) =>
      ({
        ...proposal('progress', 'Check whether equality changes the proposed domain'),
        kind: 'request_reasoning',
        requestReasoning: {
          question: '批准的公式是否覆盖边界值？',
          reason: '边界值决定论文结论的适用范围。',
          premiseVersion: rootPacket(e, turn).dialogueRequest.consumer.premiseVersion,
          dialogue: {
            purpose: 'DIAGNOSE',
            dependsOnResult: true,
            intent: {
              purpose: 'DIAGNOSE',
              stageGoal: 'EVALUATION',
              subject: '公式定义域',
              deliverable: '说明边界值是否可取',
              requirements: ['核对等号成立的条件'],
            },
            alternatives,
          },
        },
      }) as WorkProposal;
    const first = e.issue();
    e.settle(first, request(first, ['保留 x < 1。', '保留  x < 1']));
    expect(e.engine.userReasoningList({ taskId: e.taskId }).total).toBe(0);
    const next = e.issue();
    expect(rootPacket(e, next).dialogueRequest.lastDeclined).toEqual({
      turnId: first.turn!.id,
      reason: 'REASONING_DECISION_UNCHANGED',
    });
    expect(requestBody(e, next).request?.prompt).toContain('同一结论改写措辞');
    e.settle(next, proposal('progress', 'Inspect the stated inequality first'));
    expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
    const repaired = e.issue();
    expect(rootPacket(e, repaired).dialogueRequest.lastDeclined).toBeUndefined();
    expect(requestBody(e, repaired).request?.prompt).not.toContain('同一结论改写措辞');
    e.settle(repaired, request(repaired, ['保留 x < 1', '保留 x ≤ 1']));
    const seat = e.issue();
    expect(seat.turn?.reasoning?.dialogue?.seat).toBe('A');
    expect(canonicalJson(requestBody(e, seat))).not.toContain('lastDeclined');
    expect(e.engine.userReasoningList({ taskId: e.taskId }).total).toBe(1);
  });

  it('includes an authorized main-conversation tool result and its original version', () => {
    const e = setup();
    addBranchProject(e);
    e.start(e.taskId, 15);
    e.settle(e.issue(), {
      ...proposal('tool', 'Read the authorized original.'),
      tool: {
        name: 'project.read',
        arguments: { path: 'facts.txt', offsetBytes: 0, maxBytes: 1024 },
      },
    });
    const release = e.release();
    const request = release.request;
    const descriptor = release.descriptor;
    if (!request || !descriptor || !('summary' in descriptor))
      throw Error('No project read issued');
    const result = executeProjectTool(e.directory, descriptor.summary, descriptor.call);
    const resultArtifactHash = e.artifacts.put(canonicalJson(result)).hash;
    e.engine.userToolResult({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.current().view.task.ownerEpoch,
      requestId: request.id,
      receiptArtifactHash: e.artifacts.put(
        canonicalJson({
          version: 1,
          requestId: request.id,
          attemptId: request.attemptId,
          argsHash: request.argsHash,
          snapshotId: request.snapshotId,
          manifestHash: request.manifestHash,
          resultArtifactHash,
          executorVersion: 'project-readonly-v1',
        }),
      ).hash,
    });
    e.settle(e.issue(), proposal('progress', 'I read the original before forming the hypothesis.'));
    restoreLegacyDialogue(e);
    const first = canonicalJson(requestBody(e, e.issue()));
    expect(first).toContain('source-token: read-only project content');
    expect(first).toContain(resultArtifactHash);
  });

  it('requests omitted history from a native turn without leaking the read into the other seat', () => {
    const e = setup(true);
    const source = storedMessage(
      e,
      e.taskId,
      1,
      'Long main history\n'.repeat(7000) + 'Authoritative constraint: shared capacity equals two.',
    );
    e.start(e.taskId, 15);
    restoreLegacyDialogue(e);
    const nativeBody = (issued: UserNextTurnResult) => {
      const body = requestBody(e, issued).request?.native?.body as {
        instructions: string;
        input: Array<{ role: string; content: string }>;
      };
      expect(body.instructions).toContain('保持你自己的思考');
      expect(body.input.map((message) => message.role)).toEqual(['user']);
      return JSON.parse(body.input[0]!.content) as {
        seat: 'A' | 'B';
        history: { hasMore: boolean; visibleSourceIds: string[] };
        readPages: Array<{ id: string; content: string }>;
      };
    };
    const initial = e.issue();
    const first = nativeBody(initial);
    expect(first.seat).toBe('A');
    expect(first.history.hasMore).toBe(true);
    expect(first.history.visibleSourceIds).not.toContain(source.id);
    e.settle(initial, {
      recall: {
        kind: 'source',
        id: source.id,
        expectedArtifactHash: source.artifactHash,
        offsetBytes: 'Long main history\n'.length * 7000,
        maxBytes: 128,
      },
    } as unknown as WorkProposal);
    const afterRead = e.issue();
    const recalled = nativeBody(afterRead);
    expect(recalled.seat).toBe('A');
    expect(recalled.readPages).toMatchObject([
      { id: source.id, content: 'Authoritative constraint: shared capacity equals two.' },
    ]);
    expect(recalled.history).toEqual(first.history);
    e.settle(afterRead, answer('A uses the omitted source', [source.id]));
    const peer = nativeBody(e.issue());
    expect(peer.seat).toBe('B');
    expect(peer.readPages).toEqual([]);
    expect(peer.history).toEqual(first.history);
    expect(canonicalJson(peer)).not.toContain('A uses the omitted source');
  });

  it('shares prior root messages, seals each pair, and hands off one report', () => {
    const e = setup();
    e.start(e.taskId, 15);
    e.settle(e.issue(), proposal('progress', 'Previous main assistant analysis about M03'));
    const old = e.current().messages.at(-1)!;
    const get = restoreLegacyDialogue(e, 6);
    const first = e.issue();
    const firstBody = canonicalJson(requestBody(e, first));
    expect(first.turn!.reasoning!.dialogue).toMatchObject({ phase: 'DRAFT', seat: 'A' });
    expect(firstBody).toContain('保持你自己的思考');
    expect(firstBody).toContain('Previous main assistant analysis about M03');
    e.settle(first, answer('A coherent first draft', [old.id]));
    const second = e.issue();
    expect(second.turn!.reasoning!.dialogue).toMatchObject({
      phase: 'DRAFT',
      seat: 'B',
      snapshotHash: first.turn!.reasoning!.dialogue!.snapshotHash,
    });
    expect(canonicalJson(requestBody(e, second))).not.toContain('A coherent first draft');
    e.settle(second, answer('B coherent first draft', [old.id]));
    for (const phase of ['CRITIQUE', 'RESPOND']) {
      expect(get().unit.dialogue?.reportArtifactHash).toBeUndefined();
      for (const seat of ['A', 'B']) {
        const issued = e.issue();
        expect(issued.turn!.reasoning!.dialogue).toMatchObject({ phase, seat });
        const body = canonicalJson(requestBody(e, issued));
        expect(body).toContain('A coherent first draft');
        expect(body).toContain('B coherent first draft');
        e.settle(issued, answer(seat + ' finds conditional feasibility', [old.id]));
      }
    }
    expect(get().unit.dialogue?.outcome?.kind).toBe('CONVERGED');
    expect(get().unit.dialogue?.reportArtifactHash).toBeDefined();
    const main = e.issue();
    expect(main.turn!.reasoning).toBeUndefined();
    expect(canonicalJson(requestBody(e, main))).toContain('finds conditional feasibility');
    const repeated = e.issue();
    expect(repeated.turn?.id).toBe(main.turn!.id);
    e.settle(
      main,
      proposal(
        'candidate',
        'Retain conditional feasibility and the small integer programming comparison.',
      ),
    );
    const completed = get().unit.dialogue!;
    const retention = planArtifactRetention(e.store, e.artifacts);
    expect(retention.blockers).toEqual([]);
    const retained = new Set(retention.retained.map(({ hash }) => hash));
    expect(retained.has(completed.reportArtifactHash!)).toBe(true);
    expect(retained.has(old.artifactHash)).toBe(true);
    for (const round of completed.rounds) {
      expect(retained.has(round.snapshotHash!)).toBe(true);
      expect(retained.has(round.replies.A!.artifactHash)).toBe(true);
      expect(retained.has(round.replies.B!.artifactHash)).toBe(true);
    }
  });

  it.each([false, true])(
    'continues a completed manual report in the root conversation with rule change %s',
    (ruleChanged) => {
      const e = setup(true);
      e.start(e.taskId, 1);
      e.settle(e.issue(), proposal('progress', 'Prior root reply'));
      expect(e.current().run?.state).toBe('STOPPED');
      const get = restoreLegacyDialogue(e, 6);
      for (const phase of ['DRAFT', 'CRITIQUE', 'RESPOND'])
        for (const seat of ['A', 'B']) {
          const issued = e.issue();
          expect(issued.turn!.reasoning!.dialogue).toMatchObject({ phase, seat });
          e.settle(issued, answer(seat + ' verified the shared M03 window', []));
        }
      const returned = get();
      expect(returned.unit.state).toBe('RETURNED');
      expect(returned.run?.reasoningOnlyWorkUnitId).toBe(returned.unit.workUnitId);
      expect(returned.unit.dialogue?.deliveredTurnId).toBeUndefined();
      const { view, state } = e.current();
      const submitted = e.engine.userSubmitMessage({
        taskId: e.taskId,
        submissionId: 'continue-manual-report',
        expectedInputVersion: view.task.inputVersion,
        expectedContractVersion: view.task.contractVersion,
        expectedAuthorizationVersion: view.task.authorizationVersion,
        expectedOwnerEpoch: view.task.ownerEpoch,
        expectedRunId: state.runId,
        intent: 'ADVANCE',
        message: 'What did the two reviewers conclude?',
        runPolicy: { maxSteps: 3 },
      });
      expect(submitted.receipt.status).toBe('APPLIED');
      if (ruleChanged)
        setToolRuleLayer(e.store, e.taskId, {
          scope: 'TASK',
          expectedRevision: 0,
          text: 'deny project.read path note.txt',
        });

      const main = e.issue();
      const packet = canonicalJson(requestBody(e, main));
      const hash = returned.unit.dialogue!.reportArtifactHash!;
      expect(packet.includes(hash)).toBe(!ruleChanged);
      expect(packet.includes('A verified the shared M03 window')).toBe(!ruleChanged);
      expect(get().unit.state).toBe(ruleChanged ? 'STALE' : 'RETURNED');
      expect(get().unit.dialogue?.deliveredTurnId).toBe(ruleChanged ? undefined : main.turn!.id);
      e.settle(main, proposal('progress', 'Main acknowledgement'));
      const next = e.issue();
      expect(canonicalJson(requestBody(e, next))).not.toContain(hash);
      e.settle(next, proposal('candidate', 'Normal continuation'));
      if (!ruleChanged) expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
    },
  );

  it('runs one explicitly reserved independent model call without the shared dialogue or prior replies', () => {
    const e = setup(true);
    e.start(e.taskId, 15);
    e.settle(e.issue(), proposal('progress', 'OLD_MAIN_MODEL_JUDGMENT'));
    const raw = storedMessage(
      e,
      e.taskId,
      20,
      'ORIGINAL_RESOURCE_TABLE: M03 appears in both workshops.',
    );
    e.store.putRecord('user-message', raw.id, { ...raw, role: 'user' });
    const verification = {
      question: 'Which workshops actually list M03?',
      sources: [
        { id: raw.id, expectedArtifactHash: raw.artifactHash, offsetBytes: 0, maxBytes: 8192 },
      ],
    };
    const { view, run } = e.current();
    expect(() =>
      e.engine.userReasoningStart({
        taskId: e.taskId,
        workUnitId: randomUUID(),
        question: '核对 M03',
        expectedRevision: view.task.revision,
        expectedOwnerEpoch: view.task.ownerEpoch,
        expectedRunId: run!.id,
        execution: { kind: 'BILATERAL_DIALOGUE', minDiscussionRounds: 4, verification },
      }),
    ).toThrow(/exactly two seats/);
    const get = restoreLegacyDialogue(e, 7, verification);
    for (let i = 0; i < 6; i++) {
      const issued = e.issue();
      expect(issued.turn?.reasoning?.dialogue?.verification).toBeUndefined();
      e.settle(issued, answer('USER_VISIBLE_DEBATE_' + i, [raw.id]));
    }
    expect(get().unit.dialogue?.reportArtifactHash).toBeUndefined();
    const verifier = e.issue();
    expect(verifier.turn?.reasoning?.dialogue?.verification).toBe(true);
    const actual = canonicalJson(requestBody(e, verifier));
    expect(actual).toContain('ORIGINAL_RESOURCE_TABLE');
    expect(actual).toContain('Which workshops actually list M03?');
    expect(actual).not.toContain('OLD_MAIN_MODEL_JUDGMENT');
    expect(actual).not.toContain('USER_VISIBLE_DEBATE_');
    e.settle(verifier, answer('Independently observed M03 in both rows.', [raw.id]));
    expect(get().unit.callsAllocated).toBe(7);
    expect(get().unit.dialogue?.verification?.result?.result).toBe('OBSERVATIONS');
    const main = e.issue();
    expect(main.turn?.reasoning).toBeUndefined();
    expect(canonicalJson(requestBody(e, main))).toContain(
      'Independently observed M03 in both rows.',
    );
    e.settle(main, proposal('candidate', 'Use the original resource table.'));
    expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
  });
});
