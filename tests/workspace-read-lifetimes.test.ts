import { afterEach, describe, expect, it, vi } from 'vitest';

type Effect = { deps: readonly unknown[] | undefined; cleanup?: (() => void) | undefined };
const hooks = vi.hoisted(() => ({
  state: [] as unknown[],
  stateIndex: 0,
  refs: [] as Array<{ current: unknown }>,
  memos: [] as Array<{ value: unknown; deps: readonly unknown[] }>,
  effects: [] as Effect[],
  queued: [] as Array<() => void>,
  refIndex: 0,
  memoIndex: 0,
  effectIndex: 0,
}));
vi.mock('react', () => ({
  useState(initial: unknown) {
    const index = hooks.stateIndex++;
    if (index >= hooks.state.length) hooks.state[index] = initial;
    return [
      hooks.state[index],
      (next: unknown) => {
        hooks.state[index] = next;
      },
    ];
  },
  useCallback(callback: unknown) {
    return callback;
  },
  useMemo(make: () => unknown, deps: readonly unknown[]) {
    const index = hooks.memoIndex++;
    const previous = hooks.memos[index];
    if (
      previous &&
      previous.deps.length === deps.length &&
      deps.every((value, n) => Object.is(value, previous.deps[n]))
    )
      return previous.value;
    const value = make();
    hooks.memos[index] = { value, deps };
    return value;
  },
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
import { useWorkspaceWriteSync } from '../apps/desktop/src/renderer/workspace-write-sync.js';
import { useWorkspaceSubmissionReads } from '../apps/desktop/src/renderer/workspace-submission-reads.js';
import { useSelectedTaskReads } from '../apps/desktop/src/renderer/selected-task-reads.js';
import { useDesktopCatalogReads } from '../apps/desktop/src/renderer/desktop-catalog-reads.js';
import {
  useMessagePage,
  type MessagePageCursor,
} from '../apps/desktop/src/renderer/message-page-controller.js';

function render<T>(run: () => T) {
  hooks.stateIndex = hooks.refIndex = hooks.memoIndex = hooks.effectIndex = 0;
  const result = run();
  for (const commit of hooks.queued.splice(0)) commit();
  return result;
}
function unmount() {
  for (const effect of hooks.effects.splice(0)) effect.cleanup?.();
  hooks.refs.length = 0;
  hooks.state.length = 0;
  hooks.memos.length = 0;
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
        mode: resource === 'research' ? 'research' : 'general',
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
    isPending: (_label: string) => false,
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
    resources: null,
    connections: [],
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
          : async () => ({ items: [] }),
      getUserTask: vi.fn(slow),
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
  it.each(['permission-preset', 'research-propose', 'research-check', 'project-bind'])(
    'holds the next dependent action after %s until its task revision is visible',
    async (label) => {
      vi.useFakeTimers();
      const task = { id: 'task', revision: 7 };
      const ports = {
        busy: '',
        isPending: () => false,
        perform: async (_label: string, run: () => Promise<unknown>) => {
          await run();
        },
      };
      const ui = () => render(() => useWorkspaceWriteSync(task, ports));
      const run = vi.fn(async () => {});
      await ui().perform(label, run);
      expect(ui().busy).toBe(label);
      expect(ui().isPending(label)).toBe(true);
      await ui().perform('workspace-enable', run);
      expect(run).toHaveBeenCalledOnce();
      await ui().perform('project-import', run);
      expect(run).toHaveBeenCalledTimes(2);
      task.revision++;
      expect(ui().busy).toBe('');
      await ui().perform('workspace-enable', run);
      expect(run).toHaveBeenCalledTimes(3);
      task.id = 'another';
      expect(ui().busy).toBe('');
      await expect(
        ui().perform('research-check', async () => {
          throw Error('conflict');
        }),
      ).rejects.toThrow('conflict');
      expect(ui().busy).toBe('');
    },
  );

  it('retries a failed selected-task read on the next desktop snapshot without repeating writes', async () => {
    vi.useFakeTimers();
    const f = readFixture('selected-task');
    vi.mocked(window.horae.getUserTask).mockRejectedValueOnce(new Error('temporarily unavailable'));
    f.update();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.ports.setError).toHaveBeenCalledWith('temporarily unavailable');
    f.update();
    await vi.advanceTimersByTimeAsync(1);
    expect(window.horae.getUserTask).toHaveBeenCalledTimes(1);
    f.ports.latestView.current = f.ports.view = { ...f.ports.view };
    f.update();
    await vi.advanceTimersByTimeAsync(8050);
    expect(f.values()).toHaveLength(1);
    f.ports.latestView.current = f.ports.view = { ...f.ports.view };
    f.update();
    await vi.advanceTimersByTimeAsync(8050);
    expect(window.horae.getUserTask).toHaveBeenCalledTimes(2);
    expect(f.submitUserMessage).not.toHaveBeenCalled();
  });

  it('hydrates the desktop once, then refreshes on navigation, events and the normal timer', async () => {
    vi.useFakeTimers();
    let change = () => {};
    const unsubscribe = vi.fn();
    vi.stubGlobal('window', {
      horae: {
        onChange(fn: () => void) {
          change = fn;
          return unsubscribe;
        },
      },
    });
    const ports = {
      desktopRead: {},
      readers: { current: [] },
      refresh: vi.fn(async () => {}),
      selected: null as string | null,
      showArchived: false,
      pageCursor: null,
      shutdown: { current: false },
    };
    const update = () => render(() => useDesktopCatalogReads(ports as never));
    update();
    update();
    expect(ports.refresh).toHaveBeenCalledTimes(1);
    ports.selected = 'task-b';
    update();
    expect(ports.refresh).toHaveBeenCalledTimes(2);
    change();
    expect(ports.refresh).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5000);
    expect(ports.refresh).toHaveBeenCalledTimes(4);
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5000);
    expect(ports.refresh).toHaveBeenCalledTimes(4);
  });

  it('issues one initial task read, including after an authority change with the same revision', async () => {
    vi.useFakeTimers();
    const f = readFixture('selected-task');
    f.update();
    await vi.advanceTimersByTimeAsync(8050);
    expect(f.counts()).toEqual({ started: 1, active: 0, maximum: 1 });
    f.task.view.task.authorizationVersion++;
    f.update();
    await vi.advanceTimersByTimeAsync(8050);
    expect(f.counts()).toEqual({ started: 2, active: 0, maximum: 1 });
    expect(f.values()).toHaveLength(2);
  });

  it('reads the public tail together with the selected run', async () => {
    vi.useFakeTimers();
    const fixture = readFixture('selected-task');
    fixture.update();
    await vi.advanceTimersByTimeAsync(1);
    expect(window.horae.getUserTask).toHaveBeenCalledWith({
      taskId: 'task-a',
      latest: true,
      limit: 20,
    });
  });

  it('commits a terminal message with its run and preserves explicit historical pages', async () => {
    vi.useFakeTimers();
    type Snapshot = Parameters<typeof useMessagePage>[0];
    const snapshot = (revision: number, latest: boolean, state: string, kind: string) =>
      ({
        view: { task: { id: 'task-a', revision } },
        messages: [{ role: 'assistant', kind }],
        messagePage: { latest },
        run: { id: 'run-a', state },
      }) as unknown as Snapshot;
    const active = snapshot(1, true, 'ACTIVE', 'progress');
    const rejected = snapshot(2, true, 'STOPPED', 'invalid');
    const older = snapshot(2, false, 'STOPPED', 'answer');
    const next = snapshot(3, true, 'ACTIVE', 'progress');
    const getUserTask = vi.fn(async () => older);
    vi.stubGlobal('window', { horae: { getUserTask } });
    const page = (task: Snapshot, cursor: MessagePageCursor) =>
      render(() => useMessagePage(task, cursor, null)).page;
    expect(page(active, 'latest')).toBe(active);
    expect(page(rejected, 'latest')).toBe(rejected);
    expect(getUserTask).not.toHaveBeenCalled();
    const previous = { beforeSequence: 21 };
    expect(page(rejected, previous)).toBe(rejected);
    expect(getUserTask).toHaveBeenCalledWith({ taskId: 'task-a', beforeSequence: 21, limit: 20 });
    await vi.advanceTimersByTimeAsync(1);
    expect(page(rejected, previous)).toBe(older);
    expect(page(next, previous)).toBe(older);
    expect(page(next, 'latest')).toBe(next);
    await vi.advanceTimersByTimeAsync(1);
    expect(page(next, 'latest')).toBe(next);
    expect(getUserTask).toHaveBeenCalledTimes(2);
  });

  it('avoids ordinary research reads and discards late responses after changing mode', async () => {
    vi.useFakeTimers();
    const f = readFixture('research');
    f.task.view.task.mode = 'general';
    f.update();
    await vi.advanceTimersByTimeAsync(25);
    expect(f.counts().started).toBe(0);
    f.task.view.task.mode = 'research';
    f.update();
    await vi.advanceTimersByTimeAsync(25);
    expect(f.counts().started).toBe(1);
    f.task.view.task.mode = 'coding';
    f.update();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(f.counts().started).toBe(1);
    expect(f.values()).toHaveLength(0);
    expect(f.ports.setResearchLoading).toHaveBeenLastCalledWith(false);
    Object.assign(f.task, { priorResearchPolicy: true });
    f.update();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(f.values()).toHaveLength(1);
  });

  it('publishes an eight-second research read under three-second ordinary task revisions', async () => {
    vi.useFakeTimers();
    let started = 0,
      active = 0,
      maximum = 0;
    const task = {
      view: {
        task: {
          id: 'task-a',
          mode: 'research',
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

  it('refreshes a remounted receipt once when submit settles without a new task revision', async () => {
    vi.useFakeTimers();
    const f = readFixture('receipt');
    f.ports.isPending = (label) => label === 'submit-user';
    f.update();
    await vi.advanceTimersByTimeAsync(4_000);
    f.ports.isPending = () => false;
    f.update();
    await vi.advanceTimersByTimeAsync(12_000);
    // A fresh callback with the same pending state must not trigger another read.
    f.ports.isPending = () => false;
    f.update();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(f.counts()).toEqual({ started: 2, active: 0, maximum: 1 });
    expect(f.values()).toHaveLength(2);
    expect(f.submitUserMessage).not.toHaveBeenCalled();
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
