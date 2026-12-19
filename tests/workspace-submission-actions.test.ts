import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceSubmissionActions } from '../apps/desktop/src/renderer/workspace-submission-actions.js';
import { createWorkspaceRunAction } from '../apps/desktop/src/renderer/workspace-run-action.js';
import {
  readPendingSubmission,
  savePendingSubmission,
} from '../apps/desktop/src/renderer/draft-storage.js';
import type {
  SubmitUserMessageInput,
  UserSubmissionReceipt,
} from '../packages/contracts/src/user-task.js';

type Ports = Parameters<typeof createWorkspaceSubmissionActions>[0];
function fixture() {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  let receiptError = false;
  const requests: SubmitUserMessageInput[] = [];
  const jobs: Promise<unknown>[] = [];
  const ports = {
    workspaceAlive: { current: true },
    view: {
      task: {
        id: 'task-a',
        inputVersion: 1,
        contractVersion: 2,
        authorizationVersion: 3,
        ownerEpoch: 4,
        allowedCapabilities: ['model.generate', 'project.read'],
      },
    },
    pendingSubmissionRef: { current: null },
    messageRef: { current: 'Original message' },
    attachments: {
      hasItems: false,
      ready: true,
      selections: [],
      consume: vi.fn(() => true),
      hasUnsubmitted: () => false,
    },
    isPending: () => false,
    message: 'Original message',
    messageTooLarge: false,
    allowedActions: { append: true },
    delivery: 'advance',
    validSteps: true,
    connectionIssue: null,
    maximum: 12,
    requiresQueue: false,
    run: null,
    setSubmissionReceipt: vi.fn(),
    setPendingSubmission: vi.fn(),
    setSubmissionError: vi.fn(),
    updateMessage: vi.fn(() => true),
    submissionGesture: { prepare: vi.fn(), clearPrepared: vi.fn() },
    ref: { taskId: 'task-a', expectedRevision: 5 },
    perform: (_: string, job: () => Promise<unknown>) => {
      const pending = job().catch(() => undefined);
      jobs.push(pending);
      return pending;
    },
  } as unknown as Ports;
  ports.currentSubmissionAction = () => ({
    taskId: 'task-a',
    pendingSubmissionId: ports.pendingSubmissionRef.current?.submissionId ?? null,
  });
  vi.stubGlobal('window', {
    horae: {
      submitUserMessage: async (input: SubmitUserMessageInput) => {
        requests.push(input);
        if (receiptError) throw new Error('ACK_LOST');
        return { receipt: receipt(input.submissionId) };
      },
    },
  });
  return {
    storage,
    ports,
    requests,
    jobs,
    loseAck: () => {
      receiptError = true;
    },
    allowAck: () => {
      receiptError = false;
    },
  };
}
function receipt(submissionId: string): UserSubmissionReceipt {
  return { submissionId, taskId: 'task-a', status: 'APPLIED' } as UserSubmissionReceipt;
}
afterEach(() => vi.unstubAllGlobals());

