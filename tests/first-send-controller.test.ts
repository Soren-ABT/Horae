import { describe, expect, it, vi } from 'vitest';
import {
  FirstSendController,
  completeFirstSendDraft,
  type FirstSendPorts,
  type FirstSendContext,
  type FirstSendInput,
} from '../apps/desktop/src/renderer/first-send-controller.js';
import {
  readFirstSend,
  saveFirstSend,
  clearFirstSend,
} from '../apps/desktop/src/renderer/draft-storage.js';
import type { FirstSendAttemptResult } from '../apps/desktop/src/shared/types.js';
import type { TaskView } from '../packages/contracts/src/task-view.js';
import type { RunPresetVersion } from '../packages/contracts/src/navigation.js';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const opened = (input: FirstSendInput): FirstSendAttemptResult => ({
  outcome: 'OPENED',
  view: { task: { id: input.taskId } } as TaskView,
});
const legacy: FirstSendInput = {
  requestId: 'old-request',
  taskId: 'old-task',
  presetId: 'old-preset',
  presetRevision: 3,
  mode: 'reasoning',
  goal: 'Original evidence',
  projectId: 'old-project',
  projectRevision: 4,
  hardConstraints: [{ id: 'constraint-1', text: 'Keep source' }],
};
function fixture(initial: FirstSendInput | null = null) {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
  if (initial)
    data.set('horae.pending-first-send.v1', JSON.stringify({ version: 1, value: initial }));
  const context: FirstSendContext = {
    draft: {
      mode: 'research',
      rootGoal: ' Original evidence ',
      hardConstraints: [' Keep source ', ''],
    },
    // This controller consumes the caller's ready decision; pool admission is tested at its authority.
    resources: {
      version: 2,
      revision: 7,
      connections: [],
      models: [],
      pools: [],
      preferences: {
        revision: 2,
        strategy: 'SINGLE',
        executorPool: 'LARGE_EXECUTOR',
        pinnedModelEntryId: null,
        extraReview: true,
        reviewRounds: 1,
        autoReasoning: false,
        contextManagement: false,
        limits: { maxCalls: 20, maxSteps: 10, maxActive: 2, maxScopes: 4, maxTurnsPerScope: 4 },
        workspaceEdits: false,
        approvalMode: 'ASK',
      },
    },
    resourcesReady: true,
    attachmentsReady: true,
    projectId: 'project',
    project: {
      id: 'project',
      revision: 8,
      name: 'Project',
      roots: [],
      primaryRootId: null,
      createdAt: '2026-11-11',
      updatedAt: '2026-11-11',
      deletedAt: null,
    },
    selections: [
      { requestId: 'attachment', manifestHash: 'a'.repeat(64), selectedItemIds: ['source'] },
    ],
  };
  let serial = 0,
    navigation = 0;
  const ports: FirstSendPorts = {
    uuid: vi.fn(() => 'id-' + ++serial),
    save: vi.fn((input) => saveFirstSend(input, () => storage)),
    clear: vi.fn(() => clearFirstSend(() => storage)),
    attemptPreset: vi.fn(async (input) => opened(input)),
    attemptResource: vi.fn(async (input) => opened(input)),
    getPreset: vi.fn(
      async (input) =>
        ({ id: input.presetId, revision: input.revision, mode: 'general' }) as RunPresetVersion,
    ),
    consumeAttachments: vi.fn(() => true),
    restoreAttachments: vi.fn(() => true),
    saveDraft: vi.fn(() => ''),
    completeDraft: vi.fn(() => ''),
    applyDefaultPermission: vi.fn(async () => {}),
    navigationIntent: () => navigation,
    opened: vi.fn(() => {
      navigation++;
    }),
    openedIssue: vi.fn(),
    restored: vi.fn(),
    refresh: vi.fn(async () => {}),
  };
  const create = () => {
    const c = new FirstSendController(
      ports,
      readFirstSend(() => storage),
    );
    c.activate();
    return c;
  };
  const controller = create();
  return {
    controller,
    create,
    ports,
    context,
    data,
    storage,
    navigate: () => {
      navigation++;
    },
    read: () => readFirstSend(() => storage).value,
  };
}

