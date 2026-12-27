import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  WorkFrontierSchema,
  type WorkProposal,
} from '../packages/contracts/src/user-task-proposal.js';
import { GoalAuthority } from '../packages/kernel/src/session-goal.js';
import { readGoal } from '../packages/kernel/src/session-goal-accounting.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

const cases: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const env of cases.splice(0)) {
    env.artifacts.close();
    env.close();
  }
});
function start(mode: 'coding' | 'general' = 'coding') {
  const env = branchFixture(500, false, mode, 'Inspect existing source and note remaining work.');
  cases.push(env);
  env.start();
  return env;
}

it('qualifies all visible checkpoint fields but leaves the proposal, original digest and clean message intact', () => {
  const env = start();
  const target = proposal('progress', 'Reviewed the available files.');
  target.frontier = {
    summary: 'Build ready. All tests passed.',
    nextSteps: ['测试已经全部通过。', 'Run the checks.'],
    unresolved: ['3 tests passed.', 'Inspect this command: `echo "tests passed"`'],
  };
  const hash = createHash('sha256').update(canonicalJson(target)).digest('hex');
  env.settle(env.issue(), target);
  const { state, messages } = env.current();
  expect(messages.at(-1)?.excerpt).toBe(target.message);
  expect(state.lastProposalHash).toBe(hash);
  expect(env.artifacts.read(hash).toString()).toBe(canonicalJson(target));
  const current = env.engine.view(env.taskId).task.frontier;
  expect(current).toEqual(state.frontier);
  expect(current.summary).toContain('Build ready.');
  expect(current.summary).toContain('Test results are unverified.');
  expect(current.nextSteps[0]).toContain('未经验证');
  expect(current.nextSteps[1]).toBe(target.frontier.nextSteps[1]);
  expect(current.unresolved[0]).toContain('Test results are unverified.');
  expect(current.unresolved[1]).toBe(target.frontier.unresolved[1]);
});

it('keeps a full UTF-16 checkpoint in bounds even with many claim replacements', () => {
  const env = start();
  const target = proposal('progress', 'Inspecting.');
  const line = 'Tests pass. '.repeat(180) + '尾';
  const summary = '🧪'.repeat(Math.floor((8192 - line.length) / 2)) + line;
  target.frontier = { summary, nextSteps: [summary], unresolved: [summary] };
  env.settle(env.issue(), target);
  const revised = env.current().state.frontier!;
  expect(WorkFrontierSchema.safeParse(revised).success).toBe(true);
  expect(revised.summary).toContain('🧪🧪');
  expect(revised.summary).toMatch(/尾$/);
  expect(revised.summary).not.toContain('Tests pass.');
  expect(revised.nextSteps[0]).toBe(revised.summary);
  expect(revised.unresolved[0]).toBe(revised.summary);
});

it.each(['neutral', 'message', 'frontier', 'goal', 'blocked'] as const)(
  'requires evidence for goal completion while preserving legitimate blocked states (%s)',
  (kind) => {
    const env = start();
    const { store, engine, taskId } = env;
    new GoalAuthority(store, (action) => store.transaction(action), engine).manage({
      action: 'set',
      taskId,
      expectedRevision: null,
      objective: 'Review the code.',
    });
    const active = readGoal(store, taskId)!;
    const blocked = kind === 'blocked';
    const target = proposal(
      blocked ? 'needs_input' : 'candidate',
      kind === 'message' ? 'Tests passed.' : 'Review ready.',
    );
    if (kind === 'frontier') target.frontier.nextSteps = ['Tests passed.'];
    target.goalProgress = {
      goalId: active.id,
      revision: active.revision,
      state: blocked ? 'BLOCKED' : 'COMPLETE',
      reason: kind === 'goal' || blocked ? 'All tests passed. Awaiting review.' : 'Review ready.',
    };
    env.settle(env.issue(), target);
    const goal = readGoal(store, taskId)!;
    expect(goal.tokensUsed).toBe(2);
    expect(goal.state).toBe(blocked ? 'BLOCKED' : kind === 'neutral' ? 'COMPLETE' : 'ACTIVE');
    if (blocked) {
      expect(goal.reason).toContain('Awaiting review.');
      expect(goal.reason).toContain('Test results are unverified.');
    } else if (kind !== 'neutral') expect(goal.finalMessageId).toBeNull();
  },
);

