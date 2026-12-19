import { describe, expect, it } from 'vitest';
import { describeRun } from '../apps/desktop/src/renderer/workspace-run-indicator.js';

const active = {
  state: 'ACTIVE' as const,
  stepsAllocated: 5,
  maxSteps: 5,
  reason: null,
};

describe('conversation header run indicator', () => {
  it('keeps the final allocated step active until the worker actually stops', () => {
    expect(describeRun('RUNNING', active, false)).toEqual({ label: '运行中', tone: 'active' });
    expect(describeRun('RUNNING', active, true).label).toBe('待批准');
    expect(describeRun('CANCELLED', active, true).label).toBe('已取消');
    expect(describeRun('ACCEPTED', active, true).label).toBe('已验收');
  });

  it('distinguishes pausing from paused and separates delivery from interruption', () => {
    expect(describeRun('RUNNING', { ...active, state: 'PAUSING' }, false).label).toBe('正在暂停');
    expect(describeRun('READY', { ...active, state: 'PAUSED' }, false).label).toBe('已暂停');
    const stopped = { ...active, state: 'STOPPED' as const, reason: 'DELIVERED' };
    expect(describeRun('READY', stopped, false).label).toBe('已回复');
    expect(describeRun('READY', { ...stopped, reason: 'USER_INTERRUPTED' }, false).label).toBe(
      '已停止',
    );
    expect(describeRun('READY', { ...stopped, reason: 'NEEDS_INPUT' }, false).label).toBe(
      '等待补充',
    );
    expect(describeRun('READY', null, false).label).toBe('就绪');
    expect(describeRun('BUDGET_EXHAUSTED', stopped, false).tone).toBe('attention');
  });
});
