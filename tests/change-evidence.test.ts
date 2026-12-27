import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActivityEntry } from '../packages/contracts/src/activity.js';
import type { ApprovalRequest } from '../packages/contracts/src/approval.js';
import {
  CHANGE_REVIEW_LIMITS,
  type ChangeSetView,
  type ListChangeSetsView,
} from '../packages/contracts/src/review.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import {
  rowsOf,
  withApprovalStatus,
} from '../apps/desktop/src/renderer/features/chat/activity-format.js';
import { CommandOutput } from '../apps/desktop/src/renderer/features/chat/command-output.js';
import { TranscriptChanges } from '../apps/desktop/src/renderer/features/chat/change-inline.js';
import {
  readReplyChanges,
  refreshingReplyChanges,
  replyWriteEvidence,
  sameSingleEdit,
  replyEditAnchor,
  transcriptChanges,
  type TranscriptChange,
} from '../apps/desktop/src/renderer/features/chat/change-evidence.js';

const edit: ActivityEntry = {
  id: 'edit',
  taskId: 'task',
  turnId: 'first',
  kind: 'file-edit',
  tool: 'workspace.edit',
  status: 'OK',
  target: 'target-only.md',
  reason: null,
  startedAt: null,
  endedAt: null,
  durationMs: null,
  files: [{ path: 'report.tex', status: 'modified', added: 2, removed: 1, lines: 'exact' }],
  writeScope: 'WORKING_COPY',
};
const tool = { role: 'assistant', kind: 'tool', id: 't1', turnId: 'first' } as const;
const answer = { ...tool, kind: 'answer', id: 'reply', turnId: 'final' } as const;
const change: ChangeSetView = {
  taskId: 'task',
  messageId: 'reply',
  revisionHash: 'new',
  parentRevisionHash: 'old',
  sequence: 1,
  files: [{ ...edit.files[0]!, beforeHash: 'a', afterHash: 'b' }],
  hiddenFiles: 0,
  totalAdded: 2,
  totalRemoved: 1,
  partial: false,
};
const page: ListChangeSetsView = {
  taskId: 'task',
  head: 'new',
  changeSets: [change],
  total: 1,
  nextBeforeSequence: null,
  hasMore: false,
};
const receipts = (entries: ActivityEntry[]) =>
  replyWriteEvidence('task', [tool, answer], new Map([['t1', { turnId: 'first', entries }]]));
it('combines only an exact single-file edit and its own settled receipt', () => {
  const msg = { ...tool, taskId: edit.taskId };
  const group = { turnId: 'first', entries: [edit] };
  const set = { ...change, messageId: msg.id };
  const row = { rowId: 'new', scope: edit.writeScope, set };
  expect(sameSingleEdit(msg, group, [row])).toBe(true);
  expect(sameSingleEdit(msg, group, [row, row])).toBe(false);
  expect(
    sameSingleEdit(msg, group, [{ rowId: 'new', paths: ['report.tex'], scope: row.scope }]),
  ).toBe(false);
  expect(sameSingleEdit(msg, group, [{ ...row, scope: 'PROJECT_DIRECTORY' }])).toBe(false);
  for (const patch of [
    { turnId: 'prior' },
    { taskId: 'unrelated' },
    { reasoningWorkUnitId: 'inner' },
    { internal: true },
  ])
    expect(sameSingleEdit({ ...msg, ...patch }, group, [row])).toBe(false);
  for (const patch of [
    { messageId: 'reply' },
    { taskId: 'other' },
    { hiddenFiles: 1 },
    { files: [{ ...set.files[0]!, path: 'other.tex' }] },
    { files: [{ ...set.files[0]!, status: 'deleted' as const }] },
  ])
    expect(sameSingleEdit(msg, group, [{ ...row, set: { ...set, ...patch } }])).toBe(false);
  for (const entries of [
    [edit, edit],
    [{ ...edit, waitingForApproval: true }],
    [{ ...edit, status: 'FAILED' as const }],
    [{ ...edit, files: [] }],
    [{ ...edit, turnId: 'other' }],
  ])
    expect(sameSingleEdit(msg, { ...group, entries }, [row])).toBe(false);
});
const render = (set: TranscriptChange) =>
  renderToStaticMarkup(
    createElement(TranscriptChanges, {
      task: {
        view: { task: { id: 'task', revision: 1 } },
        workspace: { state: 'ACTIVE', revisionHash: 'new' },
      },
      set,
    } as ComponentProps<typeof TranscriptChanges>),
  );
