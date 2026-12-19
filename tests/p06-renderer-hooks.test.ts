import { afterEach, describe, expect, it, vi } from 'vitest';

type Effect = { deps: readonly unknown[] | undefined; cleanup: (() => void) | undefined };
const hooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  effects: [] as Effect[],
  queued: [] as Array<() => void>,
  writes: [] as unknown[],
  cursor: 0,
  effectCursor: 0,
}));
vi.mock('react', async (importOriginal) => {
  const same = (a?: readonly unknown[], b?: readonly unknown[]) =>
    !!a && !!b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const effect = (setup: () => (() => void) | void, deps?: readonly unknown[]) => {
    const index = hooks.effectCursor++,
      previous = hooks.effects[index];
    if (previous && same(previous.deps, deps)) return;
    hooks.queued.push(() => {
      previous?.cleanup?.();
      hooks.effects[index] = { deps, cleanup: setup() ?? undefined };
    });
  };
  const memo = (create: () => unknown, deps?: readonly unknown[]) => {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as
      { deps?: readonly unknown[]; value: unknown } | undefined;
    if (previous && same(previous.deps, deps)) return previous.value;
    const value = create();
    hooks.slots[index] = { deps, value };
    return value;
  };
  return {
    ...(await importOriginal<typeof import('react')>()),
    createContext: (value: unknown) => ({ value }),
    useContext: (context: { value: unknown }) => context.value,
    useEffect: effect,
    useEffectEvent: (callback: unknown) => callback,
    useLayoutEffect: effect,
    useMemo: memo,
    useCallback: (value: unknown, deps?: readonly unknown[]) => memo(() => value, deps),
    useId: () => memo(() => 'p06-test-id', []),
    useRef(value: unknown) {
      const index = hooks.cursor++;
      return (hooks.slots[index] ??= { current: value });
    },
    useState(initial: unknown) {
      const index = hooks.cursor++;
      let cell = hooks.slots[index] as { value: unknown; set: (next: unknown) => void } | undefined;
      if (!cell) {
        const value = typeof initial === 'function' ? initial() : initial;
        cell = {
          value,
          set(next) {
            cell!.value = typeof next === 'function' ? next(cell!.value) : next;
            hooks.writes.push(cell!.value);
          },
        };
        hooks.slots[index] = cell;
      }
      return [cell.value, cell.set];
    },
  };
});
import { useTaskReasoning } from '../apps/desktop/src/renderer/reasoning-controller.js';
import { useReasoningDetails } from '../apps/desktop/src/renderer/reasoning-detail-controller.js';
import {
  useResearchData,
  useResearchSourceRoster,
  useResearchSourcePreview,
} from '../apps/desktop/src/renderer/research-read-controller.js';
import { useSearchPaletteController } from '../apps/desktop/src/renderer/search-palette-controller.js';
import { taskReadIdentity } from '../apps/desktop/src/renderer/task-read-identity.js';
import { useSearchPaletteInteraction } from '../apps/desktop/src/renderer/search-palette-interaction.js';
import { useChangesPanelController } from '../apps/desktop/src/renderer/features/workbench/changes-panel-controller.js';
import { useWorkspaceDockState } from '../apps/desktop/src/renderer/workspace-dock-state.js';
import { useAttachmentDraft } from '../apps/desktop/src/renderer/attachments-ui.js';
import {
  readAttachmentDraft,
  saveAttachmentDraft,
} from '../apps/desktop/src/renderer/attachment-draft.js';
import {
  describeWorkspaceTabs,
  workspaceTabId,
} from '../apps/desktop/src/renderer/workspace-presentation.js';

