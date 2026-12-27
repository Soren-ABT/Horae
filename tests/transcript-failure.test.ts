import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  modelFailureMessage,
  type ModelFailure,
} from '../packages/contracts/src/model-execution.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import {
  TranscriptMessages,
  TranscriptReply,
} from '../apps/desktop/src/renderer/workspace-messages-view.js';
import { SideChatTranscript } from '../apps/desktop/src/renderer/features/chat/side-chat-transcript.js';
import { repeatedFailures } from '../apps/desktop/src/renderer/features/chat/transcript-failure.js';

type Message = UserTaskView['messages'][number];
const limit = '回复达到模型输出上限。';
function failure(sequence: number, fields: Partial<Message> = {}): Message {
  return {
    id: 'id' + sequence,
    taskId: 'task',
    sequence,
    role: 'assistant',
    kind: 'invalid',
    inputVersion: 3,
    contractVersion: 1,
    artifactHash: 'hash',
    operationId: 'op' + sequence,
    turnId: 'turn' + sequence,
    modelSource: { provider: 'anthropic', model: 'flash', revision: 1 },
    excerpt: limit,
    truncated: false,
    historical: false,
    ...fields,
  };
}
function render(messages: Message[], side = false, target?: Message) {
  const view = { task: { id: 'task' }, operations: [] };
  const task = { view, messages, turns: [], root: { goal: '写一篇综述' }, toolRequests: [] };
  if (side)
    return renderToStaticMarkup(
      createElement(SideChatTranscript, {
        task: task as unknown as UserTaskView,
        branchId: 'branch',
        loading: false,
      }),
    );
  return renderToStaticMarkup(
    createElement(TranscriptMessages, {
      task,
      view,
      page: { ...task, messagePage: { latest: true, atStart: true } },
      messageActivities: new Map(),
      helpful: {},
      turnTiming: new Map(),
      isPending: () => false,
      searchJump: target && {
        source: {
          kind: 'MESSAGE',
          taskId: target.taskId,
          sequence: target.sequence,
          messageId: target.id,
          artifactHash: target.artifactHash,
        },
      },
    } as unknown as ComponentProps<typeof TranscriptMessages>),
  );
}

describe('adjacent model failures', () => {
  afterEach(() => setInterfaceLanguage('zh-CN'));

  it.each([false, true])(
    'uses a single localized status with the actual number of attempts (side %s)',
    (side) => {
      const entries = [failure(4), failure(5), failure(6)];
      const zh = render(entries, side);
      expect(zh.match(/回复达到模型输出上限。/g)).toHaveLength(1);
      expect(zh).toContain('连续出现 3 次');
      setInterfaceLanguage('en-US');
      const en = render(entries, side);
      expect(en.match(/role="status"/g)).toHaveLength(1);
      expect(en).toContain('This reply reached the model’s output limit.');
      expect(en).toContain('3 consecutive attempts');
      expect(en).toContain('Model parameters');
      expect(en).not.toContain(limit);
      expect(entries.map((e) => e.excerpt)).toEqual([limit, limit, limit]);
    },
  );

  it('retains the exact selected message identity in a collapsed run', () => {
    const entries = [failure(1), failure(2), failure(3)];
    const html = render(entries, false, entries[1]);
    expect(html).toContain('search-message-target');
    expect(html).toContain('data-message-id="id2"');
    expect(html).toContain('data-message-sequence="2"');
    expect(html).toContain('data-message-hash="hash"');
    expect(html.match(/回复达到模型输出上限。/g)).toHaveLength(1);
  });

  it('keeps different requests, separate copies of partial text, and unrelated failures', () => {
    for (const extra of [
      { inputVersion: 4 },
      { contractVersion: 3 },
      { sequence: 4 },
      { taskId: 'different' },
      { artifactHash: 'different' },
      { historical: true },
      { internal: true },
      { truncated: true },
      { reasoningSummary: '进度' },
      { excerpt: '本次模型请求已中断。' },
      { modelSource: { provider: 'anthropic', model: 'flash', revision: 2 } },
    ] satisfies Partial<Message>[]) {
      expect(repeatedFailures([failure(1), failure(2, extra)]).size).toBe(0);
    }
    for (const intervening of [
      failure(2, { role: 'user', kind: 'supplement' }),
      failure(2, { kind: 'tool' }),
      failure(2, { kind: 'answer' }),
    ]) {
      expect(repeatedFailures([failure(1), intervening, failure(3)]).size).toBe(0);
    }
    setInterfaceLanguage('en-US');
    const suffix = '已收到的部分回复\n\n' + limit + '\n\n这是真实回复。';
    const excerpt = limit + '\n\n' + suffix;
    const html = render([failure(1, { excerpt }), failure(2, { excerpt })]);
    expect(html.match(/Partial reply/g)).toHaveLength(2);
    expect(html.match(/这是真实回复。/g)).toHaveLength(2);
    expect(html.match(/回复达到模型输出上限。/g)).toHaveLength(2);
    expect(html).not.toContain('已收到的部分回复');
    expect(render([failure(1, { excerpt: '新聊天' })])).toContain('新聊天');
  });

  it('translates a failed tool request and preserves HTTP codes in archived provider errors', () => {
    setInterfaceLanguage('en-US');
    const tool = render([failure(1, { excerpt: '这轮回复只给出了工具请求，工具没有执行。' })]);
    expect(tool).toContain('the tool did not run');
    const cases: ModelFailure[] = [
      { code: 'AUTHENTICATION', status: 401 },
      { code: 'RATE_LIMIT', status: 429 },
      { code: 'TIMEOUT', status: 408 },
      { code: 'NETWORK', status: null },
      { code: 'INVALID_REQUEST', status: 402 },
      { code: 'INVALID_REQUEST', status: 400 },
      { code: 'CONTEXT_WINDOW_EXCEEDED', status: 413 },
      { code: 'CONTEXT_WINDOW_EXCEEDED', status: null },
      { code: 'SERVER_ERROR', status: 503 },
      { code: 'CANCELLED', status: null },
      { code: 'PROTOCOL_ERROR', status: null },
    ];
    for (const issue of cases) {
      const excerpt = modelFailureMessage(issue);
      const html = render([failure(1, { excerpt, failure: issue })]);
      expect(html).not.toContain(excerpt);
      if (issue.status) expect(html).toContain('HTTP ' + issue.status);
    }
  });
});