const read = (load: () => Promise<ListChangeSetsView>) =>
  readReplyChanges('task', ['reply'], load, new AbortController().signal);

afterEach(() => setInterfaceLanguage('zh-CN'));

describe('reply change evidence', () => {
  it('keeps the files from multiple tool turns on their reply and separates unfinished replies', () => {
    const next = { ...tool, id: 't2', turnId: 'second' };
    const third = { ...tool, id: 't3', turnId: 'third' };
    const other = { ...edit, turnId: 'second', files: [{ ...edit.files[0]!, path: 'refs.bib' }] };
    const groups = new Map([
      ['t1', { turnId: 'first', entries: [edit] }],
      ['t2', { turnId: 'second', entries: [other] }],
      [
        't3',
        {
          turnId: 'third',
          entries: [{ ...edit, turnId: 'third', writeScope: 'PROJECT_DIRECTORY' as const }],
        },
      ],
    ]);
    const evidence = replyWriteEvidence(
      'task',
      [
        tool,
        { ...tool, role: 'user', internal: true },
        next,
        answer,
        { ...tool, role: 'user', id: 'user' },
        third,
      ],
      groups,
    );
    expect([...evidence.keys()]).toEqual(['reply', 't3']);
    expect([...evidence.get('reply')!.keys()]).toEqual(['report.tex', 'refs.bib']);
    expect(evidence.get('t3')!.get('report.tex')).toBe('PROJECT_DIRECTORY');
    expect(
      replyWriteEvidence('task', [{ ...tool, reasoningWorkUnitId: 'work' }, answer], groups).size,
    ).toBe(0);
  });
  it('never promotes an intended path or unsuccessful, unrelated or unconfirmed request to evidence', () => {
    const entries: ActivityEntry[] = [
      { ...edit, status: 'UNCONFIRMED' },
      { ...edit, status: 'DENIED' },
      { ...edit, status: 'FAILED' },
      { ...edit, status: 'RUNNING' },
      { ...edit, turnId: 'other' },
      { ...edit, taskId: 'other' },
      { ...edit, tool: 'workspace.read' },
      { ...edit, files: [] },
    ];
    expect(receipts(entries).size).toBe(0);
  });
  it('keeps verified paths through loading and failure and enables file actions only with a diff', async () => {
    const evidence = receipts([edit]);
    const retry = vi.fn();
    const loading = render(transcriptChanges(evidence, undefined).get('reply')![0]!);
    expect(loading).toContain('正在读取变更');
    expect(loading).toContain('report.tex');
    expect(loading).not.toContain('重新读取');
    const failure = await read(async () => {
      throw Error('private debug data');
    });
    const row = transcriptChanges(evidence, failure, retry).get('reply')![0]!;
    const html = render(row);
    expect(html).toContain('仅更新工作副本');
    expect(html).toContain('report.tex');
    expect(html).toContain('无法读取变更');
    expect(html).toContain('重新读取');
    expect(html).not.toMatch(
      /已写入项目目录|撤销|查看变更|打开文件|private debug data|target-only/,
    );
    if ('paths' in row) row.retry?.();
    expect(retry).toHaveBeenCalledTimes(1);
    const complete = await read(async () => page);
    const done = render(transcriptChanges(evidence, complete).get('reply')![0]!);
    expect(done).toContain('仅更新工作副本');
    expect(done).toContain('在右侧打开文件 report.tex');
    expect(done).toContain('撤销这次修改');
    expect(done).toContain('查看变更');
    expect(done).not.toContain('重新读取');
    setInterfaceLanguage('en-US');
    expect(render(row)).toContain('Working copy only');
    expect(render(row)).toContain('Retry');
    expect(
      render(
        transcriptChanges(receipts([{ ...edit, writeScope: 'PROJECT_DIRECTORY' }]), complete).get(
          'reply',
        )![0]!,
      ),
    ).toContain('Written to the project folder');
  });
  it('never assumes a destination when evidence is mixed, incomplete or finer than the net diff', async () => {
    const project: ActivityEntry = { ...edit, writeScope: 'PROJECT_DIRECTORY' };
    const complete = await read(async () => page);
    for (const evidence of [
      receipts([edit, project]),
      receipts([]),
      receipts([{ ...project, files: [{ ...edit.files[0]!, path: 'other.md' }] }]),
    ]) {
      expect(transcriptChanges(evidence, complete).get('reply')![0]!.scope).toBeUndefined();
    }
    const hidden = await read(async () => ({
      ...page,
      changeSets: [{ ...change, hiddenFiles: 1 }],
    }));
    expect(transcriptChanges(receipts([project]), hidden).get('reply')![0]!.scope).toBeUndefined();
    const empty = await read(async () => ({ ...page, changeSets: [], total: 0 }));
    expect(transcriptChanges(receipts([project]), empty).size).toBe(0);
  });
  it('retains stable replies while an unfinished tool moves to a different answer', async () => {
    const complete = await read(async () => page);
    complete.byMessage.set('t1', [{ ...change, messageId: 't1' }]);
    const next = { ...answer, id: 'latest' };
    const evidence = new Map([
      ...receipts([edit]),
      ['latest', new Map([['next.md', edit.writeScope]])] as const,
    ]);
    const refreshing = refreshingReplyChanges([answer, tool, next], complete, evidence);
    const rows = transcriptChanges(evidence, refreshing);
    expect(rows.has('t1')).toBe(false);
    expect(rows.get('reply')?.[0]).toMatchObject({ set: change });
    expect(rows.get('latest')?.[0]).toMatchObject({ paths: ['next.md'] });
    expect(rows.get('latest')?.[0]).not.toHaveProperty('retry');
  });
  it('stops a repeated cursor without presenting incomplete change data', async () => {
    const get = vi.fn(async () => ({ ...page, nextBeforeSequence: 7, hasMore: true }));
    const state = await read(get);
    expect(get).toHaveBeenCalledTimes(2);
    expect(state.byMessage.size).toBe(0);
    expect(state.failed.has('reply')).toBe(true);
  });
  it('isolates failed pages from other batches and ignores late reads after switching tasks', async () => {
    const ids = Array.from({ length: CHANGE_REVIEW_LIMITS.sets }, (_, i) => 'old-' + i);
    const previous = { ...change, messageId: 'old-0' };
    const state = await readReplyChanges(
      'task',
      [...ids, 'reply'],
      async (input) => {
        if (input.beforeSequence) throw Error('page failed');
        if (input.messageIds?.[0] === 'old-0')
          return { ...page, changeSets: [previous], nextBeforeSequence: 1, hasMore: true };
        return { ...page, changeSets: [change, previous, { ...change, taskId: 'other' }] };
      },
      new AbortController().signal,
    );
    expect([...state.byMessage.keys()]).toEqual(['reply']);
    expect(state.byMessage.get('reply')).toEqual([change]);
    expect(state.failed).toEqual(new Set(ids));
    const abort = new AbortController();
    const stopped = await readReplyChanges(
      'task',
      ['reply'],
      async () => {
        abort.abort();
        return page;
      },
      abort.signal,
    );
    expect(stopped.byMessage.size).toBe(0);
  });
});

