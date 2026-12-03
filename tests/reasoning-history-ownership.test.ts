import { openStore } from '../packages/storage/src/index.js';
import { expect, it } from 'vitest';
import { reasoningHistoryItem } from '../packages/contracts/src/reasoning-history-index.js';
import {
  issuedDirectedReport,
  reasoningNavigationPage,
} from '../packages/storage/src/reasoning-history-page.js';
import { branchFixture } from './helpers/backend-branches.js';
import { reasoningSidebarFixture } from './fixtures/reasoning-sidebar.js';

it('refreshes compact history after either writer commits, and isolates rolled-back records and task filters', () => {
  const f = branchFixture();
  const other = openStore(f.directory);
  try {
    const task = f.current().view.task,
      address = { taskId: task.id, limit: 16 };
    const { unit } = f.engine.userReasoningStart({
      taskId: task.id,
      workUnitId: 'history-owner',
      expectedOwnerEpoch: task.ownerEpoch,
      expectedRunId: null,
      expectedRevision: task.revision,
      question: '原题',
      maxCalls: 6,
      execution: { kind: 'BILATERAL_DIALOGUE' },
      runPolicy: { maxSteps: 8 },
    });
    const raw = () => reasoningNavigationPage(f.store, task.id, 0, 16);
    const history = () => f.engine.userReasoningHistory(address);
    const copy = (question: string) => ({ ...unit, question });
    expect(raw()).toBe(raw());
    expect(history().hasAutomaticTriggers).toBe(false);
    f.store.putRecord('reasoning-auto-trigger', 'another-chat', { taskId: 'other' });
    expect(history().hasAutomaticTriggers).toBe(false);
    f.store.putRecord('reasoning-auto-trigger', 'this-chat', { taskId: task.id });
    expect(history().hasAutomaticTriggers).toBe(true);
    expect(() =>
      f.store.db.transaction(() => {
        f.store.putRecord('reasoning-work-unit', unit.workUnitId, copy('未提交'));
        expect(history().units[0]?.question).toBe('未提交');
        throw Error('rollback');
      })(),
    ).toThrow('rollback');
    expect(history().units[0]?.question).toBe('原题');
    other.putRecord('reasoning-work-unit', unit.workUnitId, copy('另一写入连接提交的题目'));
    expect(history().units[0]?.question).toBe('另一写入连接提交的题目');
    for (const state of ['active', 'report'] as const) {
      const source = { ...unit, dialogue: reasoningSidebarFixture(state).unit.dialogue! };
      const current = { ...source, state: 'RETURNED' as const };
      f.store.putRecord('reasoning-work-unit', unit.workUnitId, current);
      expect(history().units[0]).toEqual(reasoningHistoryItem(current));
    }
    const stale = { ...unit, inputVersion: unit.inputVersion + 1 };
    f.store.putRecord('reasoning-work-unit', unit.workUnitId, stale);
    expect(history().units[0]?.state).toBe('STALE');
    expect(issuedDirectedReport(f.store, 'other', 'no-report')).toBeUndefined();
  } finally {
    other.close();
    f.close();
  }
});