describe('window first-send lifecycle', () => {
  it('does not replace an unresolved project with another project or an unbound task', async () => {
    const f = fixture();
    await f.controller.send({ ...f.context, project: null });
    await f.controller.send({ ...f.context, projectId: 'other' });
    await f.controller.send({ ...f.context, projectId: null });
    await f.controller.send({
      ...f.context,
      project: { ...f.context.project!, deletedAt: '2026-12-29' },
    });
    expect(f.ports.save).not.toHaveBeenCalled();
    expect(f.ports.uuid).not.toHaveBeenCalled();
    expect(f.ports.attemptResource).not.toHaveBeenCalled();
    await f.controller.send({ ...f.context, projectId: null, project: null });
    expect(f.ports.attemptResource).toHaveBeenCalledOnce();
    expect(vi.mocked(f.ports.attemptResource).mock.calls[0]![0]).not.toHaveProperty('projectId');
  });
  it('replays the initial solver exactly and clears it only for an unchanged draft', async () => {
    const f = fixture();
    f.context.selections = [];
    f.context.draft.initialReasoning = { kind: 'SINGLE', modelEntryId: 'solver' };
    vi.mocked(f.ports.attemptResource).mockRejectedValueOnce(new Error('lost receipt'));
    await f.controller.send(f.context);
    const first = vi.mocked(f.ports.attemptResource).mock.calls[0]![0];
    expect(f.read()).toMatchObject({
      initialReasoning: { kind: 'SINGLE', modelEntryId: 'solver' },
    });
    const save = vi.fn((_draft: typeof f.context.draft) => '');
    completeFirstSendDraft(f.context.draft, first, save, vi.fn());
    expect(save.mock.calls[0]![0]).not.toHaveProperty('initialReasoning');
    f.context.draft.initialReasoning = { kind: 'BILATERAL_DIALOGUE' };
    await f.controller.send(f.context);
    expect(vi.mocked(f.ports.attemptResource).mock.calls[1]![0]).toEqual(first);
    completeFirstSendDraft(f.context.draft, first, save, vi.fn());
    expect(save).toHaveBeenCalledTimes(1);
  });
  it('persists the choice to skip memory from the first request and resets it for the next chat', async () => {
    const f = fixture();
    f.context.draft.pauseGlobalMemory = true;
    await f.controller.send(f.context);
    const first = vi.mocked(f.ports.attemptResource).mock.calls[0]![0];
    expect(first).toMatchObject({ desktopMemory: 'PAUSE' });
    const saved = vi.fn(() => '');
    completeFirstSendDraft(f.context.draft, first, saved, vi.fn());
    expect(saved).toHaveBeenCalledWith(expect.not.objectContaining({ pauseGlobalMemory: true }));
  });
  it('opens a project chat from an attachment alone and requests editing for the selected project', async () => {
    const f = fixture();
    f.context.draft.rootGoal = '';
    await f.controller.send(f.context);
    expect(f.ports.attemptResource).toHaveBeenCalledWith(
      expect.objectContaining({
        goal: '请查看附件。',
        attachments: f.context.selections,
        projectId: f.context.project!.id,
        enableProjectEdits: true,
      }),
    );
    expect(f.ports.consumeAttachments).toHaveBeenCalledWith(f.context.selections);
  });
  it('persists before RPC, joins double clicks and replays the exact identity after a lost ACK despite new resources/draft/attachments', async () => {
    const f = fixture(),
      ack = deferred<FirstSendAttemptResult>();
    vi.mocked(f.ports.attemptResource).mockImplementation((input) => {
      expect(f.read()).toEqual(input);
      return ack.promise;
    });
    const pending = f.controller.send(f.context);
    await f.controller.send(f.context);
    const original = JSON.parse(JSON.stringify(f.read())) as FirstSendInput;
    expect(f.ports.attemptResource).toHaveBeenCalledTimes(1);
    f.context.draft.rootGoal = 'A new draft';
    f.context.resources!.revision++;
    f.context.resources!.preferences.strategy = 'ULTRA';
    f.context.selections[0]!.selectedItemIds.push('another-source');
    ack.reject(new Error('lost ACK'));
    await pending;
    expect(f.controller.getSnapshot().pending).toEqual(original);
    expect(f.ports.clear).not.toHaveBeenCalled();
    vi.mocked(f.ports.attemptResource).mockImplementation(async (input) => opened(input));
    await f.controller.send({
      ...f.context,
      resources: null,
      resourcesReady: false,
      attachmentsReady: false,
      project: null,
      projectId: 'a-new-selection',
    });
    expect(vi.mocked(f.ports.attemptResource).mock.calls.map(([input]) => input)).toEqual([
      original,
      original,
    ]);
    expect(f.ports.uuid).toHaveBeenCalledTimes(2);
    expect(f.ports.consumeAttachments).toHaveBeenCalledWith(original.attachments);
    expect(f.controller.getSnapshot().pending).toBeNull();
  });
  it('does not call RPC when the pending identity cannot be saved', async () => {
    const f = fixture();
    vi.mocked(f.ports.save).mockReturnValue('storage unavailable');
    await f.controller.send(f.context);
    expect(f.ports.attemptResource).not.toHaveBeenCalled();
    expect(f.controller.getSnapshot()).toMatchObject({
      pending: null,
      busy: false,
      error: 'storage unavailable',
    });
  });
  it('replays a persisted historical preset input unchanged without rewriting it through the fresh writer', async () => {
    const f = fixture(legacy);
    await f.controller.send({ ...f.context, resources: null });
    expect(f.ports.save).not.toHaveBeenCalled();
    expect(f.ports.uuid).not.toHaveBeenCalled();
    expect(f.ports.attemptPreset).toHaveBeenCalledWith(legacy);
    expect(f.ports.attemptResource).not.toHaveBeenCalled();
  });
  it.each(['wrong-task', 'wrong-request', 'missing-proof', 'unknown-code', 'wrong-code-family'])(
    'keeps the frozen input and forbids draft recovery for an untrusted refusal: %s',
    async (fault) => {
      const f = fixture();
      vi.mocked(f.ports.attemptResource).mockImplementation(
        async (input) =>
          ({
            outcome: 'PROJECT_REJECTED',
            taskId: fault === 'wrong-task' ? 'other' : input.taskId,
            requestId: fault === 'wrong-request' ? 'other' : input.requestId,
            proof: fault === 'missing-proof' ? undefined : 'DURABLE_REFUSAL',
            code:
              fault === 'unknown-code'
                ? 'UNKNOWN'
                : fault === 'wrong-code-family'
                  ? 'RESOURCE_REVOKED'
                  : 'PROJECT_VERSION_CONFLICT',
          }) as FirstSendAttemptResult,
      );
      await f.controller.send(f.context);
      expect(f.ports.attemptResource).toHaveBeenCalledTimes(1);
      const original = f.read();
      await f.controller.restore(f.context.draft);
      expect(f.controller.getSnapshot().pending).toEqual(original);
      expect(f.controller.getSnapshot().rejection).toBeNull();
      expect(f.ports.restoreAttachments).not.toHaveBeenCalled();
      expect(f.ports.clear).not.toHaveBeenCalled();
    },
  );
  it('refuses a wrong-task OPENED without consuming source attachments or clearing identity', async () => {
    const f = fixture();
    vi.mocked(f.ports.attemptResource).mockResolvedValue(opened({ ...legacy, taskId: 'other' }));
    await f.controller.send(f.context);
    expect(f.controller.getSnapshot().pending).toEqual(f.read());
    expect(f.ports.consumeAttachments).not.toHaveBeenCalled();
    expect(f.ports.opened).not.toHaveBeenCalled();
  });
  it.each(['attachments', 'text', 'marker'])(
    'keeps a durable refused input frozen when restoring %s fails, then restores the original draft once',
    async (fault) => {
      const f = fixture(legacy);
      vi.mocked(f.ports.attemptPreset).mockResolvedValue({
        outcome: 'PROJECT_REJECTED',
        proof: 'DURABLE_REFUSAL',
        requestId: legacy.requestId,
        taskId: legacy.taskId,
        code: 'PROJECT_VERSION_CONFLICT',
      });
      await f.controller.send(f.context);
      const raw = f.data.get('horae.pending-first-send.v1');
      if (fault === 'attachments') vi.mocked(f.ports.restoreAttachments).mockReturnValueOnce(false);
      if (fault === 'text') vi.mocked(f.ports.saveDraft).mockReturnValueOnce('full');
      if (fault === 'marker') vi.mocked(f.ports.clear).mockReturnValueOnce('blocked');
      await f.controller.restore(f.context.draft);
      expect(f.data.get('horae.pending-first-send.v1')).toBe(raw);
      expect(f.controller.getSnapshot().pending).toEqual(legacy);
      expect(f.ports.restored).not.toHaveBeenCalled();
      await f.controller.restore(f.context.draft);
      expect(f.ports.restored).toHaveBeenCalledExactlyOnceWith(
        {
          ...f.context.draft,
          mode: 'general',
          rootGoal: legacy.goal,
          hardConstraints: ['Keep source'],
        },
        'old-preset',
        null,
      );
      expect(f.controller.getSnapshot()).toMatchObject({
        pending: null,
        busy: false,
        restoring: false,
      });
      expect(f.read()).toBeNull();
      expect(f.ports.attemptPreset).toHaveBeenCalledTimes(1);
    },
  );
  it.each(['attachments', 'text', 'marker'])(
    'recognizes OPENED even if %s cleanup fails; local retry does not create another task',
    async (fault) => {
      const f = fixture();
      if (fault === 'attachments') vi.mocked(f.ports.consumeAttachments).mockReturnValueOnce(false);
      if (fault === 'text') vi.mocked(f.ports.completeDraft).mockReturnValueOnce('text not saved');
      if (fault === 'marker') vi.mocked(f.ports.clear).mockReturnValueOnce('marker not removed');
      await f.controller.send(f.context);
      const original = f.read()!;
      expect(f.controller.getSnapshot().error).toContain('任务已创建');
      expect(f.controller.getSnapshot().error).not.toContain('未收到');
      expect(f.controller.getSnapshot().pending).toEqual(original);
      expect(f.ports.opened).toHaveBeenCalledTimes(1);
      await f.controller.send(f.context);
      expect(f.read()).toBeNull();
      expect(f.controller.getSnapshot().pending).toBeNull();
      expect(f.ports.attemptResource).toHaveBeenCalledTimes(1);
      expect(f.ports.applyDefaultPermission).toHaveBeenCalledTimes(1);
    },
  );
  it('opens the confirmed task without waiting for permission seed and never turns its failure into lost ACK', async () => {
    const f = fixture(),
      permission = deferred<void>();
    vi.mocked(f.ports.applyDefaultPermission).mockReturnValue(permission.promise);
    await f.controller.send(f.context);
    expect(f.ports.opened).toHaveBeenCalledTimes(1);
    expect(f.read()).toBeNull();
    expect(f.controller.getSnapshot().busy).toBe(false);
    permission.reject(new Error('permission unavailable'));
    await vi.waitFor(() =>
      expect(f.ports.openedIssue).toHaveBeenCalledWith(expect.stringContaining('默认权限未应用')),
    );
    expect(f.controller.getSnapshot().error).toContain('任务已创建');
    expect(f.controller.getSnapshot().error).not.toContain('未收到');
    expect(f.ports.attemptResource).toHaveBeenCalledTimes(1);
  });
  it('ignores late permission failures after a newer navigation or first send', async () => {
    const f = fixture(),
      permission = deferred<void>();
    vi.mocked(f.ports.applyDefaultPermission).mockReturnValueOnce(permission.promise);
    await f.controller.send(f.context);
    f.navigate();
    f.context.draft.rootGoal = 'Next task';
    await f.controller.send(f.context);
    permission.reject(new Error('late failure'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.ports.openedIssue).not.toHaveBeenCalled();
    expect(f.controller.getSnapshot().error).toBe('');
    expect(f.ports.attemptResource).toHaveBeenCalledTimes(2);
  });
  it('does not steal newer navigation even after going away and back, and does not report a late post-open failure there', async () => {
    const f = fixture(),
      ack = deferred<FirstSendAttemptResult>();
    vi.mocked(f.ports.attemptResource).mockReturnValue(ack.promise);
    vi.mocked(f.ports.applyDefaultPermission).mockRejectedValue(new Error('late seed'));
    const sending = f.controller.send(f.context),
      input = f.read()!;
    f.navigate();
    f.navigate();
    ack.resolve(opened(input));
    await sending;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.ports.opened).not.toHaveBeenCalled();
    expect(f.ports.openedIssue).not.toHaveBeenCalled();
    expect(f.ports.completeDraft).toHaveBeenCalledWith(input);
    expect(f.read()).toBeNull();
  });
  it('does not mutate storage or UI for an unmounted response, and remount recovers the same persisted identity', async () => {
    const f = fixture(),
      ack = deferred<FirstSendAttemptResult>();
    vi.mocked(f.ports.attemptResource).mockReturnValueOnce(ack.promise);
    const sending = f.controller.send(f.context),
      original = f.read()!;
    f.controller.dispose();
    const next = f.create();
    await next.send(f.context);
    ack.resolve(opened(original));
    await sending;
    expect(f.ports.opened).toHaveBeenCalledTimes(1);
    expect(f.ports.clear).toHaveBeenCalledTimes(1);
    expect(vi.mocked(f.ports.attemptResource).mock.calls.map(([input]) => input)).toEqual([
      original,
      original,
    ]);
  });
  it('fences preset responses across StrictMode activation and later recovery; a late read error cannot replace refusal proof', async () => {
    const f = fixture(legacy),
      stale = deferred<RunPresetVersion>(),
      current = deferred<RunPresetVersion>();
    f.controller.dispose();
    vi.mocked(f.ports.getPreset)
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(current.promise);
    f.controller.activate();
    f.controller.dispose();
    f.controller.activate();
    current.resolve({ id: 'old-preset', revision: 3, name: 'current' } as RunPresetVersion);
    await vi.waitFor(() => expect(f.controller.getSnapshot().preset?.name).toBe('current'));
    stale.reject(new Error('stale load'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.controller.getSnapshot().error).toBe('');
    const late = deferred<RunPresetVersion>();
    vi.mocked(f.ports.getPreset).mockReturnValueOnce(late.promise);
    vi.mocked(f.ports.attemptPreset).mockResolvedValue({
      outcome: 'PROJECT_REJECTED',
      proof: 'DURABLE_REFUSAL',
      requestId: legacy.requestId,
      taskId: legacy.taskId,
      code: 'PROJECT_NOT_FOUND',
    });
    await f.controller.send(f.context);
    const error = f.controller.getSnapshot().error;
    late.reject(new Error('preset failure'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.controller.getSnapshot().error).toBe(error);
    await f.controller.restore(f.context.draft);
    expect(f.controller.getSnapshot().preset).toBeNull();
  });
  it('keeps draft recovery single-flight through a failed catalog refresh without restoring the rejected request', async () => {
    const f = fixture(legacy),
      refresh = deferred<void>();
    vi.mocked(f.ports.attemptPreset).mockResolvedValue({
      outcome: 'RESOURCE_REJECTED',
      proof: 'DURABLE_REFUSAL',
      requestId: legacy.requestId,
      taskId: legacy.taskId,
      code: 'RESOURCE_REVOKED',
    });
    await f.controller.send(f.context);
    vi.mocked(f.ports.refresh).mockReturnValue(refresh.promise);
    const restoring = f.controller.restore(f.context.draft);
    await f.controller.restore(f.context.draft);
    await f.controller.send(f.context);
    refresh.reject(new Error('catalog offline'));
    await restoring;
    expect(f.ports.restored).toHaveBeenCalledTimes(1);
    expect(f.ports.attemptPreset).toHaveBeenCalledTimes(1);
    expect(f.controller.getSnapshot()).toMatchObject({
      pending: null,
      busy: false,
      restoring: false,
    });
    expect(f.controller.getSnapshot().error).toContain('草稿已保留');
  });
});

describe('confirmed first-send text cleanup', () => {
  it('saves the cleared text before replacing the live draft and retains newer draft fields', () => {
    const f = fixture(),
      input: FirstSendInput = { ...legacy, mode: 'research' };
    const save = vi.fn(() => ''),
      replace = vi.fn();
    expect(completeFirstSendDraft(f.context.draft, input, save, replace)).toBe('');
    expect(save).toHaveBeenCalledWith({ ...f.context.draft, rootGoal: '', hardConstraints: [] });
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(replace.mock.invocationCallOrder[0]!);
    replace.mockClear();
    for (const patch of [
      { rootGoal: 'New text' },
      { hardConstraints: ['New constraint'] },
      { mode: 'coding' as const },
    ])
      completeFirstSendDraft({ ...f.context.draft, ...patch }, input, save, replace);
    expect(replace).not.toHaveBeenCalled();
  });
  it('keeps live draft unchanged when its durable cleanup fails', () => {
    const f = fixture(),
      replace = vi.fn();
    const message = completeFirstSendDraft(
      f.context.draft,
      { ...legacy, mode: 'research' },
      () => 'full',
      replace,
    );
    expect(message).toContain('原提交身份已保留');
    expect(replace).not.toHaveBeenCalled();
  });
});
