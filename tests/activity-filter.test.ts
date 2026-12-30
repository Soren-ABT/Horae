import { describe, expect, it } from 'vitest';
import {
  activityWindow,
  filterActivities,
} from '../apps/desktop/src/renderer/features/chat/activity-filter.js';
import { withApprovalStatus } from '../apps/desktop/src/renderer/features/chat/activity-format.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import {
  ACTIVITY_LIMITS,
  type ActivityEntry,
  type ListActivityView,
} from '../packages/contracts/src/activity.js';
import type { ApprovalRequest } from '../packages/contracts/src/approval.js';

function entry(id: string, props: Partial<ActivityEntry> = {}): ActivityEntry {
  return {
    id,
    taskId: 'task',
    turnId: 'turn',
    kind: 'tool',
    tool: 'workspace.read',
    target: 'src/Reader.ts',
    status: 'OK',
    startedAt: null,
    endedAt: null,
    durationMs: null,
    files: [],
    reason: null,
    ...props,
  };
}

describe('execution activity inspection', () => {
  const rows = [
    entry('command', {
      tool: 'workspace.run',
      target: 'pnpm test [core]',
      kind: 'command',
      status: 'FAILED',
    }),
    entry('file', {
      tool: 'workspace.edit',
      target: null,
      kind: 'file-edit',
      files: [
        { path: 'packages/内核/结果.md', status: 'modified', lines: 'exact', added: 3, removed: 1 },
      ],
    }),
    entry('denied', { status: 'DENIED', reason: 'READ_ALREADY_VISIBLE' }),
    entry('expired', { status: 'STALE' }),
    entry('uncertain', { status: 'UNCONFIRMED' }),
    entry('cancelled', { status: 'CANCELLED' }),
    entry('queued', { status: 'RUNNING', pendingState: 'QUEUED' }),
    entry('waiting', { status: 'RUNNING', pendingState: 'QUEUED' }),
    entry('recover', { status: 'RUNNING', pendingState: 'RECOVERY_REQUIRED' }),
    entry('dispatched', { status: 'RUNNING', pendingState: 'DISPATCHED' }),
    entry('old', { status: 'RUNNING' }),
  ];
  const entries = withApprovalStatus(rows, [
    {
      taskId: 'task',
      status: 'PENDING',
      descriptor: { actionId: 'waiting', sourceTurnId: 'turn', call: { name: 'workspace.read' } },
    } as ApprovalRequest,
  ]);

  it('distinguishes pending approval, queued, dispatched, recovery and every terminal outcome', () => {
    const all = filterActivities(entries, '', '');
    expect(all.rows).toEqual(entries);
    expect(all.options).toHaveLength(entries.length);
    for (const { key, count } of all.options) {
      const { rows } = filterActivities(entries, '', key);
      expect(count).toBe(1);
      expect(rows).toHaveLength(1);
      if (key === 'WAITING_APPROVAL') expect(rows[0]?.id).toBe('waiting');
      if (key === 'QUEUED') expect(rows[0]?.id).toBe('queued');
      if (key === 'RUNNING') expect(rows[0]?.id).toBe('old');
    }
    expect(filterActivities(entries, 'src', 'FAILED').rows).toEqual([]);
    expect(filterActivities(entries, 'src', 'FAILED').options).toContainEqual({
      key: 'FAILED',
      label: '失败',
      count: 0,
    });
    expect(filterActivities(entries, 'src', 'DENIED').rows[0]?.id).toBe('denied');
  });

  it('supports literal commands, localized tool and reason text, IDs and Windows paths', () => {
    for (const [query, id] of [
      [' [core] ', 'command'],
      ['RUN', 'command'],
      ['工作副本', 'file'],
      ['Ｐａｃｋａｇｅｓ\\内核', 'file'],
      ['结果.md', 'file'],
      ['跳过重复读取', 'denied'],
      ['src\\reader.TS', 'denied'],
    ] as const)
      expect(filterActivities(entries, query, '').rows[0]?.id).toBe(id);
    expect(filterActivities(entries, '     ', '').rows).toEqual(entries);
    expect(filterActivities(entries, '.*', '').rows).toEqual([]);
    try {
      setInterfaceLanguage('en-US');
      const found = filterActivities(entries, 'working copy', 'OK');
      expect(found.rows[0]?.id).toBe('file');
      expect(found.options.find(({ key }) => key === 'WAITING_APPROVAL')?.label).toBe(
        'Awaiting confirmation',
      );
    } finally {
      setInterfaceLanguage('zh-CN');
    }
  });

  it('preserves a selected status after the last matching action settles', () => {
    const settled = filterActivities([entry('completed')], '', 'DISPATCHED');
    expect(settled.rows).toEqual([]);
    expect(settled.options).toContainEqual({ key: 'DISPATCHED', label: '正在运行', count: 0 });
  });

  it('bounds expansion and distinguishes omitted records from older unrequested ones', () => {
    const view = (count: number, total: number): ListActivityView => ({
      taskId: 'task',
      entries: Array.from({ length: count }, (_, index) => entry(String(index))),
      total,
      running: 0,
    });
    expect(activityWindow(view(49, 49), 50)).toEqual({ next: 0, caption: '' });
    expect(activityWindow(view(50, 81), 50).next).toBe(81);
    expect(activityWindow(view(50, 267), 50).next).toBe(ACTIVITY_LIMITS.limit);
    expect(activityWindow(view(100, 267), 100)).toMatchObject({
      next: 0,
      caption: expect.stringContaining('最近 100 条'),
    });
    expect(activityWindow(view(45, 50), 50)).toMatchObject({
      next: 0,
      caption: expect.stringContaining('5 条无法显示'),
    });
    expect(activityWindow(view(0, 100), 50)).toMatchObject({
      next: 100,
      caption: expect.stringContaining('50 条无法显示'),
    });
    expect(activityWindow(view(72, 123), 100)).toEqual({
      next: 0,
      caption: '最近 100 条中可筛选 72 条，有 28 条无法显示。',
    });
  });
});
