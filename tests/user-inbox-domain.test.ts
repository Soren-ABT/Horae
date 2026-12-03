import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SubmitUserMessageInput } from '../packages/contracts/src/user-task.js';
import { branchFixture } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  fixtures.splice(0).forEach((e) => e.close());
});
function fixture() {
  const e = branchFixture();
  fixtures.push(e);
  return e;
}
function input(e: ReturnType<typeof fixture>): SubmitUserMessageInput {
  const current = e.current();
  return {
    taskId: e.taskId,
    submissionId: 'durable-submission',
    message: 'One frozen input and one bounded run.',
    intent: 'ADVANCE',
    expectedInputVersion: current.view.task.inputVersion,
    expectedContractVersion: current.view.task.contractVersion,
    expectedAuthorizationVersion: current.view.task.authorizationVersion,
    expectedOwnerEpoch: current.view.task.ownerEpoch,
    expectedRunId: current.state.runId,
    runPolicy: { maxSteps: 2 },
  };
}
function snapshot(e: ReturnType<typeof fixture>) {
  return {
    records: e.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    receipts: e.store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    events: e.store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
    metadata: e.store.db.prepare('SELECT * FROM metadata ORDER BY key').all(),
  };
}
function failEvent(e: ReturnType<typeof fixture>, type: string) {
  const append = e.store.appendEvent.bind(e.store);
  return vi.spyOn(e.store, 'appendEvent').mockImplementation((event) => {
    if (event.type === type) throw new Error('INBOX_DOMAIN_EVENT_FAILED');
    return append(event);
  });
}

describe('submission domain transaction boundaries', () => {
  it('rolls back a receipt and its outbox when queue publication fails, then retries the original identity once', () => {
    const e = fixture(),
      request = input(e);
    const before = snapshot(e);
    const fault = failEvent(e, 'UserSubmissionQueued');
    expect(() => e.engine.userSubmitMessage(request)).toThrow('INBOX_DOMAIN_EVENT_FAILED');
    expect(snapshot(e)).toEqual(before);
    fault.mockRestore();
    const first = e.engine.userSubmitMessage(request);
    const retry = e.engine.userSubmitMessage(request);
    expect(first.receipt.status).toBe('APPLIED');
    expect(retry).toEqual(first);
    expect(e.store.listRecords('user-inbox')).toHaveLength(1);
    expect(e.store.listRecords('user-inbox-outbox')).toHaveLength(1);
    expect(e.store.listRecords('user-message')).toHaveLength(1);
    expect(e.store.listRecords('user-run')).toHaveLength(1);
    expect(
      e.store.events(e.taskId).filter((event) => event.type === 'UserSubmissionApplied'),
    ).toHaveLength(1);
  });

  it.each(['UserRunAuthorized', 'UserSubmissionApplied'])(
    'rejects the same durable submission after %s fails while rolling back its message and run',
    (eventType) => {
      const e = fixture(),
        request = input(e);
      const before = e.engine.view(e.taskId);
      const originalState = e.current().state;
      const fault = failEvent(e, eventType);
      const first = e.engine.userSubmitMessage(request);
      expect(first.receipt).toMatchObject({
        status: 'REJECTED',
        reason: 'SUBMISSION_APPLY_FAILED',
        applied: null,
      });
      expect(e.engine.view(e.taskId)).toEqual(before);
      expect(e.current().state).toEqual(originalState);
      expect(e.store.listRecords('user-message')).toEqual([]);
      expect(e.store.listRecords('user-run')).toEqual([]);
      expect(e.store.getRecord('user-inbox-outbox', request.submissionId)).toMatchObject({
        status: 'REJECTED',
        runId: null,
      });
      fault.mockRestore();
      expect(e.engine.userSubmitMessage(request)).toEqual(first);
      expect(
        e.store
          .events(e.taskId)
          .filter((event) =>
            ['UserRunAuthorized', 'UserMessageAppended', 'UserSubmissionApplied'].includes(
              event.type,
            ),
          ),
      ).toEqual([]);
      expect(
        e.store
          .events(e.taskId)
          .slice(-2)
          .map((event) => event.type),
      ).toEqual(['UserSubmissionQueued', 'UserSubmissionRejected']);
    },
  );
});
