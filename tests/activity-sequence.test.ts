import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ActivityEntry } from '../packages/contracts/src/activity.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import {
  ActivityBurst,
  activityBursts,
  ActivityNarration,
} from '../apps/desktop/src/renderer/features/chat/activity-burst.js';
import {
  activityTone,
  activityHeadline,
  formatDuration,
  rowsOf,
} from '../apps/desktop/src/renderer/features/chat/activity-format.js';
import {
  activityWindow,
  ActivityRows,
} from '../apps/desktop/src/renderer/features/chat/activity-inline.js';
import { groupActivityRows } from '../apps/desktop/src/renderer/features/chat/activity-series.js';

const task = { view: { task: { id: 'sample' } }, toolRequests: [] } as unknown as UserTaskView;

function receipt(id: string, extra: Partial<ActivityEntry> = {}): ActivityEntry {
  return {
    id,
    tool: 'project.read',
    kind: 'tool',
    taskId: 'sample',
    turnId: 'turn-' + id,
    status: 'OK',
    target: 'source.ts',
    files: [],
    reason: null,
    durationMs: 119999,
    startedAt: null,
    endedAt: null,
    ...extra,
  };
}

describe('transcript activity sequence', () => {
  it('uses the same disclosure and the first anchor when consecutive tool turns arrive', () => {
    const messages = ['a', 'b', 'c', 'd'].map((id) => ({
      id,
      turnId: 'turn-' + id,
      role: 'assistant',
      kind: 'tool',
      internal: id === 'a',
      excerpt: id === 'a' ? 'internal note' : 'Requested 1 tool operation(s).',
    })) as UserTaskView['messages'];
    const groups = new Map(
      messages.map(({ id, turnId }) => [id, { turnId: turnId!, entries: [receipt(id)] }]),
    );
    const single = activityBursts(messages.slice(0, 1), groups, new Set());
    const many = activityBursts(messages, groups, new Set(['turn-c']));
    expect([...many.runs.keys()]).toEqual(['a', 'd']);
    expect([...many.inside]).toEqual(['b']);
    expect(many.runs.get('a')?.map((part) => part.note)).toEqual([null, null]);
    expect(many.narration.size).toBe(0);
    const render = (result: typeof single) =>
      renderToStaticMarkup(
        createElement(ActivityBurst, { parts: result.runs.get('a')!, task, hash: 'first' }),
      );
    expect(render(single)).toContain('已读取 source.ts');
    expect(render(single)).toContain('2m 00s');
    expect(render(many)).toContain('已读取 1 个文件');
    expect(render(many)).toContain('2 项');
    expect(render(many)).toContain('data-activity-turns="turn-a turn-b"');
    for (const html of [render(single), render(many)]) {
      expect(html).toMatch(/^<details .*data-message-hash="first"/);
      expect(html).not.toContain('internal note');
      expect(html).not.toContain('Requested');
    }
  });

  it('leaves each public update readable above its own group without promoting generated or private text', () => {
    const first = '我先核对 **统计口径**。';
    const next = '同一个人每天都有可能访问，我会再核对周汇总。';
    const messages = [
      first,
      first,
      'Requested 1 tool operation(s).',
      'private',
      '{"tool":"a"}',
      next,
      'Continuing the provider session.',
    ].map((excerpt, index) => ({
      id: String(index),
      turnId: 'turn-' + index,
      role: 'assistant',
      kind: 'tool',
      internal: index === 3,
      excerpt,
      reasoningSummary: index === 0 ? first : undefined,
    })) as UserTaskView['messages'];
    const groups = new Map(
      messages.map(({ id, turnId }) => [id, { turnId: turnId!, entries: [receipt(id)] }]),
    );
    const bursts = activityBursts(messages, groups, new Set());
    expect([...bursts.runs.keys()]).toEqual(['0', '5']);
    expect([...bursts.narration.entries()]).toEqual([
      ['0', first],
      ['5', next],
    ]);
    expect(bursts.runs.get('0')!.every((part) => !part.note && !part.summary)).toBe(true);
    const html = renderToStaticMarkup(
      createElement(ActivityNarration, { text: bursts.narration.get('0') }),
    );
    expect(html).toContain('<strong>统计口径</strong>');
    expect(activityBursts(messages, new Map(), new Set()).narration).toEqual(bursts.narration);
  });

  it('names dispatched work and counts completed commands without obscuring a failure', () => {
    const done = receipt('cmd', { kind: 'command', tool: 'workspace.run', target: 'pnpm test' });
    const active = receipt('active', {
      ...done,
      id: 'next',
      status: 'RUNNING',
      pendingState: 'DISPATCHED',
      target: 'pnpm build',
    });
    const title = (...entries: ActivityEntry[]) => activityHeadline({ turnId: 't', entries });
    expect(title(done, active)).toBe('正在运行 pnpm build');
    expect(
      title(done, { ...active, tool: 'workspace.read', kind: 'tool', target: 'metrics.md' }),
    ).toBe('正在读取 metrics.md');
    expect(title(done, { ...active, status: 'OK', pendingState: undefined })).toBe(
      '运行了 2 条命令',
    );
    expect(title({ ...done, status: 'FAILED' }, active)).toContain('1 项失败');
    const render = (entries: ActivityEntry[]) =>
      renderToStaticMarkup(
        createElement(ActivityBurst, {
          parts: [{ group: { turnId: 't', entries }, note: null }],
          task,
        }),
      );
    expect(render([done])).toContain('data-direct-command="true"');
    expect(render([done, active])).not.toContain('data-direct-command');
  });

  it('coalesces plain file captions but keeps findings even when short', () => {
    const messages = [
      '我先检查 source.ts。',
      'Reading `source.ts`.',
      '缺少 source.ts。',
      'Checked source.ts and found a mismatch.',
    ].map((excerpt, index) => ({
      id: String(index),
      turnId: 'turn-' + index,
      role: 'assistant',
      kind: 'tool',
      internal: false,
      excerpt,
    })) as UserTaskView['messages'];
    const groups = new Map(
      messages.map(({ id, turnId }) => [id, { turnId: turnId!, entries: [receipt(id)] }]),
    );
    const bursts = activityBursts(messages, groups, new Set());
    expect([...bursts.narration.keys()]).toEqual(['2', '3']);
    expect(bursts.runs.get('0')).toHaveLength(2);
  });

  it('highlights dispatched requests separately from queued or interrupted operations', () => {
    const dispatched = receipt('a', { status: 'RUNNING', pendingState: 'DISPATCHED' });
    const queued = receipt('b', { status: 'RUNNING', pendingState: 'QUEUED' });
    expect(activityTone([receipt('done')])).toBe('done');
    expect(activityTone([queued])).toBe('waiting');
    expect(activityTone([queued, dispatched])).toBe('running');
    expect(activityTone([dispatched, receipt('old', { status: 'STALE' })])).toBe('attention');
    expect(activityTone([{ ...dispatched, pendingState: 'RECOVERY_REQUIRED' }])).toBe('attention');
    expect(formatDuration(59_999)).toBe('1m 00s');
  });

  it('collapses repeated observations before paging and never crosses an explanation or a failure', () => {
    const command = rowsOf(
      receipt('check', { tool: 'workspace.run', kind: 'command', target: 'pnpm test' }),
    )[0]!;
    const queries = ['draft', 'labels', 'notes', 'history', 'archive', 'dates', 'event'].flatMap(
      (target, n) => rowsOf(receipt('q' + n, { kind: 'search', tool: 'workspace.search', target })),
    );
    const grouped = groupActivityRows([command, ...queries], task);
    expect(grouped.map((row) => row.key)).toEqual(['check', 'q0']);
    expect(grouped[1]?.series?.items).toEqual(queries);
    expect(activityWindow(grouped, false, false).long).toBe(false);
    // Only one disclosure is needed when every call in the burst is the same kind.
    expect(groupActivityRows(queries, task)).toHaveLength(queries.length);
    const marked = new Map([['q3', 'user-facing note']]);
    for (const items of [
      groupActivityRows(queries, task, marked),
      groupActivityRows(queries, task, undefined, marked),
      groupActivityRows(
        queries.map((row) => (row.key === 'q3' ? { ...row, status: 'FAILED' } : row)),
        task,
      ),
    ]) {
      expect(items.map((row) => row.key)).toEqual(['q0', 'q3', 'q4']);
      expect(items[1]?.series).toBeUndefined();
    }
    const commands = Array.from({ length: 4 }, (_, index) => ({ ...command, key: String(index) }));
    expect(
      groupActivityRows([...commands, ...queries], task).filter((row) => row.commandEntry),
    ).toHaveLength(4);
  });

  it('keeps identically named integrations separate and renders no private parameters', () => {
    const calls = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) =>
      receipt(id, { tool: 'mcp.call', target: null }),
    );
    const toolRequests = calls.map(({ id, taskId, turnId }, index) => ({
      id,
      taskId,
      sourceTurnId: turnId,
      call: {
        name: 'mcp.call',
        arguments: {
          serverId: index < 3 ? 'alpha' : 'beta',
          tool: index === 6 ? 'metadata' : 'video_view',
          arguments: { token: 'NOT_FOR_DISPLAY' },
        },
      },
    }));
    const context = { ...task, toolRequests } as unknown as UserTaskView;
    const rows = calls.flatMap(rowsOf);
    const compact = groupActivityRows(rows, context);
    expect(compact.map((row) => row.series?.items.length ?? 1)).toEqual([3, 3, 1]);
    expect(groupActivityRows(rows, task)).toHaveLength(7);
    const html = renderToStaticMarkup(createElement(ActivityRows, { rows, task: context }));
    expect(html.match(/3 次调用/g)).toHaveLength(2);
    expect(html).toContain('video_view');
    expect(html).toContain('metadata');
    expect(html).not.toMatch(/NOT_FOR_DISPLAY|alpha|beta/);
  });

  it('keeps failed and pending rows visible beyond the first six without reordering them', () => {
    const done = Array.from({ length: 8 }, (_, i) => receipt('ok' + i)).flatMap(rowsOf);
    const rows = [
      ...done,
      ...rowsOf(receipt('failed', { status: 'FAILED' })),
      ...rowsOf(receipt('waiting', { status: 'RUNNING', pendingState: 'QUEUED' })),
    ];
    const html = renderToStaticMarkup(createElement(ActivityRows, { rows, task }));
    expect(html).toContain('再显示 2 项');
    expect(html).toContain('隐藏已完成记录');
    expect(activityWindow(rows, false, false).shown).toEqual([
      ...done.slice(0, 6),
      ...rows.slice(8),
    ]);
    expect(html).toContain('失败');
    expect(html).toContain('已排队');
    expect(activityWindow(rows, true, false).shown).toEqual(rows);
    expect(activityWindow(done, false, false, new Set(['ok7'])).shown.at(-1)?.key).toBe('ok7');
    expect(activityWindow(rows, false, true).shown.map((row) => row.key)).toEqual([
      'failed',
      'waiting',
    ]);
    expect(activityWindow(done, false, true)).toMatchObject({
      shown: [],
      filtered: true,
      canFilter: true,
    });
    expect(activityWindow(done, false, false).canFilter).toBe(false);
  });
});