describe('expanded command approval', () => {
  it('agrees with the command row before and after the exact approval', () => {
    const command: ActivityEntry = {
      ...edit,
      kind: 'command',
      tool: 'workspace.run',
      target: 'pwd',
      status: 'RUNNING',
      pendingState: 'QUEUED',
      files: [],
    };
    const approval = {
      taskId: 'task',
      status: 'PENDING',
      descriptor: {
        actionId: command.id,
        sourceTurnId: command.turnId,
        call: { name: 'workspace.run' },
      },
    } as ApprovalRequest;
    const [pending] = withApprovalStatus([command], [approval]);
    const output = (entry: ActivityEntry) =>
      renderToStaticMarkup(
        createElement(CommandOutput, { entry: rowsOf(entry)[0]!.commandEntry! }),
      );
    expect(rowsOf(pending!)[0]?.verb).toBe('等待确认');
    expect(output(pending!)).toContain('等待确认');
    expect(output(pending!)).toContain('data-status="WAITING_APPROVAL"');
    expect(output(pending!)).toContain('pwd');
    expect(output(pending!)).not.toMatch(/已排队|正在读取|正在运行/);
    expect(output(command)).toContain('已排队');
    expect(output({ ...command, pendingState: 'DISPATCHED' })).toContain('正在运行');
    expect(output({ ...command, status: 'DENIED' })).toContain('被拒绝');
    setInterfaceLanguage('en-US');
    expect(output(pending!)).toContain('Awaiting confirmation');
  });
});

