import { describe, expect, it } from 'vitest';
import {
  activityHeadline,
  activityIcon,
  formatDuration,
  groupByTurn,
  groupHeadline,
  rowsOf,
  verbOf,
  withApprovalStatus,
} from '../apps/desktop/src/renderer/features/chat/activity-format.js';
import type { ActivityEntry } from '../packages/contracts/src/activity.js';
import type { ApprovalRequest } from '../packages/contracts/src/approval.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import { activityStreamSummary } from '../apps/desktop/src/renderer/features/chat/activity-stream.js';
import { activitiesForMessages } from '../apps/desktop/src/renderer/workspace-transcript-state.js';

/**
 * The transcript groups executed calls by the turn that proposed them and shows
 * what the receipt says. These tests pin the two ways that goes wrong: a row
 * landing under a turn it did not come from, and a number appearing that the
 * record never measured.
 */

function entry(overrides: Partial<ActivityEntry> & { id: string }): ActivityEntry {
  return {
    taskId: 'task-1',
    turnId: 'turn-1',
    tool: 'workspace.read',
    kind: 'tool',
    target: 'demo.txt',
    status: 'OK',
    startedAt: '2026-11-07T06:20:11.000Z',
    endedAt: '2026-11-07T06:20:12.000Z',
    durationMs: 1000,
    files: [],
    reason: null,
    ...overrides,
  };
}

