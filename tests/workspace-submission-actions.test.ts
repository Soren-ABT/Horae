import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceSubmissionActions } from '../apps/desktop/src/renderer/workspace-submission-actions.js';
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
    view: {
      task: {
        id: 'task-a',
        inputVersion: 1,
        contractVersion: 2,
        authorizationVersion: 3,
        ownerEpoch: 4,
      },
    },
    pendingSubmissionRef: { current: null },
    messageRef: { current: 'Original message' },
    attachments: {
      hasItems: false,
      ready: true,
      selections: [],
      consume: vi.fn(),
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
    updateMessage: vi.fn(),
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
  return { submissionId, status: 'APPLIED' } as UserSubmissionReceipt;
}
afterEach(() => vi.unstubAllGlobals());

describe('workspace submission ownership across retries', () => {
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
