import { beforeEach, expect, it, vi } from 'vitest';
import { browser, hooks, render, unmount } from './fixtures/renderer-hooks.js';
import { Children, isValidElement } from 'react';
import type { AssistantPreviewPage } from '../packages/contracts/src/assistant-preview.js';
import {
  readStoredText,
  StoredMessageContent,
  type StoredText,
} from '../apps/desktop/src/renderer/features/chat/stored-message-content.js';
import {
  copyWorkspaceMessage,
  speakWorkspaceMessage,
} from '../apps/desktop/src/renderer/workspace-message-actions.js';
import { dismissToast, getToasts } from '../apps/desktop/src/renderer/ui/toast.js';
import type { UserRunRecord, UserTaskView } from '../packages/contracts/src/user-task.js';
import { useAssistantAnswerPreview } from '../apps/desktop/src/renderer/features/chat/assistant-preview.js';

const excerpt = 'a'.repeat(8192);
const preview = {
  operationId: 'one',
  text: excerpt + ' All tests passed.',
  reset: true,
  nextSequence: 1,
  truncated: false,
};
const a = {
  id: 'row-one',
  operationId: 'one',
  artifactHash: 'a'.repeat(64),
  excerpt,
  truncated: true,
};
const b = { ...a, id: 'row-two', operationId: 'two', artifactHash: 'b'.repeat(64) };
const accepted = (message = a) => ({
  hash: message.artifactHash,
  content: message.excerpt + ' Exit status 0. No test results recorded.',
});

beforeEach(() => {
  vi.useFakeTimers();
});

function reader() {
  const pending: Array<ReturnType<typeof Promise.withResolvers<ReturnType<typeof accepted>>>> = [];
  const getArtifact = vi.fn((_hash: string) => {
    const request = Promise.withResolvers<ReturnType<typeof accepted>>();
    pending.push(request);
    return request.promise;
  });
  browser({ getArtifact });
  return { pending, getArtifact };
}

function row(message: StoredText | AssistantPreviewPage) {
  const view = render(() => StoredMessageContent({ message }));
  const parts = Children.toArray(view.props.children).filter(
    isValidElement<Record<string, unknown>>,
  );
  const reply = parts.find((node) => typeof node.props.streaming === 'boolean')!.props;
  const button = parts.find((node) => node.type === 'button')?.props;
  return {
    text: reply.text,
    streaming: reply.streaming,
    id: reply.id,
    loading: button?.disabled,
    expanded: button?.['aria-expanded'],
    failed: parts.some((node) => node.props.role === 'alert'),
    click: () => (button!.onClick as () => void)(),
  };
}

it('drops an unverified live suffix on the very first settled frame, including a failed lookup and retry', async () => {
  const { pending, getArtifact } = reader();
  const live = row(preview);
  expect(live).toMatchObject({ text: preview.text, streaming: true });
  const first = row(a);
  expect(first.text === excerpt).toBe(true);
  expect(first).toMatchObject({ streaming: false, id: live.id });
  row({ ...a });
  expect(row(a)).toMatchObject({ loading: true, expanded: false });
  expect(getArtifact.mock.calls).toEqual([[a.artifactHash]]);
  pending[0]!.reject(new Error('temporarily unavailable'));
  await vi.runAllTimersAsync();
  expect(row(a)).toMatchObject({ text: excerpt, loading: false, failed: true });
  row(a).click();
  row(a);
  expect(row(a)).toMatchObject({ failed: false, loading: true });
  expect(getArtifact).toHaveBeenCalledTimes(2);
  pending[1]!.resolve(accepted());
  await vi.runAllTimersAsync();
  expect(row(a)).toMatchObject({ expanded: true, text: accepted().content, failed: false });
  row(a).click();
  expect(row(a)).toMatchObject({ expanded: false, text: excerpt });
  row(a).click();
  expect(row(a)).toMatchObject({ expanded: true, text: accepted().content });
  expect(getArtifact).toHaveBeenCalledTimes(2);
});

it('only follows a longer stream into the matching settled operation', () => {
  const { getArtifact } = reader();
  row(preview);
  expect(row(b).text === excerpt).toBe(true);
  row(b);
  row({ ...preview, text: 'unrelated '.repeat(1024) });
  row(a);
  row(a);
  row({ ...preview, text: 'short' });
  row(a);
  row(a);
  expect(getArtifact).not.toHaveBeenCalled();
});