it.each(['prompt', 'label', 'description', 'clean', 'general'] as const)(
  'shows an independent question warning without changing answer identities (%s)',
  (kind) => {
    const env = start(kind === 'general' ? 'general' : 'coding');
    const target = proposal('needs_input', 'Select a follow-up.');
    const claim = 'All tests passed.';
    const question: NonNullable<WorkProposal['question']> = {
      prompt: kind === 'prompt' || kind === 'general' ? claim + ' Next step?' : 'Next step?',
      options: [
        {
          id: 'check',
          label: kind === 'label' ? claim : 'Check again',
          description: kind === 'description' ? claim : 'Check the files.',
        },
        { id: 'wait', label: 'Wait' },
      ],
      multiSelect: false,
      allowCustom: false,
    };
    target.question = question;
    env.settle(env.issue(), target);
    const view = env.engine.userQuestionGet({ taskId: env.taskId })!;
    expect(view.question).toEqual(question);
    expect(!!view.unverifiedTestClaims).toBe(kind !== 'clean' && kind !== 'general');
  },
);

it.each(['plain follow-up', 'replacement'] as const)(
  'does not reuse the previous question, choices or warning on the next %s',
  (kind) => {
    const env = start();
    const ask = (prompt?: string) => {
      const target = proposal('needs_input', 'Please confirm the next action.');
      if (prompt)
        target.question = {
          prompt,
          options: [
            { id: 'yes', label: 'Yes' },
            { id: 'no', label: 'No' },
          ],
          multiSelect: false,
          allowCustom: false,
        };
      env.settle(env.issue(), target);
      return env.engine.userQuestionGet({ taskId: env.taskId });
    };
    const initial = ask('All tests passed. Continue?')!;
    expect(initial.unverifiedTestClaims).toBe(true);
    env.engine.userAppend({
      taskId: env.taskId,
      expectedRevision: env.engine.view(env.taskId).task.revision,
      message: 'Recheck the evidence.',
    });
    env.start();
    const next = ask(kind === 'replacement' ? 'Inspect another file?' : undefined);
    expect(env.current().run?.reason).toBe('NEEDS_INPUT');
    if (kind === 'plain follow-up') expect(next).toBeNull();
    else {
      expect(next?.question.prompt).toBe('Inspect another file?');
      expect(next?.questionId).not.toBe(initial.questionId);
      expect(next?.unverifiedTestClaims).toBeUndefined();
    }
  },
);

it.each(['task', 'turn', 'run', 'ordinal', 'input', 'contract'] as const)(
  'hides a question with a detached %s',
  (field) => {
    const env = start();
    const target = proposal('needs_input');
    target.question = {
      prompt: 'All tests passed. Continue?',
      options: [
        { id: 'yes', label: 'Yes' },
        { id: 'no', label: 'No' },
      ],
      multiSelect: false,
      allowCustom: false,
    };
    env.settle(env.issue(), target);
    const query = () => env.engine.userQuestionGet({ taskId: env.taskId });
    const q = query()!;
    expect(q.unverifiedTestClaims).toBe(true);
    if (field === 'task' || field === 'turn') {
      const original = env.store.getRecord<object>('user-question', env.taskId)!;
      env.store.putRecord('user-question', env.taskId, {
        ...original,
        [field === 'task' ? 'taskId' : 'questionId']: 'other',
      });
    } else {
      const turn = env.store.getRecord<object>('user-turn', q.questionId)!;
      const key = {
        run: 'runId',
        ordinal: 'ordinal',
        input: 'inputVersion',
        contract: 'contractVersion',
      }[field];
      env.store.putRecord('user-turn', q.questionId, {
        ...turn,
        [key]: field === 'run' ? 'other' : 48,
      });
    }
    expect(query()).toBeNull();
  },
);

it('still discloses an active project access question after a kernel delivery check', () => {
  const env = branchFixture(500, true, 'general', 'Create report.md');
  cases.push(env);
  env.start();
  env.settle(env.issue(), proposal('candidate', 'Here you go.'));
  const q = env.engine.userQuestionGet({ taskId: env.taskId });
  expect(q?.questionId).toBe(env.current().turns.at(-1)?.id);
  expect(q?.question.options.map((option) => option.id)).toEqual([
    'workspace_access',
    'keep_read_only',
  ]);
  expect(q?.unverifiedTestClaims).toBeUndefined();
});
