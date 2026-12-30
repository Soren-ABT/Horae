import { describe, expect, it } from 'vitest';
import { reviewHistoryScope } from '../apps/desktop/src/renderer/collaboration-history-scope.js';
import { openStore } from '../packages/storage/src/index.js';
import { legacyReviewDirectory } from './fixtures/legacy-review-history.js';

type Task = Parameters<typeof reviewHistoryScope>[0];
const task = (id: string): Task => ({
  view: { task: { id } },
  collaboration: null,
  turns: Array.from({ length: 20 }, () => ({ taskId: id, responseArtifactHash: null })),
  totalTurns: 21,
});
const event = (
  taskId: string,
  type = 'UserCollaborationConfigured',
  planId: unknown = 'archived',
) => ({
  taskId,
  type,
  payload: { detail: { planId } },
});

describe('read-only review history discovery', () => {
  it('keeps unrelated, malformed, cross-task and uncommitted records out of ordinary chats', () => {
    const conversation = task('mine');
    expect(reviewHistoryScope(conversation, [])).toBeNull();
    expect(
      reviewHistoryScope(conversation, [
        event('mine', 'ReviewGateRemoved'),
        event('mine', 'UserProposalRecorded'),
        event('elsewhere'),
        event('mine', 'UserCollaborationConfigured', []),
        { ...event('mine'), payload: { detail: null } },
      ]),
    ).toBeNull();
    expect(reviewHistoryScope({ ...conversation, totalTurns: 20 }, [event('mine')])).toBeNull();
    expect(
      reviewHistoryScope(
        {
          ...conversation,
          totalTurns: 20,
          collaboration: { recentStages: [{ taskId: 'elsewhere' }] },
        },
        [],
      ),
    ).toBeNull();
  });
  it('uses a delivered stage in the visible task even after the writer has been detached', () => {
    const delivered = {
      taskId: 'mine',
      responseArtifactHash: '0'.repeat(64),
      collaboration: {
        planId: 'retired',
        revision: 1,
        generation: 1,
        phase: 'SOLVE' as const,
        round: 1,
        inputVersion: 1,
        contractVersion: 1,
        authorizationVersion: 1,
      },
    };
    const conversation = { ...task('mine'), totalTurns: 1, turns: [delivered] };
    expect(reviewHistoryScope(conversation, [])).toEqual({
      taskId: 'mine',
      plans: [],
      earlier: false,
    });
    expect(
      reviewHistoryScope(
        { ...conversation, turns: [{ ...delivered, responseArtifactHash: null }] },
        [event('mine')],
      ),
    ).toBeNull();
    expect(
      reviewHistoryScope({ ...conversation, turns: [{ ...delivered, taskId: 'elsewhere' }] }, []),
    ).toBeNull();
  });
  it('finds older reviews from existing run events and deduplicates configured and disabled events', () => {
    const conversation = task('mine');
    expect(
      reviewHistoryScope(conversation, [
        event('mine'),
        event('mine', 'UserCollaborationDisabled'),
        event('mine', 'UserCollaborationConfigured', 'second'),
      ]),
    ).toEqual({ taskId: 'mine', plans: ['archived', 'second'], earlier: true });
  });
  it('retains the order and empty second configuration from the frozen migration fixture', () => {
    const history = legacyReviewDirectory('generations');
    try {
      const store = openStore(history.directory);
      try {
        const scope = reviewHistoryScope(task(history.taskId), store.events(history.taskId));
        expect(scope?.earlier).toBe(true);
        expect(scope?.plans).toHaveLength(2);
        const rows = store.recordsForTask<{ planId: string }>(
          'user-collaboration-stage',
          history.taskId,
        );
        expect(scope?.plans.map((id) => rows.filter((row) => row.planId === id).length)).toEqual([
          4, 0,
        ]);
      } finally {
        store.close();
      }
    } finally {
      history.close();
    }
  });
});
