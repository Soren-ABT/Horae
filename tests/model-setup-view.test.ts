import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ModelConfigurationForm, ModelPlan } from '../apps/desktop/src/renderer/model-task.js';
import { RunPresetSettings, presetGroup } from '../apps/desktop/src/renderer/run-presets.js';
import { createCallProfile } from '../packages/contracts/src/pricing.js';
import { modelSetupError } from '../apps/desktop/src/renderer/model-setup-error.js';
import { ScopeStopReason } from '../apps/desktop/src/renderer/task-agents.js';
import type { ConnectionSummary, TaskView } from '../apps/desktop/src/shared/types.js';
import type { ModelTaskPlan } from '../packages/contracts/src/model-task-plan.js';
import type { NavigationSnapshot, RunPresetVersion } from '../packages/contracts/src/navigation.js';

const connection: ConnectionSummary = {
  id: 'deepseek',
  label: 'DeepSeek',
  provider: 'anthropic',
  model: 'deepseek-flash',
  baseUrl: 'https://api.deepseek.com/anthropic',
  revision: 1,
  hasCredential: true,
  verification: 'UNTESTED',
};
const profile = createCallProfile({
  id: 'calls-view',
  provider: 'anthropic',
  model: connection.model,
  maxOutputTokens: 8192,
});
const forbidden = /计费|费率|计价|金额预算|microUSD|USD|美元/;
const noop = () => {};
function modelForm(patch: Partial<Parameters<typeof ModelConfigurationForm>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(ModelConfigurationForm, {
      connections: [connection],
      busy: '',
      onCreate: vi.fn(),
      onConnections: noop,
      initialConnectionKey: JSON.stringify([connection.id, connection.revision]),
      submitLabel: '使用此模型',
      ...patch,
    }),
  );
}
describe('model setup without pricing forms', () => {
  it('hides historical stop reasons after a scope resumes or produces a candidate', () => {
    for (const state of ['READY', 'RUNNING', 'CANDIDATE', 'CLOSED'] as const)
      expect(
        renderToStaticMarkup(
          createElement(ScopeStopReason, { scope: { state, reason: 'NEEDS_INPUT' } }),
        ),
      ).toBe('');
    const waiting = renderToStaticMarkup(
      createElement(ScopeStopReason, { scope: { state: 'WAITING', reason: 'NEEDS_INPUT' } }),
    );
    expect(waiting).toContain('等待补充输入');
    expect(waiting).toContain('class="model-reason"');
    expect(
      renderToStaticMarkup(
        createElement(ScopeStopReason, {
          scope: { state: 'BLOCKED', reason: 'APPROVAL_REQUIRED' },
        }),
      ),
    ).toContain('等待你批准具体操作');
  });
  it('keeps structured error bodies out of the interface while preserving an actionable category', () => {
    expect(modelSetupError(new Error('CONFIG_CHANGED {"secret":"not-for-render"}'))).toBe(
      '连接已变化，请重新选择并确认密钥。',
    );
    expect(modelSetupError(new Error('remote response {"secret":"not-for-render"}'))).toBe(
      '保存未完成，配置已保留，请重试。',
    );
    expect(modelSetupError(new Error('NAVIGATION_VERSION_CONFLICT'))).toBe(
      '配置已更新，请返回列表重新打开。',
    );
  });
  it('provides five graphical entry points without exposing the underlying configuration on the home view', () => {
    const html = renderToStaticMarkup(
      createElement(RunPresetSettings, {
        navigation: {
          presets: [],
          preferences: { defaultPresetId: null },
        } as unknown as NavigationSnapshot,
        connections: [],
        busy: '',
        onSave: vi.fn(),
        onDelete: vi.fn(),
        onDefault: vi.fn(),
        onConnections: noop,
      }),
    );
    expect(html.match(/data-run-entry=/g)).toHaveLength(5);
    for (const entry of ['SINGLE', 'PAIRED', 'DELEGATED', 'ULTRA', 'REASONING'])
      expect(html).toContain('data-run-entry="' + entry + '"');
    expect(html).not.toMatch(forbidden);
    expect(html).not.toContain('<form');
  });
  it('classifies a reasoning preset by purpose instead of inventing a root task mode', () => {
    expect(
      presetGroup({
        purpose: 'REASONING',
        mode: 'general',
        collaboration: { kind: 'PAIRED' },
      } as RunPresetVersion),
    ).toBe('REASONING');
    expect(
      presetGroup({ mode: 'research', collaboration: { kind: 'PAIRED' } } as RunPresetVersion),
    ).toBe('PAIRED');
  });
  it('allows a selected model to be used without entering any price and exposes a separate connection test', () => {
    const html = modelForm();
    expect(html).not.toMatch(forbidden);
    expect(html).toContain('aria-label="测试连接"');
    expect(html).toContain('type="submit">使用此模型</button>');
    expect(html).toContain('value="8192"');
  });
  it('offers an inline connection editor in an empty workspace without nested forms', () => {
    const html = modelForm({ connections: [], initialConnectionKey: '' });
    expect(html.match(/<form[ >]/g)).toHaveLength(1);
    expect(html).toContain('API Key');
    expect(html).not.toMatch(forbidden);
  });
  it('requires a stored credential before adopting a connection', () => {
    const html = modelForm({ connections: [{ ...connection, hasCredential: false }] });
    expect(html).toContain('请先保存此连接的 API Key');
    expect(html).toContain('type="submit" disabled="">使用此模型</button>');
  });
  it('blocks a thinking configuration whose output cap cannot contain its thinking allowance', () => {
    const html = modelForm({
      connections: [
        { ...connection, parameters: { thinking: 'enabled', thinkingBudgetTokens: 8192 } },
      ],
    });
    expect(html).toContain('输出上限需大于思考 token 上限');
    expect(html).toContain('type="submit" disabled="">使用此模型</button>');
  });
  it('does not display legacy or unknown monetary accounting as a price', () => {
    const html = renderToStaticMarkup(
      createElement(ModelPlan, {
        plan: {
          modelBinding: { provider: 'anthropic', model: connection.model },
          priceProfile: profile,
          maxOutputTokens: 8192,
          prompt: 'Check the claim.',
          execution: { candidateArtifactHash: null, billing: { status: 'UNKNOWN' } },
        } as unknown as ModelTaskPlan,
        view: { task: { status: 'READY' } } as TaskView,
        onArtifact: noop,
        connectionIssue: null,
      }),
    );
    expect(html).not.toMatch(forbidden);
    expect(html).toContain('输出上限');
  });
});
