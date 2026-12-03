import { afterEach, describe, expect, it, vi } from 'vitest';

type Effect = { deps: readonly unknown[] | undefined; cleanup?: (() => void) | undefined };
const hooks = vi.hoisted(() => ({
  refs: [] as Array<{ current: unknown }>,
  effects: [] as Effect[],
  queued: [] as Array<() => void>,
  refIndex: 0,
  effectIndex: 0,
}));
vi.mock('react', () => ({
  useRef(value: unknown) {
    const index = hooks.refIndex++;
    return (hooks.refs[index] ??= { current: value });
  },
  useEffect(setup: () => (() => void) | void, deps?: readonly unknown[]) {
    const index = hooks.effectIndex++,
      previous = hooks.effects[index];
    if (
      previous &&
      deps &&
      previous.deps &&
      deps.length === previous.deps.length &&
      deps.every((value, n) => Object.is(value, previous.deps![n]))
    )
      return;
    hooks.queued.push(() => {
      previous?.cleanup?.();
      hooks.effects[index] = { deps, cleanup: setup() ?? undefined };
    });
  },
}));
import {
  createWorkspaceResearchIdentity,
  useWorkspaceResearchRead,
} from '../apps/desktop/src/renderer/workspace-research-read.js';
import { useWorkspaceHistoryRead } from '../apps/desktop/src/renderer/workspace-history-read.js';
import { useWorkspacePermissionRead } from '../apps/desktop/src/renderer/workspace-permission-read.js';
import { useWorkspaceSubmissionReads } from '../apps/desktop/src/renderer/workspace-submission-reads.js';
import { useSelectedTaskReads } from '../apps/desktop/src/renderer/selected-task-reads.js';