describe('groupByTurn', () => {
  it('explains withheld reads without offering an invented file result', () => {
    const row = (reason: string) =>
      rowsOf(entry({ id: 'read', status: 'DENIED', durationMs: null, reason }))[0]!;
    expect(row('READ_ALREADY_VISIBLE').reason).toContain('跳过重复读取');
    expect(row('READ_LOOP_STALLED').reason).toContain('停止自动推进');
    expect(row('READ_ALREADY_VISIBLE')).not.toHaveProperty('readEntry');
    expect(row('WORKSPACE_ERROR').reason).toBe('WORKSPACE_ERROR');
    try {
      setInterfaceLanguage('en-US');
      expect(row('READ_ALREADY_VISIBLE').reason).toContain('Skipped the repeated read');
      expect(row('READ_LOOP_STALLED').reason).toContain('The run stopped');
    } finally {
      setInterfaceLanguage('zh-CN');
    }
  });
  it('uses the same action glyph for proposals, receipts and file rows', () => {
    const read = entry({ id: 'read', tool: 'project.read' });
    const list = entry({ id: 'list', tool: 'project.list' });
    expect(rowsOf(read)[0]?.icon).toBe('book-open');
    expect(activityIcon(list)).toBe('folder');
    expect(activityIcon({ kind: 'file-edit', tool: 'workspace.edit' })).toBe('pencil');
    expect(activityIcon({ kind: 'command', tool: 'workspace.run' })).toBe('monitor-run');
  });

  it('keeps the receipt on its own tool-only turn when the answer is in a later turn', () => {
    const groups = groupByTurn([entry({ id: 'call' })]);
    const activities = activitiesForMessages(
      [
        { id: 'proposal', turnId: 'turn-1', role: 'assistant', kind: 'tool' },
        { id: 'reply', turnId: 'turn-2', role: 'assistant', kind: 'answer' },
      ],
      groups,
    );
    expect([...activities.keys()]).toEqual(['proposal']);
    expect(activities.get('proposal')).toBe(groups.get('turn-1'));
  });

  it('anchors the group once on a proposal and falls back to a visible reply on another page', () => {
    const groups = groupByTurn([entry({ id: 'call' })]);
    const reply = { id: 'reply', turnId: 'turn-1', role: 'assistant', kind: 'answer' } as const;
    const proposal = { ...reply, id: 'proposal', kind: 'tool' } as const;
    for (const page of [
      [reply, proposal],
      [proposal, reply],
    ]) {
      expect([...activitiesForMessages(page, groups).keys()]).toEqual(['proposal']);
    }
    expect([...activitiesForMessages([reply], groups).keys()]).toEqual(['reply']);
    expect(activitiesForMessages([{ ...reply, kind: 'invalid' }], groups).size).toBe(0);
  });

  it('counts distinct paths actually read and keeps unsuccessful outcomes visible', () => {
    const a = entry({ id: 'first', tool: 'project.read', target: 'release-note.md' });
    const b = entry({ id: 'second', tool: 'project.read', target: 'pickup-log.md' });
    const group = { turnId: 'turn-1', entries: [a, b, { ...a, id: 'more-bytes' }] };
    expect(activityHeadline(group)).toBe('已读取 2 个文件');
    expect(activityHeadline({ ...group, entries: [a] })).toBe('已读取 release-note.md');
    expect(activityHeadline({ ...group, entries: [a, { ...b, status: 'FAILED' }] })).toBe(
      '1 项已完成，1 项失败',
    );
  });

  it('drops rows with no turn, because there is no message to anchor them to', () => {
    const groups = groupByTurn([
      entry({ id: 'a', turnId: null }),
      entry({ id: 'b', turnId: 'turn-1' }),
    ]);
    expect([...groups.keys()]).toEqual(['turn-1']);
    expect(groups.get('turn-1')?.entries.map((item) => item.id)).toEqual(['b']);
  });

  it('orders a group oldest first even though the view returns newest first', () => {
    const groups = groupByTurn([
      entry({ id: 'late', startedAt: '2026-11-07T06:20:20.000Z' }),
      entry({ id: 'early', startedAt: '2026-11-07T06:20:10.000Z' }),
      entry({ id: 'middle', startedAt: '2026-11-07T06:20:15.000Z' }),
    ]);
    expect(groups.get('turn-1')?.entries.map((item) => item.id)).toEqual([
      'early',
      'middle',
      'late',
    ]);
  });

  it('keeps rows without a dispatch stamp behind the measured ones', () => {
    const groups = groupByTurn([
      entry({ id: 'unstamped', startedAt: null, endedAt: null, durationMs: null }),
      entry({ id: 'stamped', startedAt: '2026-11-07T06:20:10.000Z' }),
    ]);
    expect(groups.get('turn-1')?.entries.map((item) => item.id)).toEqual(['stamped', 'unstamped']);
  });

  it('separates turns so one group never swallows another', () => {
    const groups = groupByTurn([
      entry({ id: 'a', turnId: 'turn-1' }),
      entry({ id: 'b', turnId: 'turn-2' }),
      entry({ id: 'c', turnId: 'turn-1' }),
    ]);
    expect(groups.get('turn-1')?.entries.map((item) => item.id)).toEqual(['a', 'c']);
    expect(groups.get('turn-2')?.entries.map((item) => item.id)).toEqual(['b']);
  });
});

describe('groupHeadline', () => {
  it('names both halves of a mixed turn in the reference wording', () => {
    expect(
      groupHeadline([entry({ id: 'a', kind: 'file-edit' }), entry({ id: 'b', kind: 'command' })]),
    ).toBe('编辑了文件，运行了命令');
  });

  it('shows actual outcomes when a group includes a failed or unfinished action', () => {
    expect(
      groupHeadline([
        entry({ id: 'a', kind: 'file-edit', status: 'DENIED' }),
        entry({ id: 'b', kind: 'command', status: 'OK' }),
        entry({ id: 'c', kind: 'command', status: 'RUNNING', pendingState: 'DISPATCHED' }),
      ]),
    ).toBe('1 项被拒绝，1 项已完成，1 项正在运行');
  });

  it('does not claim work the group does not contain', () => {
    expect(groupHeadline([entry({ id: 'a', kind: 'command' })])).toBe('运行了命令');
    expect(groupHeadline([entry({ id: 'a', kind: 'search' })])).toBe('搜索了内容');
  });
});