describe('workspace submission ownership across retries', () => {
  it('shows the affected count before an interrupt and binds confirmation to those queue ids', async () => {
    const f = fixture();
    f.ports.delivery = 'interrupt';
    f.ports.queuedMessages = ['one', 'two'].map((submissionId, index) => ({
      submissionId,
      sequence: index + 1,
      messageExcerpt: submissionId,
      messageTruncated: false,
    }));
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('confirm', confirm);
    const actions = createWorkspaceSubmissionActions(f.ports);
    actions.submitMessage(f.ports.currentSubmissionAction());
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('2 条待发消息'));
    expect(f.requests).toHaveLength(0);
    expect(f.ports.updateMessage).not.toHaveBeenCalled();
    actions.submitMessage(f.ports.currentSubmissionAction());
    await Promise.all(f.jobs);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).toMatchObject({ intent: 'INTERRUPT', expectedQueue: ['one', 'two'] });
  });
  it.each(['files', 'text', 'marker'])(
    'retries %s cleanup locally after a confirmed delivery without another submission',
    async (fault) => {
      const f = fixture();
      const files = [
        { requestId: 'attachment', manifestHash: 'a'.repeat(64), selectedItemIds: ['item'] },
      ];
      f.ports.attachments.selections = files;
      if (fault === 'files')
        vi.mocked(f.ports.attachments.consume).mockReturnValueOnce(true).mockReturnValueOnce(false);
      if (fault === 'text') vi.mocked(f.ports.updateMessage).mockReturnValueOnce(false);
      if (fault === 'marker')
        vi.spyOn(localStorage, 'removeItem').mockImplementationOnce(() => {
          throw Error('blocked');
        });
      createWorkspaceSubmissionActions(f.ports).submitMessage(f.ports.currentSubmissionAction());
      await Promise.all(f.jobs);
      const first = f.requests[0]!;
      expect(readPendingSubmission('task-a').value).toEqual(first);
      expect(f.ports.pendingSubmissionRef.current).toEqual(first);
      expect(f.ports.setSubmissionError).toHaveBeenLastCalledWith(expect.stringContaining('清理'));
      f.ports.submissionReceipt = receipt(first.submissionId);
      f.ports.messageRef.current = 'Draft edited while cleanup was pending';
      vi.mocked(f.ports.updateMessage).mockClear();
      createWorkspaceSubmissionActions(f.ports).submitMessage(f.ports.currentSubmissionAction());
      expect(f.requests).toHaveLength(1);
      expect(readPendingSubmission('task-a').value).toBeNull();
      expect(f.ports.pendingSubmissionRef.current).toBeNull();
      expect(f.ports.updateMessage).not.toHaveBeenCalled();
    },
  );

  it('lets the remounted workspace reconcile a late receipt without clearing the new draft or files', async () => {
    const f = fixture();
    const old = createWorkspaceSubmissionActions(f.ports);
    old.submitMessage(f.ports.currentSubmissionAction());
    const original = f.requests[0]!;
    f.ports.workspaceAlive.current = false;
    const live = {
      ...f.ports,
      workspaceAlive: { current: true },
      messageRef: { current: 'New draft' },
      pendingSubmissionRef: { current: original as SubmitUserMessageInput | null },
    };
    const current = createWorkspaceSubmissionActions(live);
    const next = { ...original, message: 'New draft', submissionId: 'new-id' };
    expect(savePendingSubmission(next)).toBe('');
    await Promise.all(f.jobs);
    expect(readPendingSubmission('task-a').value).toEqual(next);
    expect(f.ports.updateMessage).not.toHaveBeenCalled();
    expect(f.ports.attachments.consume).toHaveBeenCalledTimes(1);
    expect(f.ports.setSubmissionReceipt).not.toHaveBeenCalled();
    live.pendingSubmissionRef.current = next;
    current.receiveSubmission(receipt(original.submissionId), original);
    expect(live.pendingSubmissionRef.current).toBe(next);
    current.receiveSubmission(receipt(next.submissionId), next);
    expect(readPendingSubmission('task-a').value).toBeNull();
    expect(f.ports.updateMessage).toHaveBeenCalledTimes(1);
  });

  it('ignores receipts from another task even with the same submission ID', async () => {
    const f = fixture();
    f.loseAck();
    const actions = createWorkspaceSubmissionActions(f.ports);
    actions.submitMessage(f.ports.currentSubmissionAction());
    await Promise.all(f.jobs);
    const input = f.requests[0]!;
    actions.receiveSubmission({ ...receipt(input.submissionId), taskId: 'other' }, input);
    expect(readPendingSubmission('task-a').value).toEqual(input);
    expect(f.ports.setSubmissionReceipt).not.toHaveBeenCalled();
    expect(f.ports.updateMessage).not.toHaveBeenCalled();
  });

  it('does not turn Enter in a blocked reasoning draft into a retry of an ordinary message', () => {
    const f = fixture();
    const identity = { taskId: 'task-a', pendingSubmissionId: 'old' };
    const run = {
      ...f.ports,
      currentSubmissionAction: () => identity,
      reasoningDraft: true,
      startReasoning: vi.fn(),
      submitMessage: vi.fn(),
    };
    const activate = () =>
      createWorkspaceRunAction(run as unknown as Parameters<typeof createWorkspaceRunAction>[0])(
        identity,
      );
    activate();
    expect(run.submitMessage).not.toHaveBeenCalled();
    expect(run.startReasoning).not.toHaveBeenCalled();
    run.reasoningDraft = false;
    activate();
    expect(run.submitMessage).toHaveBeenCalledWith(identity);
  });
  it('persists before dispatch and retains the exact identity and body after a lost ACK', async () => {
    const f = fixture();
    f.loseAck();
    createWorkspaceSubmissionActions(f.ports).submitMessage({
      taskId: 'task-a',
      pendingSubmissionId: null,
    });
    await Promise.all(f.jobs);
    expect(f.requests).toHaveLength(1);
    const first = f.requests[0]!;
    expect(first.enableProjectEdits).toBe(true);
    expect(f.ports.pendingSubmissionRef.current).toEqual(first);
    expect([...f.storage.values()].some((value) => value.includes(first.submissionId))).toBe(true);
    f.ports.message = 'A later draft must not replace the pending body';
    f.ports.messageRef.current = f.ports.message;
    f.allowAck();
    createWorkspaceSubmissionActions(f.ports).submitMessage({
      taskId: 'task-a',
      pendingSubmissionId: first.submissionId,
    });
    await Promise.all(f.jobs);
    expect(f.requests).toEqual([first, first]);
    expect(f.ports.pendingSubmissionRef.current).toBeNull();
    expect(f.ports.updateMessage).not.toHaveBeenCalled();
  });

  it('does not dispatch a stale task gesture or authorize work when local persistence fails', async () => {
    const f = fixture();
    const actions = createWorkspaceSubmissionActions(f.ports);
    actions.submitMessage({ taskId: 'task-before-switch', pendingSubmissionId: null });
    expect(f.requests).toHaveLength(0);
    vi.stubGlobal('localStorage', {
      setItem: () => {
        throw new Error('DISK_FULL');
      },
    });
    actions.submitMessage({ taskId: 'task-a', pendingSubmissionId: null });
    await Promise.all(f.jobs);
    expect(f.requests).toHaveLength(0);
    expect(f.ports.pendingSubmissionRef.current).toBeNull();
    expect(f.ports.attachments.consume).not.toHaveBeenCalled();
    expect(f.ports.setSubmissionError).toHaveBeenCalled();
  });

  it('does not clear a newer submission when an old receipt arrives late', () => {
    const f = fixture();
    const current = { submissionId: 'new-submission', taskId: 'task-a' } as SubmitUserMessageInput;
    const old = { submissionId: 'old-submission', taskId: 'task-a' } as SubmitUserMessageInput;
    f.ports.pendingSubmissionRef.current = current;
    createWorkspaceSubmissionActions(f.ports).receiveSubmission(receipt(old.submissionId), old);
    expect(f.ports.pendingSubmissionRef.current).toBe(current);
    expect(f.ports.attachments.consume).not.toHaveBeenCalled();
    expect(f.ports.setPendingSubmission).not.toHaveBeenCalled();
  });

  it('keeps the newest durable receipt when independent read and submit responses arrive out of order', () => {
    const f = fixture();
    let current: UserSubmissionReceipt | null = null;
    f.ports.setSubmissionReceipt = (update) => {
      current = typeof update === 'function' ? update(current) : update;
    };
    const actions = createWorkspaceSubmissionActions(f.ports);
    const queued = {
      ...receipt('first'),
      taskId: 'task-a',
      sequence: 1,
      status: 'QUEUED' as const,
    };
    const applied = { ...queued, status: 'APPLIED' as const };
    actions.receiveSubmission(applied);
    actions.receiveSubmission(queued);
    expect(current).toBe(applied);
    const second = { ...queued, submissionId: 'second', sequence: 2 };
    actions.receiveSubmission(second);
    actions.receiveSubmission(applied);
    actions.receiveSubmission({ ...second, status: 'RECEIVED' });
    expect(current).toBe(second);
  });
});