function render<T>(run: () => T): T {
  hooks.cursor = hooks.effectCursor = 0;
  const result = run();
  for (const commit of hooks.queued.splice(0)) commit();
  return result;
}
function unmount() {
  for (const effect of hooks.effects.splice(0)) effect.cleanup?.();
  hooks.slots.length = 0;
}
function browser(api: Record<string, unknown>) {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal('document', {
    documentElement: { dataset: {} },
    activeElement: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal('HTMLElement', class {});
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      horae: { onChange: () => () => {}, windowChrome: async () => {}, ...api },
    }),
  );
}
afterEach(async () => {
  unmount();
  await vi.runOnlyPendingTimersAsync();
  hooks.writes.length = hooks.queued.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type Kind = 'reasoning' | 'research' | 'sources';
it('settles a cancelled picker and restores browser attachments after a hidden chat resumes', async () => {
  vi.useFakeTimers();
  let cancel!: (value: null) => void;
  const picker = new Promise<null>((resolve) => {
    cancel = resolve;
  });
  browser({ prepareAttachments: () => picker, getAttachmentPreparation: async () => null });
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  const scope = 'task:one';
  const update = () => render(() => useAttachmentDraft(scope));
  update().addFiles();
  expect(update().pending).toBe(true);
  // React Activity disconnects effects but keeps state and refs while hidden.
  for (const effect of hooks.effects.splice(0)) effect.cleanup?.();
  const browserFile = { requestId: 'browser-file', selectedItemIds: null, manifestHash: null };
  expect(saveAttachmentDraft(scope, [...readAttachmentDraft(scope).entries, browserFile])).toBe('');
  cancel(null);
  await picker;
  expect(readAttachmentDraft(scope).entries).toEqual([browserFile]);
  update();
  const resumed = update();
  expect(resumed.pending).toBe(false);
  expect(resumed.entries).toEqual([browserFile]);
  resumed.remove(browserFile.requestId);
  expect(update().ready).toBe(true);
});
it('keeps same-name paths and immutable revisions distinct across batched tab actions', () => {
  vi.useFakeTimers();
  browser({});
  const update = () =>
    render(() =>
      useWorkspaceDockState({
        identity: 'task-a',
        fileScope: 'file-scope-a',
        clearMessageRead: vi.fn(),
        clearPublicArtifact: vi.fn(),
      }),
    );
  const first = { path: 'src/a b.ts', revisionHash: 'a'.repeat(64), parentRevisionHash: null };
  const sibling = { ...first, path: 'test/a b.ts' };
  const newer = { ...first, revisionHash: 'b'.repeat(64), parentRevisionHash: first.revisionHash };
  let dock = update();
  dock.openWorkbenchFile(first);
  dock.openWorkbenchFile(sibling);
  dock.openWorkbenchFile(newer);
  dock.openWorkbenchFile({ ...first });
  dock = update();
  expect(dock.panel).toBe(first);
  expect(dock.openedTabs).toEqual([first, sibling, newer]);
  expect(describeWorkspaceTabs(dock.openedTabs).map((tab) => tab.title)).toEqual([
    'src/a b.ts · aaaaaaaa',
    'test/a b.ts',
    'src/a b.ts · bbbbbbbb',
  ]);
  dock.hideWorkspace();
  dock.closeWorkspaceTab(workspaceTabId(sibling));
  dock.closeWorkspaceTab(workspaceTabId(first));
  dock = update();
  expect(dock.panel).toBeNull();
  expect(dock.lastWorkspaceTab).toBe(newer);
  expect(dock.openedTabs).toEqual([newer]);
  expect(dock.recentFiles.map((entry) => entry.file)).toEqual([first, newer, sibling]);
});

it('restores recent file revisions only inside the same conversation authority and window session', () => {
  vi.useFakeTimers();
  browser({});
  const saved = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  const mount = (scope: string) =>
    render(() =>
      useWorkspaceDockState({
        identity: 'task-a',
        fileScope: scope,
        clearMessageRead: vi.fn(),
        clearPublicArtifact: vi.fn(),
      }),
    );
  const file = {
    path: 'docs/说明.md',
    revisionHash: 'a'.repeat(64),
    parentRevisionHash: 'b'.repeat(64),
    sequence: 2,
    revisionCount: 2,
  };
  mount('task-a-grant-1').openWorkbenchFile(file);
  expect(mount('task-a-grant-1').recentFiles[0]?.openedAt).toBe(Date.now());
  unmount();
  expect(mount('task-b-grant-1').recentFiles).toEqual([]);
  expect(mount('task-a-grant-1').recentFiles).toEqual([]);
  expect(mount('task-a-grant-1').recentFiles.map((item) => item.file)).toEqual([file]);
  expect(mount('task-a-grant-2').recentFiles).toEqual([]);
  expect(mount('task-a-grant-2').recentFiles).toEqual([]);
});

it('ignores late page titles after close and returns a result reader to its originating tool', () => {
  vi.useFakeTimers();
  browser({});
  const update = () =>
    render(() =>
      useWorkspaceDockState({
        identity: 'task-a',
        fileScope: 'file-scope-a',
        clearMessageRead: vi.fn(),
        clearPublicArtifact: vi.fn(),
      }),
    );
  let dock = update();
  dock.showWorkspaceTab('subagents');
  dock.showWorkspaceTab('launcher');
  dock = update();
  const page = dock.panel;
  if (!page || typeof page !== 'object' || !('pageId' in page)) throw Error('Expected a new page');
  dock.showWorkspaceTab('subagents');
  dock.showWorkspaceTab('public', true);
  dock = update();
  dock.updateWorkspacePage({ ...page, title: 'Local page', url: 'https://example.test/' });
  dock.closeWorkspaceTab('public');
  dock = update();
  expect(dock.panel).toBe('subagents');
  expect(describeWorkspaceTabs(dock.openedTabs).map((tab) => tab.title)).toEqual([
    '子智能体',
    'Local page',
  ]);
  dock.closeWorkspaceTab(workspaceTabId(page));
  dock.updateWorkspacePage({ ...page, title: 'Late title' });
  expect(update().openedTabs).toEqual(['subagents']);
});

function fixture(kind: Kind) {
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
  };
  let started = 0,
    active = 0,
    maximum = 0;
  const reject = new Set<number>();
  const slow = async () => {
    const serial = ++started,
      taskId = task.view.task.id;
    maximum = Math.max(maximum, ++active);
    await new Promise((resolve) => setTimeout(resolve, 8000));
    active--;
    if (reject.has(serial)) throw new Error('late-' + serial);
    return { serial, taskId };
  };
  browser({
    getUserReasoningHistory: async () => ({
      ...(await slow()),
      units: [],
      total: 0,
      offset: 0,
      nextOffset: null,
      latestId: null,
    }),
    getUserReasoningChanges: async ({ workUnitId }: { workUnitId: string }) => ({
      digest: 'b'.repeat(64),
      view: { unit: { taskId: task.view.task.id, workUnitId } },
    }),
    getUserResearch: async () => ({ ...(await slow()), policy: null, dossier: null, check: null }),
    getUserResearchSources: async () => ({
      ...(await slow()),
      items: [],
      total: 0,
      nextCursor: null,
      catalogHash: 'c'.repeat(64),
    }),
  });
  const alive = { current: true };
  let model: unknown;
  const update = () => {
    model = render(() =>
      kind === 'reasoning'
        ? useTaskReasoning({
            taskId: task.view.task.id,
            authorityIdentity: taskReadIdentity(task.view.task),
            revision: task.view.task.revision,
            defaultMaxCalls: 4,
            defaultRunMaxSteps: 8,
            perform: async (_label, work) => {
              await work();
            },
            onStarted: () => false,
          })
        : kind === 'research'
          ? useResearchData(task as never, undefined, undefined)
          : useResearchSourceRoster(
              task.view.task.id,
              '',
              true,
              true,
              task.view.task.revision,
              alive,
              taskReadIdentity(task.view.task),
            ),
    );
    return model as { loading?: boolean; rosterLoading?: boolean };
  };
  const values = () =>
    hooks.writes.filter(
      (value): value is { serial: number; taskId: string } =>
        !!value && typeof value === 'object' && 'serial' in value,
    );
  return {
    task,
    update,
    values,
    reject,
    counts: () => ({ started, active, maximum }),
    model: () => model as ReturnType<typeof useTaskReasoning>,
  };
}

describe.each<Kind>(['reasoning', 'research', 'sources'])('production %s hook', (kind) => {
  it('publishes slow reads under 3-second revisions over the original 32-second window', async () => {
    vi.useFakeTimers();
    const f = fixture(kind);
    f.update();
    if (kind === 'sources') await vi.advanceTimersByTimeAsync(150);
    const timer = setInterval(() => {
      f.task.view.task.revision++;
      f.update();
    }, 3000);
    try {
      await vi.advanceTimersByTimeAsync(8000);
      expect(f.values().map((value) => value.serial)).toEqual([1]);
      const model = f.update();
      if (kind !== 'reasoning') expect(model.loading ?? model.rosterLoading).toBe(false);
      const afterPublication = hooks.writes.length;
      await vi.advanceTimersByTimeAsync(24000);
      expect(f.values().map((value) => value.serial)).toEqual([1, 2, 3, 4]);
      expect(f.counts()).toMatchObject({ started: 5, maximum: 1 });
      expect(hooks.writes.slice(afterPublication)).not.toContain(true);
      clearInterval(timer);
      unmount();
      await vi.advanceTimersByTimeAsync(8000);
      expect(f.values()).toHaveLength(4);
      expect(f.counts().active).toBe(0);
    } finally {
      clearInterval(timer);
    }
  });
  it.each(['inputVersion', 'contractVersion', 'authorizationVersion', 'ownerEpoch', 'id'] as const)(
    'retires the previous %s identity through the actual hook',
    async (field) => {
      vi.useFakeTimers();
      const f = fixture(kind);
      f.update();
      if (kind === 'sources') await vi.advanceTimersByTimeAsync(150);
      await vi.advanceTimersByTimeAsync(1000);
      if (field === 'id') f.task.view.task.id = 'task-b';
      else f.task.view.task[field]++;
      f.update();
      await vi.advanceTimersByTimeAsync(kind === 'sources' ? 8150 : 8000);
      expect(f.values().map((value) => value.serial)).toEqual([2]);
      expect(f.values()[0]!.taskId).toBe(f.task.view.task.id);
    },
  );
  it('suppresses late failure and loading-finally after unmount', async () => {
    vi.useFakeTimers();
    const f = fixture(kind);
    f.reject.add(1);
    f.update();
    await vi.advanceTimersByTimeAsync(1000);
    unmount();
    const writes = [...hooks.writes];
    await vi.advanceTimersByTimeAsync(8000);
    expect(hooks.writes).toEqual(writes);
    expect(f.counts().active).toBe(0);
  });
});

it('keeps the authority identity stable on ordinary revisions and fences a changed reasoning selection', async () => {
  vi.useFakeTimers();
  const f = fixture('reasoning');
  f.update();
  const identity = taskReadIdentity(f.task.view.task);
  f.task.view.task.revision++;
  expect(taskReadIdentity(f.task.view.task)).toBe(identity);
  await vi.advanceTimersByTimeAsync(1000);
  f.model().select('unit-b');
  f.update();
  await vi.advanceTimersByTimeAsync(8000);
  expect(f.values().map((value) => value.serial)).toEqual([2]);
});

it.each(['success', 'failure'] as const)(
  'suppresses old candidate %s and finally while a replacement is reading',
  async (mode) => {
    vi.useFakeTimers();
    const proposal = JSON.stringify({
      version: 1,
      kind: 'candidate',
      message: '完整公开推理',
      frontier: { summary: 'delivered', nextSteps: [], unresolved: [] },
    });
    const report = JSON.stringify({
      result: 'PARTIAL',
      claims: [],
      assumptions: [],
      unresolved: ['open'],
    });
    browser({
      getArtifact: async (hash: string) => {
        await new Promise((resolve) => setTimeout(resolve, 8000));
        if (mode === 'failure' && hash === 'a'.repeat(64)) throw new Error('obsolete candidate');
        const content = ['a', 'c'].includes(hash[0]!) ? proposal : report;
        return { content, size: Buffer.byteLength(content) };
      },
    });
    const data = {
      unit: {
        taskId: 'task-a',
        workUnitId: 'unit-a',
        epoch: 1,
        revision: 1,
        candidate: {
          turnId: 'turn-a',
          artifactHash: 'a'.repeat(64),
          reportArtifactHash: 'b'.repeat(64),
        },
      },
      allowedActions: [],
      handoffs: [],
    };
    const update = () =>
      render(() =>
        useReasoningDetails({
          data: data as never,
          busy: false,
          onMutate: vi.fn(),
          onArtifact: vi.fn(),
        }),
      );
    let model = update();
    void model.preview();
    await vi.advanceTimersByTimeAsync(1000);
    data.unit.epoch++;
    data.unit.candidate = {
      turnId: 'turn-b',
      artifactHash: 'c'.repeat(64),
      reportArtifactHash: 'd'.repeat(64),
    };
    model = update();
    void model.preview();
    await vi.advanceTimersByTimeAsync(7000);
    model = update();
    expect(model.read).toBeNull();
    expect(model.readError).toBe('');
    expect(model.reading).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    model = update();
    expect(model.complete).toBe(true);
    expect(model.reading).toBe(false);
  },
);

it('keeps the actual search hook scan frozen when only new-message information changes', async () => {
  vi.useFakeTimers();
  const queryUserMessages = vi.fn(
    async (input: { taskId: string; query: string; role: string; history: string }) => ({
      ...input,
      items: [],
      catalogHash: 'c'.repeat(64),
      nextCursor: null,
      searchScope: 'registered-root-goal-and-public-message-bodies',
    }),
  );
  browser({ queryUserMessages });
  const props = {
    open: true,
    messageTaskId: 'task-a',
    messageNextSequence: 1,
    commands: [],
    fileScope: null,
    onClose: vi.fn(),
    onMessage: vi.fn(),
    onConversation: vi.fn(),
    onProject: vi.fn(),
    onKnowledge: vi.fn(),
    onFile: vi.fn(),
  };
  const update = () => render(() => useSearchPaletteController(props));
  let model = update();
  model.changeCategory('messages');
  model.changeQuery('needle');
  model = update();
  await vi.advanceTimersByTimeAsync(150);
  expect(queryUserMessages).toHaveBeenCalledTimes(1);
  props.messageNextSequence = 5;
  model = update();
  await vi.advanceTimersByTimeAsync(1000);
  expect(queryUserMessages).toHaveBeenCalledTimes(1);
  model.loadMessages();
  await Promise.resolve();
  expect(queryUserMessages).toHaveBeenCalledTimes(2);
});

it.each(['file', 'authority', 'unmount'] as const)(
  'drops obsolete diff success/failure/finally after %s changes',
  async (change) => {
    vi.useFakeTimers();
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
    };
    const first = { path: 'first.txt' },
      second = { path: 'second.txt' };
    browser({
      listChangeSets: async () => ({
        head: 'head',
        changeSets: [{ revisionHash: 'head', parentRevisionHash: null, files: [first, second] }],
      }),
      getRevisionFile: async ({ path }: { path: string }) => {
        await new Promise((resolve) => setTimeout(resolve, 8000));
        if (path === 'first.txt') throw new Error('obsolete diff');
        return { missing: false, text: 'new file', truncated: false };
      },
    });
    const update = () =>
      render(() =>
        useChangesPanelController({
          task: task as never,
          busy: '',
          perform: vi.fn(),
          onFiles: vi.fn(),
        }),
      );
    update();
    await vi.advanceTimersByTimeAsync(0);
    let model = update();
    void model.choose(first as never);
    await vi.advanceTimersByTimeAsync(1000);
    if (change === 'unmount') {
      unmount();
      const before = [...hooks.writes];
      await vi.advanceTimersByTimeAsync(8000);
      expect(hooks.writes).toEqual(before);
      return;
    }
    if (change === 'authority') {
      task.view.task.authorizationVersion++;
      update();
      await vi.advanceTimersByTimeAsync(0);
    }
    model = update();
    void model.choose(second as never);
    await vi.advanceTimersByTimeAsync(7000);
    model = update();
    expect(model.diff).toBeNull();
    expect(model.diffBusy).toBe(true);
    expect(model.diffError).toBe('');
    await vi.advanceTimersByTimeAsync(1000);
    model = update();
    expect(model.diff).toMatchObject({ after: 'new file' });
    expect(model.diffBusy).toBe(false);
  },
);