describe('verbOf', () => {
  it('labels only the exact queued tool awaiting user confirmation, including the run panel', () => {
    const hold = entry({
      id: 'edit',
      tool: 'workspace.edit',
      kind: 'file-create',
      status: 'RUNNING',
      pendingState: 'QUEUED',
    });
    const other = { ...hold, id: 'queued' };
    const approval = {
      taskId: hold.taskId,
      status: 'PENDING',
      descriptor: { actionId: hold.id, sourceTurnId: hold.turnId, call: { name: hold.tool } },
    } as ApprovalRequest;
    const entries = withApprovalStatus([hold, other], [approval]);
    expect(activityHeadline({ turnId: 'turn-1', entries: [entries[0]!] })).toBe(
      '等待确认 demo.txt',
    );
    expect(groupHeadline(entries)).toBe('1 项等待确认，1 项已排队');
    expect(entries.flatMap(rowsOf).map((row) => row.verb)).toEqual(['等待确认', '已排队']);
    expect(
      activityStreamSummary(
        {
          taskId: hold.taskId,
          entries: [hold, other],
          running: 2,
          total: 2,
          pendingCounts: { QUEUED: 2, DISPATCHED: 0, RECOVERY_REQUIRED: 0 },
        },
        entries,
      ),
    ).toBe('1 项等待确认 · 1 项已排队 · 共 2 项');
    expect(rowsOf(hold)[0]?.verb).toBe('已排队');
    for (const mismatch of [
      { ...hold, taskId: 'other' },
      { ...hold, turnId: 'next' },
      { ...hold, tool: 'workspace.run' },
    ]) {
      expect(withApprovalStatus([mismatch], [approval]).flatMap(rowsOf)[0]?.verb).toBe('已排队');
    }
    expect(
      withApprovalStatus([hold], [{ ...approval, status: 'APPROVED' }]).flatMap(rowsOf)[0]?.verb,
    ).toBe('已排队');
    const dispatched = { ...hold, pendingState: 'DISPATCHED' as const };
    expect(withApprovalStatus([dispatched], [approval]).flatMap(rowsOf)[0]?.verb).toBe('正在创建');
    try {
      setInterfaceLanguage('en-US');
      expect(rowsOf(entries[0]!)[0]?.verb).toBe('Awaiting confirmation');
    } finally {
      setInterfaceLanguage('zh-CN');
    }
  });
  it('shows pending receipts without describing queued or interrupted work as executing', () => {
    const queued = entry({ id: 'a', kind: 'command', status: 'RUNNING', pendingState: 'QUEUED' });
    const running = entry({
      id: 'b',
      kind: 'command',
      status: 'RUNNING',
      pendingState: 'DISPATCHED',
    });
    const recovery = entry({
      id: 'c',
      kind: 'command',
      status: 'RUNNING',
      pendingState: 'RECOVERY_REQUIRED',
    });
    expect([queued, running, recovery].map((item) => rowsOf(item)[0]?.verb)).toEqual([
      '已排队',
      '正在运行',
      '等待恢复',
    ]);
    expect(groupHeadline([queued, running, recovery, queued])).toBe(
      '2 项已排队，1 项正在运行，1 项等待恢复',
    );
    const legacy = { taskId: 'task-1', entries: [queued], running: 4, total: 8 };
    expect(activityStreamSummary(legacy)).toBe('4 项尚未结束 · 共 8 项');
    expect(
      activityStreamSummary({
        ...legacy,
        pendingCounts: { QUEUED: 2, DISPATCHED: 1, RECOVERY_REQUIRED: 1 },
      }),
    ).toBe('2 项已排队 · 1 项正在运行 · 1 项等待恢复 · 共 8 项');
  });
  it('reads the settled status, not the kind alone', () => {
    expect(verbOf('command', 'OK')).toBe('已运行');
    expect(verbOf('command', 'RUNNING')).toBe('尚未结束');
    expect(verbOf('command', 'DENIED')).toBe('命令被拒绝');
    expect(verbOf('file-edit', 'FAILED')).toBe('编辑失败');
    expect(verbOf('tool', 'CANCELLED')).toBe('调用已取消');
    expect(verbOf('file-create', 'OK')).toBe('已创建');
  });

  it('takes the verb from the tool name when the kind is only "tool"', () => {
    expect(verbOf('tool', 'OK', 'workspace.read')).toBe('已读取');
    expect(verbOf('tool', 'OK', 'workspace.list')).toBe('已列出');
    expect(verbOf('tool', 'OK', 'tools.discover')).toBe('已查询');
    expect(verbOf('tool', 'OK', 'unknown.whatever')).toBe('已调用');
  });
});