it.each(['automatic', 'manual'] as const)(
  'ignores a late %s result after switching rows',
  async (mode) => {
    const { pending, getArtifact } = reader();
    if (mode === 'automatic') row(preview);
    else row(a).click();
    row(a);
    row(a);
    expect(getArtifact).toHaveBeenCalledTimes(1);
    const other = row(b);
    expect(other).toMatchObject({ loading: false, expanded: false, failed: false });
    other.click();
    row(b);
    expect(getArtifact.mock.calls).toEqual([[a.artifactHash], [b.artifactHash]]);
    pending[1]!.resolve(accepted(b));
    await vi.runAllTimersAsync();
    const before = hooks.writes.length;
    pending[0]!.resolve({ hash: a.artifactHash, content: excerpt + ' stale' });
    await vi.runAllTimersAsync();
    expect(hooks.writes).toHaveLength(before);
    expect(row(b)).toMatchObject({ text: accepted(b).content, expanded: true });
  },
);

it.each(['late failure', 'late success'])(
  'ignores a %s after unmount even on manual expansion',
  async (mode) => {
    const { pending } = reader();
    row(a).click();
    row(a);
    unmount();
    const before = hooks.writes.length;
    if (mode === 'late failure') pending[0]!.reject(new Error('stale'));
    else pending[0]!.resolve(accepted());
    await vi.runAllTimersAsync();
    expect(hooks.writes).toHaveLength(before);
  },
);

it('does not carry a known expansion into another hash, row, operation, or a non-truncated update', async () => {
  const { pending, getArtifact } = reader();
  row(a).click();
  row(a);
  pending[0]!.resolve(accepted());
  await vi.runAllTimersAsync();
  expect(row({ ...a }).expanded).toBe(true);
  for (const next of [
    { ...a, id: 'next' },
    { ...a, operationId: 'other' },
    { ...a, artifactHash: b.artifactHash },
    { ...a, truncated: false, excerpt: 'final without expansion' },
  ]) {
    const frame = row(next);
    expect(frame.text === next.excerpt).toBe(true);
    expect(frame.expanded).not.toBe(true);
  }
  expect(getArtifact).toHaveBeenCalledTimes(1);
});

it('reads the artifact only once across repeated clicks in one render', async () => {
  const { getArtifact, pending } = reader();
  const initial = row(a);
  initial.click();
  initial.click();
  row(a);
  expect(getArtifact).toHaveBeenCalledTimes(1);
  pending[0]!.resolve(accepted());
  await vi.runAllTimersAsync();
  expect(row(a).text).toBe(accepted().content);
});

it.each([
  { ...accepted(a), hash: b.artifactHash },
  { ...accepted(a), content: 'alternative raw envelope' },
])('rejects a mismatched artifact before showing, copying or speaking the body', async (result) => {
  const getArtifact = vi.fn().mockResolvedValue(result);
  browser({ getArtifact });
  await expect(readStoredText(a)).rejects.toThrow();
  row(preview);
  row(a);
  row(a);
  await vi.runAllTimersAsync();
  expect(row(a)).toMatchObject({ text: excerpt, expanded: false, failed: true, loading: false });
});

it('never fetches or exposes raw content for a short settled replacement', async () => {
  const { getArtifact } = reader();
  const short = { ...a, excerpt: 'Test outcome unavailable.', truncated: false };
  row(preview);
  expect(row(short).text).toBe(short.excerpt);
  expect(await readStoredText(short)).toBe(short.excerpt);
  expect(getArtifact).not.toHaveBeenCalled();
});

function subscription() {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const late = Promise.withResolvers<AssistantPreviewPage>();
  const readAssistantPreview = vi
    .fn()
    .mockResolvedValueOnce(preview)
    .mockReturnValueOnce(late.promise)
    .mockImplementation(() => new Promise(() => {}));
  browser({ readAssistantPreview });
  const scope = { taskId: 'task', inputVersion: 1, contractVersion: 2 };
  const run = { ...scope, state: 'ACTIVE', id: 'run', runtimeOwnerEpoch: 3 } as UserRunRecord;
  const task = {
    view: {
      task: {
        ...scope,
        id: 'task',
        revision: 1,
        authorizationVersion: 1,
        ownerEpoch: 3,
        status: 'READY',
      },
      operations: [],
    },
    run,
    turns: [
      {
        ...scope,
        runId: run.id,
        ordinal: 1,
        operationId: preview.operationId,
        status: 'DISPATCHED',
      },
    ],
    messages: [],
  } as unknown as UserTaskView;
  const page: Array<{ operationId: string | null }> = [];
  const show = () => render(() => useAssistantAnswerPreview(task, run, page));
  expect(show()).toBeNull();
  return { task, page, run, show, late, readAssistantPreview };
}