function render(run: () => void) {
  hooks.refIndex = hooks.effectIndex = 0;
  run();
  for (const commit of hooks.queued.splice(0)) commit();
}
function unmount() {
  for (const effect of hooks.effects.splice(0)) effect.cleanup?.();
  hooks.refs.length = 0;
}
afterEach(async () => {
  unmount();
  await vi.runOnlyPendingTimersAsync();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type Resource = 'research' | 'history' | 'permission' | 'receipt' | 'inbox' | 'selected-task';
function readFixture(resource: Resource) {
  let started = 0,
    active = 0,
    maximum = 0;
  const task = {
    view: {
      task: {
        id: 'task-a',
        revision: 1,
        inputVersion: 1,
        contractVersion: 1,
        authorizationVersion: 1,
        ownerEpoch: 1,
        modelBinding: { provider: 'mock' },
      },
    },
    state: { candidate: null as null | { turnId: string; artifactHash: string } },
  };
  const published = vi.fn();
  const ports = {
    task,
    view: task.view,
    panel: 'run',
    researchRevision: 1,
    setResearchView: published,
    setResearchLoading: vi.fn(),
    setResearchError: vi.fn(),
    setResearchAck: vi.fn(),
    researchIdentity: createWorkspaceResearchIdentity(task as never),
    setRunEvents: published,
    setRunEventsError: vi.fn(),
    setPermission: published,
    pendingSubmission:
      resource === 'receipt' ? { taskId: 'task-a', submissionId: 'submission-a' } : null,
    submissionReceipt: null,
    receiveSubmission: published,
    setSubmissionError: vi.fn(),
    attachments: { consume: vi.fn() },
    inboxAfter: 0,
    setInbox: resource === 'receipt' ? vi.fn() : published,
    setInboxError: vi.fn(),
    selected: 'task-a',
    latestView: { current: task.view },
    shutdown: { current: false },
    selectedReader: { current: null },
    setUserTask: published,
    setSelectedConversation: vi.fn(),
    setTaskResources: vi.fn(),
    setMessageNavigation: vi.fn(),
    setModelPlan: vi.fn(),
    setCluster: vi.fn(),
    setEvents: vi.fn(),
    setFrozenPreset: vi.fn(),
    setArtifact: vi.fn(),
    artifactGeneration: { current: 0 },
    setError: vi.fn(),
    conversation: null,
  };
  const slow = async () => {
    const marker = ++started,
      taskId = task.view.task.id;
    maximum = Math.max(maximum, ++active);
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    active--;
    return { marker, taskId };
  };
  const submitUserMessage = vi.fn(() => {
    throw Error('UNREQUESTED_WRITE');
  });
  vi.stubGlobal('window', {
    horae: {
      getUserResearch: slow,
      getEvents: slow,
      getPermissionState: slow,
      getUserSubmission: async (input: { submissionId: string }) => ({
        receipt: { ...(await slow()), submissionId: input.submissionId },
      }),
      getUserInbox:
        resource === 'inbox'
          ? async (input: { afterSequence: number }) => ({
              ...(await slow()),
              afterSequence: input.afterSequence,
            })
          : async () => ({}),
      getUserTask: slow,
      getTaskModelResources: async () => null,
      getUserCluster: async () => null,
      submitUserMessage,
    },
  });
  const selected = {
    research: useWorkspaceResearchRead,
    history: useWorkspaceHistoryRead,
    permission: useWorkspacePermissionRead,
    receipt: useWorkspaceSubmissionReads,
    inbox: useWorkspaceSubmissionReads,
    'selected-task': useSelectedTaskReads,
  }[resource];
  const update = () => render(() => selected(ports as never));
  return {
    task,
    ports,
    update,
    submitUserMessage,
    values: () => published.mock.calls.filter((call) => call[0] !== null),
    counts: () => ({ started, active, maximum }),
  };
}

describe('production workspace hook read lifetimes', () => {
  it('publishes an eight-second research read under three-second ordinary task revisions', async () => {
    vi.useFakeTimers();
    let started = 0,
      active = 0,
      maximum = 0;
    const task = {
      view: {
        task: {
          id: 'task-a',
          revision: 1,
          inputVersion: 1,
          contractVersion: 1,
          authorizationVersion: 1,
          ownerEpoch: 1,
        },
      },
      state: { candidate: null },
    };
    const setResearchView = vi.fn();
    const ports = {
      task,
      researchRevision: 1,
      setResearchView,
      setResearchLoading: vi.fn(),
      setResearchError: vi.fn(),
      setResearchAck: vi.fn(),
      researchIdentity: createWorkspaceResearchIdentity(task as never),
    };
    vi.stubGlobal('window', {
      horae: {
        getUserResearch: async () => {
          const marker = ++started;
          maximum = Math.max(maximum, ++active);
          await new Promise((resolve) => setTimeout(resolve, 8_000));
          active--;
          return { marker };
        },
      },
    });
    const update = () => render(() => useWorkspaceResearchRead(ports as never));
    update();
    const timer = setInterval(() => {
      task.view.task.revision++;
      ports.researchRevision++;
      update();
    }, 3_000);
    try {
      await vi.advanceTimersByTimeAsync(32_000);
      expect({ started, published: setResearchView.mock.calls.length, maximum }).toMatchObject({
        maximum: 1,
      });
      expect(setResearchView.mock.calls.filter((call) => call[0] !== null)).toHaveLength(4);
      expect(ports.setResearchLoading.mock.calls.filter((call) => call[0] === true)).toHaveLength(
        1,
      );
    } finally {
      clearInterval(timer);
      unmount();
      await vi.advanceTimersByTimeAsync(16_000);
      expect(active).toBe(0);
    }
  });

  it.each<Resource>(['history', 'permission', 'receipt', 'inbox', 'selected-task'])(
    'coalesces ordinary revisions in the actual %s hook and retires on unmount',
    async (resource) => {
      vi.useFakeTimers();
      const f = readFixture(resource);
      f.update();
      const timer = setInterval(() => {
        f.task.view.task.revision++;
        f.ports.researchRevision++;
        f.update();
      }, 3_000);
      try {
        await vi.advanceTimersByTimeAsync(32_000);
        expect(f.counts().maximum).toBe(1);
        expect(f.values()).toHaveLength(4);
        expect(f.submitUserMessage).not.toHaveBeenCalled();
        clearInterval(timer);
        unmount();
        await vi.advanceTimersByTimeAsync(16_000);
        expect(f.values()).toHaveLength(4);
        expect(f.counts().active).toBe(0);
      } finally {
        clearInterval(timer);
      }
    },
  );

  it.each(['authority', 'owner', 'candidate', 'task'] as const)(
    'drops an obsolete research %s scope while still publishing its replacement',
    async (change) => {
      vi.useFakeTimers();
      const f = readFixture('research');
      f.update();
      await vi.advanceTimersByTimeAsync(4_000);
      if (change === 'authority') f.task.view.task.authorizationVersion++;
      if (change === 'owner') f.task.view.task.ownerEpoch++;
      if (change === 'candidate')
        f.task.state.candidate = { turnId: 'new-candidate', artifactHash: 'a'.repeat(64) };
      if (change === 'task') f.task.view.task.id = 'task-b';
      f.update();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(f.values()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(f.values()).toHaveLength(1);
      expect(f.values()[0]![0]).toMatchObject({ taskId: change === 'task' ? 'task-b' : 'task-a' });
    },
  );

  it('retires a pending selected-task read when its authority changes', async () => {
    vi.useFakeTimers();
    const f = readFixture('selected-task');
    f.update();
    await vi.advanceTimersByTimeAsync(4_000);
    f.task.view.task.authorizationVersion++;
    f.update();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(f.values()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(f.values()).toHaveLength(1);
  });

  it.each<Resource>(['receipt', 'inbox'])(
    'retires the previous %s identity without hiding a replacement read',
    async (resource) => {
      vi.useFakeTimers();
      const f = readFixture(resource);
      f.update();
      await vi.advanceTimersByTimeAsync(4_000);
      if (resource === 'receipt')
        f.ports.pendingSubmission = { taskId: 'task-a', submissionId: 'submission-b' };
      else f.ports.inboxAfter = 20;
      f.update();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(f.values()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(f.values()).toHaveLength(1);
      expect(f.values()[0]![0]).toMatchObject(
        resource === 'receipt' ? { submissionId: 'submission-b' } : { afterSequence: 20 },
      );
      expect(f.submitUserMessage).not.toHaveBeenCalled();
    },
  );
});