describe('rowsOf', () => {
  it('expands one edit into one row per file, with the file status as the verb', () => {
    const rows = rowsOf(
      entry({
        id: 'edit',
        kind: 'file-edit',
        tool: 'workspace.edit',
        durationMs: 2500,
        files: [
          { path: 'demo.txt', status: 'modified', added: 3, removed: 0, lines: 'exact' },
          { path: 'new.txt', status: 'added', added: 5, removed: 0, lines: 'exact' },
        ],
      }),
    );
    expect(rows.map((row) => [row.verb, row.text, row.added, row.removed])).toEqual([
      ['已编辑', 'demo.txt', 3, 0],
      ['已创建', 'new.txt', 5, 0],
    ]);
  });

  it('does not repeat the call duration on every file row', () => {
    const rows = rowsOf(
      entry({
        id: 'edit',
        kind: 'file-edit',
        durationMs: 2500,
        files: [
          { path: 'a.txt', status: 'modified', added: 1, removed: 1, lines: 'exact' },
          { path: 'b.txt', status: 'modified', added: 1, removed: 1, lines: 'exact' },
        ],
      }),
    );
    expect(rows.map((row) => row.durationMs)).toEqual([null, null]);
  });

  it('leaves the line counts empty when the diff exceeded the budget', () => {
    const rows = rowsOf(
      entry({
        id: 'edit',
        kind: 'file-edit',
        files: [{ path: 'huge.txt', status: 'modified', added: 900, removed: 900, lines: 'limit' }],
      }),
    );
    expect(rows[0]?.added).toBeNull();
    expect(rows[0]?.removed).toBeNull();
  });

  it('keeps a command as one row carrying its own duration and target', () => {
    const rows = rowsOf(
      entry({
        id: 'run',
        kind: 'command',
        tool: 'workspace.run',
        target: 'node verify.mjs --tag=v1',
        durationMs: 7000,
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.verb).toBe('已运行');
    expect(rows[0]?.text).toBe('node verify.mjs --tag=v1');
    expect(rows[0]?.durationMs).toBe(7000);
  });

  it('names the tool instead of showing a dangling verb when the call has no argument', () => {
    const rows = rowsOf(entry({ id: 'list', kind: 'tool', tool: 'workspace.list', target: null }));
    expect(rows[0]?.verb).toBe('');
    expect(rows[0]?.text).toBe('列出工作副本');
    expect(rows[0]?.isPath).toBe(false);
  });

  it('keeps the verb when a nameless call was refused, because the refusal is the news', () => {
    const rows = rowsOf(
      entry({ id: 'denied', kind: 'tool', tool: 'workspace.list', status: 'DENIED', target: null }),
    );
    expect(rows[0]?.verb).toBe('调用被拒绝');
  });

  it('marks a denied call as a decision rather than a failure', () => {
    const rows = rowsOf(
      entry({ id: 'denied', kind: 'command', status: 'DENIED', reason: 'TOOL_DENIED_BY_POLICY' }),
    );
    expect(rows[0]?.verb).toBe('命令被拒绝');
    expect(rows[0]?.reason).toBe('TOOL_DENIED_BY_POLICY');
  });
});

describe('formatDuration', () => {
  it('shows nothing when nothing was measured', () => {
    expect(formatDuration(null)).toBe('');
  });

  it('formats the measured values it does have', () => {
    expect(formatDuration(0)).toBe('0ms');
    expect(formatDuration(850)).toBe('850ms');
    expect(formatDuration(4200)).toBe('4.2s');
    expect(formatDuration(45_000)).toBe('45s');
    expect(formatDuration(70_000)).toBe('1m 10s');
  });
});