it.each([
  'delivered',
  'page lag',
  'turn settled',
  'turn superseded',
  'another run',
  'different task',
  'written page',
  'contract change',
  'authorization change',
  'new owner',
  'next turn',
] as const)(
  'discards stale preview on %s, even if the last visible page has not refreshed',
  async (change) => {
    const { task, page, run, show } = subscription();
    await vi.advanceTimersByTimeAsync(60);
    expect(show()?.text === preview.text).toBe(true);
    const turn = task.turns[0]!;
    switch (change) {
      case 'delivered':
        run.state = 'STOPPED';
        run.reason = 'DELIVERED';
        break;
      case 'page lag':
        task.messages.push({ ...a, role: 'assistant' } as UserTaskView['messages'][number]);
        break;
      case 'turn settled':
        turn.status = 'SETTLED';
        break;
      case 'turn superseded':
        turn.status = 'SUPERSEDED';
        break;
      case 'another run':
        turn.runId = 'old';
        break;
      case 'different task':
        run.taskId = 'other';
        break;
      case 'written page':
        page.push(a);
        break;
      case 'contract change':
        task.view.task.contractVersion++;
        break;
      case 'authorization change':
        task.view.task.authorizationVersion++;
        break;
      case 'new owner':
        task.view.task.ownerEpoch++;
        break;
      case 'next turn':
        task.turns.push({ ...turn, ordinal: 2, operationId: 'next' });
        break;
    }
    expect(show() === null).toBe(true);
  },
);

it('keeps a live subscription across ordinary task refreshes and rejects an old response on reactivation', async () => {
  const { task, run, show, readAssistantPreview, late } = subscription();
  await vi.advanceTimersByTimeAsync(60);
  task.view.task.revision++;
  expect(show()?.text === preview.text).toBe(true);
  expect(readAssistantPreview).toHaveBeenCalledTimes(2);
  run.state = 'PAUSED';
  expect(show()).toBeNull();
  run.state = 'ACTIVE';
  expect(show() === null).toBe(true);
  late.resolve({ ...preview, text: 'old response', nextSequence: 2 });
  await vi.advanceTimersByTimeAsync(60);
  expect(show() === null).toBe(true);
  expect(readAssistantPreview.mock.calls.filter(([input]) => input.release)).toHaveLength(1);
});

it.each(['reply', 'tool-commentary'] as const)(
  'uses only the recorded public %s when expanding a long legacy message',
  async (bodyProjection) => {
    const visible = accepted().content;
    const content =
      bodyProjection === 'reply'
        ? JSON.stringify({
            version: 1,
            kind: 'answer',
            message: visible,
            frontier: {},
            private: 'raw',
          })
        : visible +
          '\n' +
          JSON.stringify({
            version: 1,
            kind: 'tool',
            message: visible,
            toolCall: { arguments: { hidden: 'raw' } },
          });
    const getArtifact = vi.fn().mockResolvedValue({ hash: a.artifactHash, content });
    browser({ getArtifact });
    const saved = { ...a, bodyProjection };
    expect((await readStoredText(saved)) === visible).toBe(true);
    row(saved).click();
    row(saved);
    await vi.runAllTimersAsync();
    expect(row(saved).text === visible).toBe(true);
    // Literal examples retain their exact text when the kernel has not requested a projection.
    const literal = { ...a, excerpt: content.slice(0, excerpt.length) };
    expect(row(literal).text === literal.excerpt).toBe(true);
    expect((await readStoredText(literal)) === content).toBe(true);
  },
);

