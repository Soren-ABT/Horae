import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoalAuthority } from '../packages/kernel/src/session-goal.js';
import type { SessionGoal } from '../packages/contracts/src/session-goal.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import { DesktopCallSchema } from '../apps/desktop/src/shared/security.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import {
  GoalDetails,
  GoalEditor,
} from '../apps/desktop/src/renderer/features/chat/session-goal.js';
import {
  goalFields,
  goalSetCommand,
} from '../apps/desktop/src/renderer/features/chat/session-goal-state.js';
import { OrchestrationCoordinator } from '../packages/control/src/orchestration-coordinator.js';

const taskId = 'sample';
const command = goalSetCommand(taskId, null, {
  ...goalFields(),
  objective: 'Check report.tex and stop when the PDF builds.',
});
function fakeAuthority() {
  const data = new Map<string, unknown>([
    ['task', { id: taskId, status: 'READY', revision: 7, ownerEpoch: 8 }],
    ['user-state', { runId: null }],
  ]);
  const storage = {
    getRecord: (kind: string) => structuredClone(data.get(kind)),
    putRecord: (kind: string, _key: string, record: unknown) =>
      data.set(kind, structuredClone(record)),
    appendEvent: vi.fn(),
  };
  const view = { task: { id: taskId, revision: 7, ownerEpoch: 8 } };
  const run = { id: 'run-1', taskId, state: 'ACTIVE' };
  const setRun = () => {
    data.set('user-run', run);
    data.set('user-state', { runId: run.id });
    return view;
  };
  const tasks = {
    userStart: vi.fn(setRun),
    userResume: vi.fn(() => view),
    userPause: vi.fn(() => view),
    userStop: vi.fn(),
    view: () => view,
  };
  const authority = new GoalAuthority(
    storage as unknown as ConstructorParameters<typeof GoalAuthority>[0],
    (f) => f(),
    tasks as unknown as ConstructorParameters<typeof GoalAuthority>[2],
  );
  const goal = () => authority.manage({ action: 'get', taskId }) as SessionGoal;
  const mutate = (action: string) =>
    authority.manage({ action, taskId, expectedRevision: goal().revision });
  return { authority, tasks, goal, mutate, setRun, view, run };
}
afterEach(() => setInterfaceLanguage('zh-CN'));
describe('desktop ongoing goal', () => {
  it('restricts IPC to single-session, revision-checked user actions', () => {
    const accepts = (args: unknown) =>
      DesktopCallSchema.safeParse({ method: 'sessionGoal', args }).success;
    expect(accepts(command)).toBe(true);
    expect(accepts({ action: 'get', taskId })).toBe(true);
    for (const action of ['pause', 'resume', 'cancel']) {
      expect(accepts({ action, taskId, expectedRevision: 1 })).toBe(true);
      expect(accepts({ action, taskId })).toBe(false);
    }
    for (const bad of [
      { action: 'list' },
      { action: 'complete', taskId, expectedRevision: 4, reason: 'ok' },
      { ...command, maxSteps: 201 },
      { ...command, continuationLimit: 0 },
      { ...command, tokenBudget: 0 },
      { ...command, objective: '  ' },
      { ...command, autoApprove: true },
    ]) {
      expect(accepts(bad)).toBe(false);
    }
  });
  it('cancels only the managed run, rejects late revisions and creates a fresh goal after cancel', () => {
    const { authority, goal, tasks, mutate } = fakeAuthority();
    authority.manage(command);
    const input = { taskId, expectedTaskRevision: 7, expectedRevision: goal().revision };
    expect(authority.advance(input)).toMatchObject({ runId: 'run-1' });
    const active = goal();
    expect(active).toMatchObject({ continuations: 1, managedRunId: 'run-1' });
    mutate('cancel');
    expect(tasks.userStop).toHaveBeenCalledExactlyOnceWith({
      taskId,
      expectedRevision: 7,
      expectedOwnerEpoch: 8,
      expectedRunId: 'run-1',
      action: 'INTERRUPT',
    });
    expect(goal()).toMatchObject({ state: 'CANCELLED', finalMessageId: null });
    expect(authority.advance(input)).toBeNull();
    expect(() => authority.manage({ ...command, expectedRevision: active.revision })).toThrow(
      'GOAL_REVISION_CONFLICT',
    );
    expect(() => mutate('resume')).toThrow('GOAL_CANCELLED');
    authority.manage({ ...command, expectedRevision: goal().revision });
    expect(goal().id).not.toBe(active.id);
    expect(goal().continuations).toBe(0);
  });
  it('never interrupts a separately started chat when pausing or canceling the goal', () => {
    const { authority, setRun, mutate, tasks } = fakeAuthority();
    setRun();
    authority.manage(command);
    mutate('pause');
    mutate('resume');
    mutate('cancel');
    expect(tasks.userPause).not.toHaveBeenCalled();
    expect(tasks.userStop).not.toHaveBeenCalled();
  });
  it('shows cumulative usage and preserves the original edit revision across a concurrent change', () => {
    const { authority, goal, mutate } = fakeAuthority();
    authority.manage(command);
    const editor = goal();
    mutate('pause');
    const current = { ...goal(), tokensUsed: 122, tokensReserved: 1205 };
    const html = renderToStaticMarkup(
      createElement(GoalEditor, {
        taskId,
        base: editor,
        current,
        busy: false,
        back: () => {},
        submit: () => {},
      }),
    );
    expect(html).toContain('目标已变化');
    expect(html).toMatch(/type="submit"[^>]+disabled/);
    expect(goalSetCommand(taskId, editor, goalFields(editor)).expectedRevision).toBe(
      editor.revision,
    );
    setInterfaceLanguage('en-US');
    const ui = renderToStaticMarkup(
      createElement(GoalDetails, {
        task: {} as UserTaskView,
        goal: current,
        awaitingApproval: false,
        closed: false,
        busy: false,
        edit: () => {},
        act: () => {},
      }),
    );
    expect(ui).toContain('122 tokens used, 1,205 reserved');
    expect(ui).toContain('Resume goal');
    expect(ui).toContain('Cancel goal');
  });
  it('only advances an explicitly started goal in stdio and stops tracking on cancellation', async () => {
    const { authority, view, run, goal } = fakeAuthority();
    let active = false;
    const request = vi.fn(async (method: string, input: unknown) => {
      if (method === 'orchestration.goal') return authority.manage(input);
      if (method === 'control.userTask') return { view, run: active ? run : null };
      if (method === 'orchestration.goalAdvance') return authority.advance(input);
      throw Error(method);
    });
    const launch = vi.fn(() => {
      active = true;
    });
    const reconcileGoalExecutions = vi.fn();
    const driver = new OrchestrationCoordinator(
      { request, onStopped: vi.fn() } as unknown as ConstructorParameters<
        typeof OrchestrationCoordinator
      >[0],
      {
        busy: () => false,
        localJobs: () => 0,
        desktop: vi.fn(),
        preflight: async () => {},
        changed: vi.fn(),
        launch,
        reconcileGoalExecutions,
      },
    );
    driver.start(false);
    try {
      await driver.handle({ resource: 'goal', command: { action: 'get', taskId } });
      await driver.wake();
      expect(request).toHaveBeenCalledTimes(1);
      await driver.handle({ resource: 'goal', command });
      await driver.wake();
      expect(launch).toHaveBeenCalledExactlyOnceWith(view, run.id);
      await driver.handle({
        resource: 'goal',
        command: { action: 'cancel', taskId, expectedRevision: goal().revision },
      });
      await driver.wake();
      expect(reconcileGoalExecutions).toHaveBeenCalledExactlyOnceWith(taskId);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(
        request.mock.calls.every(([method]) =>
          ['control.userTask', 'orchestration.goal', 'orchestration.goalAdvance'].includes(method),
        ),
      ).toBe(true);
    } finally {
      driver.stopAdmitting();
      await driver.suspend();
    }
  });
});