it('moves an adjacent edit under its answer only for a matching verified request and one revision', () => {
  const m = {
    ...tool,
    taskId: edit.taskId,
    operationId: 'model-edit',
    sequence: 1,
    contractVersion: 1,
    inputVersion: 2,
  };
  const a = { ...m, ...answer, operationId: 'reply-op', sequence: 2 };
  const group = { turnId: 'first', entries: [edit] };
  const set = { ...change, revisionCount: 1 };
  const row = { rowId: 'new', scope: edit.writeScope, set };
  const map = new Map([[a.id, [row]]]);
  const r = {
    id: edit.id,
    taskId: edit.taskId,
    sourceTurnId: 'first',
    sourceOperationId: 'model-edit',
    state: 'SUCCEEDED',
    resultStatus: 'OK',
    inputVersion: 2,
    contractVersion: 1,
    receiptArtifactHash: 'proof',
    revisionHash: 'old',
  } as const;
  expect(replyEditAnchor(m, a, group, map, [r])).toBe(a.id);
  for (const patch of [
    { id: 'another' },
    { receiptArtifactHash: null },
    { historical: true },
    { state: 'FAILED' as const },
    { resultStatus: null },
    { revisionHash: 'different' },
    { inputVersion: 1 },
    { sourceOperationId: 'wrong' },
    { sourceTurnId: 'wrong' },
  ]) {
    expect(replyEditAnchor(m, a, group, map, [{ ...r, ...patch }])).toBeUndefined();
  }
  for (const patch of [
    { sequence: 3 },
    { inputVersion: 4 },
    { contractVersion: 2 },
    { turnId: null },
    { kind: 'needs_input' as const },
    { internal: true },
    { taskId: 'other' },
  ])
    expect(replyEditAnchor(m, { ...a, ...patch }, group, map, [r])).toBeUndefined();
  for (const patch of [
    { revisionCount: 2 },
    { parentRevisionHash: null },
    { messageId: 'other' },
    { hiddenFiles: 1 },
  ]) {
    expect(
      replyEditAnchor(m, a, group, new Map([[a.id, [{ ...row, set: { ...set, ...patch } }]]]), [r]),
    ).toBeUndefined();
  }
});
it.each(['zh-CN', 'en-US'] as const)(
  'distinguishes a prevented write from a worker failure (%s)',
  (language) => {
    setInterfaceLanguage(language);
    const declined = { ...edit, status: 'FAILED' as const, files: [] };
    for (const reason of [
      'FILE_OUTSIDE_REQUESTED_TARGETS',
      'FILE_EXACT_CONTENT_MISMATCH',
      'FILE_CREATE_CONFLICT',
    ]) {
      const row = rowsOf({ ...declined, reason })[0]!;
      expect(row.prevented).toBe(true);
      expect(row.verb).toBe(language === 'zh-CN' ? '未写入' : 'Not written');
      expect(row.reason).not.toContain('FILE_');
    }
    expect(
      rowsOf({ ...declined, reason: 'WORKSPACE_DISK_CONFLICT' })[0]?.prevented,
    ).toBeUndefined();
  },
);