it.each(['inputVersion', 'contractVersion', 'authorizationVersion', 'ownerEpoch'] as const)(
  'rejects source-preview bytes from an old %s',
  async (field) => {
    vi.useFakeTimers();
    browser({
      getKnowledgeDocument: async () => {
        await new Promise((resolve) => setTimeout(resolve, 8000));
        return { artifactHash: 'a'.repeat(64), mediaType: 'text/plain' };
      },
    });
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
      knowledgeCollection: { id: 'collection', generationHash: 'g'.repeat(64) },
    };
    const source = {
      kind: 'KNOWLEDGE',
      artifactHash: 'a'.repeat(64),
      knowledge: {
        collectionId: 'collection',
        generationHash: 'g'.repeat(64),
        id: 'doc',
      },
    };
    const update = () =>
      render(() =>
        useResearchSourcePreview(
          task as never,
          async (_label, work) => {
            await work();
          },
          vi.fn(),
          { current: true },
        ),
      );
    let model = update();
    model.openSource(source as never);
    await vi.advanceTimersByTimeAsync(1000);
    task.view.task[field]++;
    model = update();
    await vi.advanceTimersByTimeAsync(7000);
    model = update();
    expect(model.sourceDocument).toBeNull();
    model.openSource(source as never);
    await vi.advanceTimersByTimeAsync(8000);
    expect(update().sourceDocument).not.toBeNull();
  },
);