describe('automatic recovery notices', () => {
  it.each([true, false])(
    'folds verified file checks without localizing the model or file names (side %s)',
    (side) => {
      const a = failure(1, {
        fileDelivery: { phase: 'RECHECK' },
        excerpt: 'Rechecking the request.',
      });
      const b = failure(2, {
        fileDelivery: {
          phase: 'UNVERIFIED',
          explanation: true,
          targets: [
            { path: 'docs/结果.md', state: 'confirmed' },
            { path: 'docs/new notes.md', state: 'present_without_receipt' },
          ],
        },
        excerpt: '未确认写入目标文件。\n\n文件被锁定，请核实。',
      });
      const zh = render([a, b], side);
      expect(zh).not.toMatch(/transcript-failure|Rechecking the request|未确认写入目标文件/);
      expect(zh).toContain('已核对保存 1 / 2 个文件');
      expect(zh).toContain('docs/结果.md');
      expect(zh).toContain('docs/new notes.md');
      expect(zh).toContain('文件被锁定，请核实。');
      setInterfaceLanguage('en-US');
      const en = render([a, b], side);
      expect(en).toContain('1 of 2 files verified');
      expect(en).toContain('Existing file');
      expect(en).toContain('文件被锁定，请核实。');
      expect(en).not.toContain('本轮未确认写入');
      if (!side) expect(render([a, b], false, b)).toMatch(/details open/);
    },
  );
  const writing = '写入请求过长，未执行。将改为分段生成。';
  const tool = '工具请求格式有误，未执行。将重新生成。';
  afterEach(() => setInterfaceLanguage('zh-CN'));

  it.each([false, true])(
    'keeps recovery attempts out of history while preserving public answer segments (side %s)',
    (side) => {
      const messages = [
        failure(1, { excerpt: writing }),
        failure(2, { excerpt: tool }),
        failure(3, { kind: 'answer', excerpt: 'First segment.' }),
        failure(4, { excerpt: writing }),
        failure(5, { kind: 'answer', excerpt: 'Second segment.' }),
      ];
      const html = render(messages, side);
      expect(html).not.toMatch(/transcript-recovery|transcript-failure|failure-hint/);
      expect(html).not.toContain(writing);
      expect(html).not.toContain(tool);
      expect(html).toContain('First segment.');
      expect(html).toContain('Second segment.');
      expect(html.indexOf('First segment.')).toBeLessThan(html.indexOf('Second segment.'));
      if (!side) {
        const selected = render(messages, false, messages[0]);
        expect(selected).toContain('search-message-target');
        expect(selected).toContain('data-message-id="id1"');
        expect(selected).toContain('这次操作未执行。');
        expect(selected).not.toContain(writing);
        expect(html.match(/aria-label="复制消息"/g)).toHaveLength(2);
      }
      setInterfaceLanguage('en-US');
      const english = render([...messages, failure(6), failure(7)], side);
      expect(english).not.toMatch(/transcript-recovery|will retry|will generate a new request/);
      expect(english).not.toMatch(/\p{Script=Han}/u);
      expect(english.match(/transcript-failure/g)).toHaveLength(1);
      expect(english).toContain('This reply reached the model’s output limit.');
      expect(english).toContain('Model parameters');
    },
  );

  it('shows a single actionable protocol failure after multiple automatic corrections', () => {
    const notices = [failure(1, { excerpt: tool }), failure(2, { excerpt: tool })];
    const final = failure(3, { excerpt: '这轮回复只给出了工具请求，工具没有执行。' });
    for (const side of [false, true]) {
      setInterfaceLanguage('zh-CN');
      const html = render([...notices, final], side);
      expect(html.match(/role="status"/g)).toHaveLength(1);
      expect(html).toContain('可以补充具体要求后继续。');
      expect(html).not.toContain(tool);
      setInterfaceLanguage('en-US');
      expect(render([...notices, final], side)).toContain('Add more specific instructions');
    }
  });

  it('recognizes only complete recovery notices and leaves answer content alone', () => {
    setInterfaceLanguage('en-US');
    const html = render(
      [
        failure(1, { excerpt: writing, truncated: true }),
        failure(2, { excerpt: tool + ' 后续失败' }),
        failure(3, { excerpt: writing, kind: 'answer' }),
      ],
      true,
    );
    expect(html).not.toContain('transcript-recovery');
    expect(html.match(/transcript-failure/g)).toHaveLength(2);
    expect(html).toContain(writing);
    expect(html).toContain('后续失败');
  });

  it('ends the waiting status with the rejected request and restores it for a new run', () => {
    const rejected = failure(1, {
      excerpt:
        '模型服务拒绝了身份验证（HTTP 401）。请在「API 与模型」中检查此连接的 API Key 和模型权限，然后重新发送。',
    });
    const status = (retry: boolean) => {
      const run = retry
        ? { id: 'retry', state: 'ACTIVE', reason: null }
        : { id: 'initial', state: 'STOPPED', reason: 'MODEL_REQUEST_REJECTED' };
      const task = {
        view: { task: { id: 'task', status: 'READY', stopReason: run.reason }, operations: [] },
        run,
        messages: [rejected],
        messagePage: { latest: true, atStart: true },
        turns: [
          { id: rejected.turnId, runId: 'initial', status: 'SETTLED' },
          ...(retry ? [{ id: 'next', runId: 'retry', status: 'DISPATCHED' }] : []),
        ],
      };
      const live = {
        task,
        page: task,
        view: task.view,
        run,
        active: retry,
        approvals: { view: null },
        reasoning: { current: null },
        messageActivities: new Map(),
      };
      return renderToStaticMarkup(
        createElement(TranscriptMessages, {
          ...live,
          live,
          turnTiming: new Map(),
          helpful: {},
          isPending: () => false,
        } as unknown as ComponentProps<typeof TranscriptMessages>),
      );
    };
    const stopped = status(false);
    expect(stopped).toContain('HTTP 401');
    expect(stopped.match(/role="status"/g)).toHaveLength(1);
    expect(stopped).not.toContain('live-activity');
    expect(status(true)).toContain('正在等待首段回复');
  });

  it('allows the next run activity and never masks a subsequent executor error', () => {
    const renderReply = (message: Message, active: boolean) => {
      const run = { id: 'run', state: active ? 'ACTIVE' : 'STOPPED' };
      const props = {
        active,
        run,
        task: {
          view: { task: { id: 'task', stopReason: active ? null : 'EXECUTOR_ERROR' } },
          turns: [
            { id: message.turnId, runId: run.id, status: 'SETTLED' },
            { id: 'next', runId: run.id, status: active ? 'DISPATCHED' : 'SETTLED' },
          ],
        },
        page: { messagePage: { latest: true }, messages: [message] },
        approvals: { view: null },
        reasoning: { current: null },
        streaming: false,
      };
      return renderToStaticMarkup(
        createElement(TranscriptReply, props as unknown as ComponentProps<typeof TranscriptReply>),
      );
    };
    const recovery = failure(1, { excerpt: writing });
    const activity = renderReply(recovery, true);
    expect(activity).toContain('正在继续处理');
    expect(activity.match(/role="status"/g)).toHaveLength(1);
    expect(activity).not.toContain('正在等待首段回复');
    expect(renderReply(failure(1, { kind: 'answer', excerpt: 'A' }), true)).toContain(
      '正在继续处理',
    );
    expect(renderReply(failure(1, { historical: true, excerpt: tool }), true)).toContain(
      '正在等待首段回复',
    );
    setInterfaceLanguage('en-US');
    expect(renderReply(recovery, true)).toContain('Continuing');
    setInterfaceLanguage('zh-CN');
    expect(renderReply(recovery, false)).toContain('执行发生异常');
    expect(renderReply(failure(1), false)).toBe('');
  });
});
