import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { ContextSummary } from '../packages/contracts/src/global-memory.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import { RequestContextStats } from '../apps/desktop/src/renderer/request-context.js';
import { SideChatContext } from '../apps/desktop/src/renderer/features/chat/side-chat-panel.js';

type Latest = NonNullable<ContextSummary['latest']>;

function render(changes: Partial<Latest> = {}) {
  const latest: Latest = {
    model: 'test-model',
    architecture: 'SINGLE',
    ordinal: 3,
    status: 'SETTLED',
    inputBytes: 10000,
    inputEstimate: 10000,
    inputCeiling: 262144,
    outputReserve: 8192,
    packetBytes: 4096,
    packetLimit: 8192,
    includedMessages: 4,
    omittedMessages: 0,
    summarizedMessages: 0,
    omittedUsers: 0,
    includedTools: 1,
    omittedTools: 0,
    recalled: 0,
    retainedTurns: 2,
    prunedTools: 0,
    globalEntries: 1,
    projectEntries: 0,
    taskEntries: 0,
    experienceEntries: 0,
    instructions: 1,
    managed: false,
    ...changes,
  };
  return renderToStaticMarkup(createElement(RequestContextStats, { latest }));
}

describe('latest main model context', () => {
  afterEach(() => setInterfaceLanguage('zh-CN'));

  it('reports context exhaustion separately and includes cached input only once', () => {
    const reported = { input: 29896, output: 512, cachedInput: 8064 };
    const zh = render({ reported, contextLimited: true });
    expect(zh).toContain('其中缓存读取</dt><dd>8,064 个 token');
    expect(zh).toContain('value="29896"');
    expect(zh).toContain('模型的上下文窗口已满');
    expect(zh).not.toContain('调高输出上限');
    setInterfaceLanguage('en-US');
    const en = render({ reported, contextLimited: true });
    expect(en).toContain('context window is full');
    expect(en).toContain('Of which cache reads');
    expect(en).not.toMatch(/\p{Script=Han}/u);
  });

  it('displays settled usage and thinking as a subset, keeping the reservation separate', () => {
    const reported = { input: 29896, output: 8192, reasoning: 5462 };
    const html = render({ reported, nativeTools: false, outputLimited: true });
    expect(html).toContain('实际输入</dt><dd>29,896 个 token');
    expect(html).toContain('实际输出</dt><dd>8,192 个 token');
    expect(html).toContain('其中思考</dt><dd>5,462 个 token');
    expect(html).toContain('已用完单次输出额度');
    expect(html).toContain('文本协议');
    expect(html).toContain('value="29896"');
    setInterfaceLanguage('en-US');
    const translated = render({ reported, nativeTools: true });
    expect(translated).toContain('Native tools');
    expect(translated).not.toMatch(/\p{Script=Han}/u);
  });

  it('separates request output, estimated input and the context budget', () => {
    const html = render();
    expect(html).toContain('<dt>上下文预算</dt><dd>262,144 个 token</dd>');
    expect(html).toContain('<dt>单次输出上限</dt><dd>8,192 个 token</dd>');
    expect(html).toContain('<dt>输入保守估算</dt><dd>10,000 个 token</dd>');
    expect(html).toContain('aria-valuetext="估算 10,000 个 token，预算 262,144 个 token"');
    expect(html).toContain('压缩历史不会提高单次输出上限');
    expect(html).toContain('<dt>全局记忆 / 个人经验</dt><dd>1 / 0</dd>');
  });

  it('reports partial history and actual native tool pruning independently of additional context management', () => {
    const html = render({ omittedMessages: 3, omittedUsers: 2, omittedTools: 4, prunedTools: 1 });
    expect(html).toContain('4 条全文 · 3 条未完整载入');
    expect(html).toContain('2 条可回读');
    expect(html).toContain('1 条全文 · 4 条未完整载入');
    expect(html).toContain('<dt>保留的原生轮次</dt><dd>2</dd>');
    expect(html).toContain('<dt>裁剪的工具结果</dt><dd>1</dd>');
    expect(html).toContain('<dt>额外上下文整理</dt><dd>未加入</dd>');
    expect(html).toContain('可能只保留摘录或引用');
    expect(html).toContain('<dt>历史摘要</dt><dd>本次未加入</dd>');
  });

  it('shows local summaries independently of native pruning, and loads the side branch on demand', () => {
    const html = render({ omittedMessages: 4, summarizedMessages: 2 });
    expect(html).toContain('<dt>历史摘要</dt><dd>本地提取 · 2 条消息</dd>');
    expect(html).toContain('<dt>额外上下文整理</dt><dd>未加入</dd>');
    expect(html).toContain('<dt>裁剪的工具结果</dt><dd>0</dd>');
    const branch = { id: 'branch', revision: 4 };
    const side = renderToStaticMarkup(createElement(SideChatContext, { branch }));
    expect(side).toContain('aria-label="侧聊上下文"');
    expect(side).toContain('aria-expanded="false"');
    expect(side).not.toContain('request-context');
    setInterfaceLanguage('en-US');
    expect(render({ omittedMessages: 4, summarizedMessages: 1 })).toContain(
      'Messages summarized locally · 1',
    );
    expect(renderToStaticMarkup(createElement(SideChatContext, { branch }))).toContain(
      'Side chat context',
    );
  });

  it('localizes the selected counts without inferring omissions from a managed packet', () => {
    setInterfaceLanguage('en-US');
    const html = render({ managed: true, outputReserve: 2048 });
    expect(html).toContain('<dt>Output limit per request</dt><dd>2,048 tokens</dd>');
    expect(html).toContain('<dt>Additional context management</dt><dd>Included</dd>');
    expect(html).not.toContain('may be excerpted');
    expect(html).not.toContain('Earlier user messages');
    expect(html).not.toMatch(/\p{Script=Han}/u);
    const partialTools = render({ omittedTools: 1 });
    expect(partialTools).toContain('1 full · 1 not loaded in full');
    expect(partialTools).toContain('may be excerpted');
  });
});
