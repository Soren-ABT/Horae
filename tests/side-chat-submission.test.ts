import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SubmitUserMessageInput } from '../packages/contracts/src/user-task.js';
import {
  readPendingSubmission,
  readSideChat,
  savePendingSubmission,
  saveSideChat,
  type SideChatDraft,
} from '../apps/desktop/src/renderer/draft-storage.js';
import { sendSideChat } from '../apps/desktop/src/renderer/features/chat/side-chat-actions.js';

const branch = {
  opened: true,
  input: {
    requestId: 'fork-1',
    taskId: 'parent',
    forkTaskId: 'child',
    expectedRevision: 1,
    throughSequence: 3,
    budgetLimit: 20,
  },
};
const main: SubmitUserMessageInput = {
  taskId: 'child',
  submissionId: 'main',
  message: 'Main instruction',
  intent: 'INTERRUPT',
  attachments: [
    { requestId: 'attach-1', manifestHash: 'a'.repeat(64), selectedItemIds: ['file-1'] },
  ],
  expectedRunId: 'running',
  expectedInputVersion: 1,
  expectedContractVersion: 1,
  expectedAuthorizationVersion: 1,
  expectedOwnerEpoch: 1,
  runPolicy: { maxSteps: 15 },
};

function fixture() {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, raw: string) => storage.set(key, raw),
    removeItem: (key: string) => storage.delete(key),
  });
  const task = {
    view: {
      task: {
        id: 'child',
        inputVersion: 1,
        contractVersion: 1,
        authorizationVersion: 1,
        ownerEpoch: 1,
        allowedCapabilities: [],
      },
      operations: [],
    },
    allowedActions: { append: true },
    run: { id: 'run', state: 'STOPPED', maxSteps: 12 },
    toolRequests: [],
  };
  const inbox: { items: { status: string }[] } = { items: [] };
  const submit = vi.fn(async (input: SubmitUserMessageInput) => ({
    receipt: {
      taskId: input.taskId,
      submissionId: input.submissionId,
      status: 'APPLIED',
      reason: '',
    },
  }));
  vi.stubGlobal('window', {
    horae: {
      getUserTask: async () => task,
      getUserInbox: async () => inbox,
      submitUserMessage: submit,
    },
  });
  const save = (draft: SideChatDraft) => {
    const error = saveSideChat('parent', draft);
    if (error) throw Error(error);
  };
  const read = () => readSideChat('parent').value;
  const send = () => sendSideChat('parent', read(), save);
  save({ branch, message: 'Side instruction' });
  return { submit, task, inbox, save, read, send, storage };
}
afterEach(() => vi.unstubAllGlobals());

describe('side chat and main branch submission ownership', () => {
  it('never replays or clears a pending main-window interrupt and its files', async () => {
    const f = fixture();
    expect(savePendingSubmission(main)).toBe('');
    await expect(f.send()).rejects.toThrow('请在主窗口打开分支');
    expect(f.submit).not.toHaveBeenCalled();
    expect(readPendingSubmission('child').value).toEqual(main);
    expect(f.read()).toEqual({ branch, message: 'Side instruction' });
  });

  it('keeps the original queue identity across a lost acknowledgement and preserves later drafts in both composers', async () => {
    const f = fixture();
    f.inbox.items.push({ status: 'QUEUED' });
    f.submit.mockRejectedValueOnce(Error('ACK_LOST'));
    await expect(f.send()).rejects.toThrow('未收到消息回执');
    const pending = f.read().pending!;
    expect(pending).toMatchObject({
      taskId: 'child',
      message: 'Side instruction',
      intent: 'QUEUE',
    });
    expect(readPendingSubmission('child').value).toBeNull();
    f.save({ ...f.read(), message: 'Later draft' });
    f.inbox.items = [];
    f.task.allowedActions.append = false;
    expect(savePendingSubmission(main)).toBe('');
    await f.send();
    expect(f.submit.mock.calls).toEqual([[pending], [pending]]);
    expect(f.read()).toEqual({ branch, message: 'Later draft' });
    expect(readPendingSubmission('child').value).toEqual(main);
  });

  it('rejects cross-branch receipts and retains the same retry until a matching receipt arrives', async () => {
    const f = fixture();
    f.submit.mockImplementationOnce(async (input) => ({
      receipt: { taskId: 'other', submissionId: input.submissionId, status: 'APPLIED', reason: '' },
    }));
    await expect(f.send()).rejects.toThrow('未收到消息回执');
    const request = f.read().pending!;
    expect(request.intent).toBe('ADVANCE');
    await f.send();
    expect(f.submit.mock.calls).toEqual([[request], [request]]);
    expect(f.read()).toEqual({ branch, message: '' });
  });

  it('retains rejected input and uses a fresh ID when the user submits again', async () => {
    const f = fixture();
    f.task.run.state = 'ACTIVE';
    f.submit.mockImplementationOnce(async (input) => ({
      receipt: {
        taskId: input.taskId,
        submissionId: input.submissionId,
        status: 'REJECTED',
        reason: 'STALE',
      },
    }));
    await expect(f.send()).rejects.toThrow('侧聊消息未提交');
    expect(f.read()).toEqual({ branch, message: 'Side instruction' });
    f.task.run.state = 'STOPPED';
    await f.send();
    const [first, second] = f.submit.mock.calls;
    expect(first![0].intent).toBe('QUEUE');
    expect(second![0].intent).toBe('ADVANCE');
    expect(first![0].submissionId).not.toBe(second![0].submissionId);
  });

  it('cannot replace a newer submission when a previous acknowledgement arrives late', async () => {
    const f = fixture();
    f.submit.mockImplementationOnce(async (input) => {
      f.save({
        ...f.read(),
        message: 'New',
        pending: { ...input, message: 'New', submissionId: 'new' },
      });
      return {
        receipt: {
          taskId: 'child',
          submissionId: input.submissionId,
          status: 'APPLIED',
          reason: '',
        },
      };
    });
    await f.send();
    expect(f.read()).toMatchObject({ message: 'New', pending: { submissionId: 'new' } });
  });

  it('blocks cross-parent or invalid retries and never dispatches if the frozen request cannot be persisted', async () => {
    const f = fixture();
    expect(saveSideChat('other', f.read())).not.toBe('');
    expect(saveSideChat('parent', { ...f.read(), pending: main })).not.toBe('');
    const { attachments: _, ...withoutFiles } = main;
    expect(
      saveSideChat('parent', {
        ...f.read(),
        pending: { ...withoutFiles, taskId: 'other', intent: 'QUEUE' },
      }),
    ).not.toBe('');
    expect(
      saveSideChat('parent', {
        ...f.read(),
        pending: { ...withoutFiles, intent: 'ADVANCE', message: '研'.repeat(22000) },
      }),
    ).not.toBe('');
    const fail = () => {
      throw Error('storage unavailable');
    };
    await expect(sendSideChat('parent', f.read(), fail)).rejects.toThrow('storage unavailable');
    expect(f.submit).not.toHaveBeenCalled();
  });
});