it.each(['future-envelope', '', null])(
  'retains the excerpt for an unsupported stored projection %j across display and actions',
  async (bodyProjection) => {
    // Simulate a message from an incompatible producer crossing IPC.
    const message = { ...a, bodyProjection } as unknown as StoredText;
    const copyText = vi.fn(),
      speak = vi.fn();
    const getArtifact = vi.fn().mockResolvedValue(accepted());
    browser({ getArtifact, copyText });
    try {
      row(message).click();
      row(message);
      await vi.advanceTimersByTimeAsync(0);
      const result = row(message);
      expect(result.text === message.excerpt).toBe(true);
      expect(result).toMatchObject({ expanded: false, loading: false, failed: true });
      expect(await copyWorkspaceMessage(message)).toBe(false);
      speakWorkspaceMessage(message, speak);
      await vi.advanceTimersByTimeAsync(0);
      expect(copyText).not.toHaveBeenCalled();
      expect(speak).not.toHaveBeenCalled();
      expect(getArtifact).not.toHaveBeenCalled();
    } finally {
      for (const item of getToasts()) dismissToast(item.id);
    }
  },
);

it('keeps the selected projection and artifact stable during an in-flight action', async () => {
  const { pending } = reader();
  const selected: StoredText = { ...a, bodyProjection: 'tool-commentary' };
  const value = readStoredText(selected);
  delete selected.bodyProjection;
  const visible = accepted().content;
  const envelope = JSON.stringify({
    version: 1,
    kind: 'tool',
    message: visible,
    toolCall: { arguments: { extra: 'private' } },
  });
  pending[0]!.resolve({ hash: a.artifactHash, content: visible + '\n' + envelope });
  expect((await value) === visible).toBe(true);
  const second = readStoredText(selected);
  selected.artifactHash = b.artifactHash;
  pending[1]!.resolve(accepted(b));
  await expect(second).rejects.toThrow();
});

it('does not fall back to a common prefix when a projected envelope cannot be recovered', async () => {
  browser({ getArtifact: vi.fn().mockResolvedValue(accepted()) });
  await expect(readStoredText({ ...a, bodyProjection: 'tool-commentary' })).rejects.toThrow();
});

it.each([true, false])(
  'copies and speaks only the projected public commentary with a matching source, valid=%s',
  async (valid) => {
    const visible = accepted().content;
    const content =
      visible +
      '\n' +
      JSON.stringify({
        version: 1,
        kind: 'tool',
        message: visible,
        toolCall: { arguments: { extra: 'private' } },
      });
    const copyText = vi.fn(),
      speak = vi.fn();
    browser({
      copyText,
      getArtifact: vi
        .fn()
        .mockResolvedValue({ hash: valid ? a.artifactHash : b.artifactHash, content }),
    });
    const message = { ...a, bodyProjection: 'tool-commentary' as const };
    try {
      expect(await copyWorkspaceMessage(message)).toBe(valid);
      speakWorkspaceMessage(message, speak);
      await vi.advanceTimersByTimeAsync(0);
      if (valid) {
        expect(copyText).toHaveBeenCalledExactlyOnceWith({ text: visible });
        expect(speak).toHaveBeenCalledExactlyOnceWith(visible);
      } else {
        expect(copyText).not.toHaveBeenCalled();
        expect(speak).not.toHaveBeenCalled();
      }
    } finally {
      for (const item of getToasts()) dismissToast(item.id);
    }
  },
);

it('follows the current dispatched operation and declines its stale or non-public variants', async () => {
  const { task, show } = subscription();
  const operation = {
    ...task.view.task,
    id: preview.operationId,
    taskId: task.view.task.id,
    status: 'DISPATCHED',
  } as UserTaskView['view']['operations'][number];
  task.view.operations = [operation];
  await vi.advanceTimersByTimeAsync(60);
  expect(show()?.text === preview.text).toBe(true);
  for (const variant of [
    { taskId: 'other' },
    { inputVersion: 9 },
    { contractVersion: 9 },
    { ownerEpoch: 9 },
    { authorizationVersion: 9 },
    { status: 'SUCCEEDED' as const },
    { status: 'FAILED' as const },
  ]) {
    task.view.operations = [{ ...operation, ...variant }];
    expect(show() === null).toBe(true);
  }
  task.view.operations = [operation];
  task.turns[0]!.dialogueReportWorkUnitId = 'report';
  expect(show() === null).toBe(true);
});

it('accepts a live stream that precedes its actor snapshot, and rejects it after cancellation', async () => {
  const { task, show } = subscription();
  task.turns = [];
  await vi.advanceTimersByTimeAsync(60);
  expect(show()?.text === preview.text).toBe(true);
  task.view.task.status = 'CANCELLED';
  expect(show() === null).toBe(true);
});