it.each(['escape', 'row'] as const)(
  'restores search focus once on %s and removes the capture listener',
  (mode) => {
    vi.useFakeTimers();
    browser({});
    const order: string[] = [],
      listeners = new Map<string, (event: unknown) => void>();
    const previous = {
      isConnected: true,
      matches: () => false,
      closest: () => null,
      focus: () => order.push('focus'),
    };
    const row = { dataset: { searchResult: 'one' }, focus: vi.fn(), scrollIntoView: vi.fn() };
    const panel = { contains: () => true, querySelectorAll: () => [row] };
    vi.stubGlobal('document', {
      documentElement: { dataset: {} },
      activeElement: previous,
      querySelectorAll: () => [{ contains: (value: unknown) => value === panel }],
      addEventListener: (name: string, handler: (event: unknown) => void) =>
        listeners.set(name, handler),
      removeEventListener: (name: string) => listeners.delete(name),
    });
    const props = {
      panel: { current: panel },
      input: { current: { focus: vi.fn() } },
      previousFocus: { current: previous },
      closed: { current: false },
      generation: { current: 0 },
      callbacks: { current: { onClose: () => order.push('close') } },
      setSelectedKey: vi.fn(),
      state: { key: '', groups: {} },
      messageState: { key: '', group: {} },
      category: 'all',
    };
    const model = render(() => useSearchPaletteInteraction(props as never));
    model.focusRow('one');
    expect(row.focus).toHaveBeenCalledTimes(1);
    const escape = () =>
      listeners.get('keydown')?.({
        key: 'Escape',
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    if (mode === 'row') model.dismiss(() => order.push('invoke'));
    else escape();
    expect(order).toEqual(mode === 'row' ? ['focus', 'close', 'invoke'] : ['focus', 'close']);
    escape();
    expect(order.filter((item) => item === 'close')).toHaveLength(1);
    unmount();
    expect(listeners.size).toBe(0);
  },
);
