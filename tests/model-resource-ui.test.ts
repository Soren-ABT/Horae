import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ModelResourceCatalog } from '../packages/contracts/src/model-resources.js';
import type { ClusterScope } from '../packages/contracts/src/cluster.js';
import {
  ApiConnectionEditor,
  ModelEntryEditor,
  ModelResourceSettings,
  resourceError,
} from '../apps/desktop/src/renderer/model-resources.js';
import {
  ResourceComposerOptions,
  resourceReady,
  resourceModelLabel,
} from '../apps/desktop/src/renderer/resource-composer.js';
import { UltraGraph } from '../apps/desktop/src/renderer/ultra-graph.js';
import { readFirstSend, saveFirstSend } from '../apps/desktop/src/renderer/draft-storage.js';

const catalog: ModelResourceCatalog = {
  version: 2,
  revision: 1,
  connections: [
    {
      version: 2,
      id: 'api',
      revision: 1,
      label: 'DeepSeek',
      provider: 'anthropic',
      endpoint: 'https://api.deepseek.com/anthropic',
      credentialGeneration: 1,
      quotaGroupId: 'quota',
      quota: { concurrency: 2 },
      enabled: true,
      hasCredential: true,
    },
  ],
  models: [
    {
      version: 2,
      id: 'model',
      revision: 1,
      apiConnectionId: 'api',
      model: 'deepseek-flash',
      label: '执行模型',
      capabilities: { contextTokens: 262144, structuredText: true },
      maxOutputTokens: 8192,
      enabled: true,
      verification: 'UNTESTED',
    },
  ],
  pools: [
    {
      role: 'LARGE_EXECUTOR',
      revision: 1,
      enabled: true,
      members: [{ modelEntryId: 'model' }],
      defaultModelEntryId: 'model',
      strategy: 'FIXED',
    },
  ],
  preferences: {
    revision: 1,
    strategy: 'SINGLE',
    executorPool: 'LARGE_EXECUTOR',
    pinnedModelEntryId: null,
    extraReview: false,
    reviewRounds: 1,
    autoReasoning: true,
    contextManagement: false,
    limits: { maxCalls: 100, maxSteps: 40, maxActive: 2, maxScopes: 8, maxTurnsPerScope: 16 },
    workspaceEdits: false,
    approvalMode: 'ASK',
  },
};
const noMoney = /计费|费率|计价|费用|金额|microUSD|美元|USD/;
describe('role model resources interface', () => {
  it('shows seven configurable roles and no duplicate topology or secret form', () => {
    const html = renderToStaticMarkup(
      createElement(ModelResourceSettings, { catalog, enabled: true, onChange: vi.fn() }),
    );
    expect(html.match(/data-resource-role=/g)).toHaveLength(7);
    expect(html).not.toMatch(/data-resource-role="CONTEXT"[^>]*disabled/);
    expect(html).not.toContain('多 Agent');
    expect(html).not.toContain('API Key');
    expect(html).toContain('计入任务费用');
    expect(html.replace('计入任务费用', '')).not.toMatch(noMoney);
  });
  it('stores one connection separately from model parameters and never prints saved credentials', () => {
    const api = renderToStaticMarkup(
      createElement(ApiConnectionEditor, {
        initial: catalog.connections[0]!,
        connections: catalog.connections,
        onSave: vi.fn(),
        onCancel: vi.fn(),
      }),
    );
    const model = renderToStaticMarkup(
      createElement(ModelEntryEditor, {
        initial: catalog.models[0]!,
        connection: catalog.connections[0]!,
        onSave: vi.fn(),
        onCancel: vi.fn(),
      }),
    );
    expect(api).toContain('type="password"');
    expect(api).toContain('已保存，留空保留');
    expect(api).not.toContain('Top-K');
    expect(model).toContain('Top-K');
    expect(model).toContain('<details><summary>模型参数');
    expect(model).not.toContain('API Key');
    expect(model).not.toMatch(noMoney);
  });
  it('has only Single and Ultra as execution modes, with review an independent checkbox', () => {
    const html = renderToStaticMarkup(
      createElement(ResourceComposerOptions, { catalog, onChange: vi.fn() }),
    );
    expect(html).toContain('Ultra');
    expect(html).toContain('单执行者');
    expect(html).not.toMatch(/多 Agent|双模型/);
    expect(html).toMatch(/role="menuitemcheckbox"[^>]*>[\s\S]*?额外审阅/);
  });
  it('does not start an Ultra task without a commander or silently replace an invalid pin', () => {
    expect(resourceReady(catalog)).toBe(true);
    expect(
      resourceReady({ ...catalog, preferences: { ...catalog.preferences, strategy: 'ULTRA' } }),
    ).toBe(false);
    expect(
      resourceReady({
        ...catalog,
        preferences: { ...catalog.preferences, pinnedModelEntryId: 'unapproved-model' },
      }),
    ).toBe(false);
    expect(
      resourceReady({
        ...catalog,
        connections: [{ ...catalog.connections[0]!, hasCredential: false }],
      }),
    ).toBe(false);
  });
  it('selects the Ultra commander independently of the last Single executor pool', () => {
    const ultra: ModelResourceCatalog = {
      ...catalog,
      models: [
        ...catalog.models,
        { ...catalog.models[0]!, id: 'commander', label: '专用指挥模型' },
      ],
      pools: [
        ...catalog.pools,
        {
          ...catalog.pools[0]!,
          role: 'COMMANDER',
          members: [{ modelEntryId: 'commander' }],
          defaultModelEntryId: 'commander',
          strategy: 'RANDOM',
        },
      ],
      preferences: { ...catalog.preferences, strategy: 'ULTRA', executorPool: 'SMALL_EXECUTOR' },
    };
    expect(resourceReady(ultra)).toBe(true);
    expect(resourceModelLabel(ultra)).toBe('指挥者 · 随机分配');
    const pinned = {
      ...ultra,
      preferences: { ...ultra.preferences, pinnedModelEntryId: 'commander' },
    };
    expect(resourceReady(pinned)).toBe(true);
    expect(resourceModelLabel(pinned)).toBe('专用指挥模型');
    expect(
      resourceReady({
        ...ultra,
        preferences: { ...ultra.preferences, pinnedModelEntryId: 'model' },
      }),
    ).toBe(false);
    const html = renderToStaticMarkup(
      createElement(ResourceComposerOptions, { catalog: pinned, onChange: vi.fn() }),
    );
    expect(html).toContain('指定指挥者');
    expect(html).toContain('专用指挥模型');
    expect(html).not.toContain('执行模型池');
    expect(html).not.toContain('<strong>执行模型</strong>');
    expect(html).not.toContain('按需推理');
    expect(html).toContain('额外审阅');
    const single = renderToStaticMarkup(
      createElement(ResourceComposerOptions, { catalog, onChange: vi.fn() }),
    );
    expect(single).toContain('额外审阅');
    expect(single).not.toContain('按需推理');
  });
  it('does not present an incompatible structured-text model as ready', () => {
    const unsupported = {
      ...catalog,
      models: [
        { ...catalog.models[0]!, capabilities: { contextTokens: 262144, structuredText: false } },
      ],
    };
    expect(resourceReady(unsupported)).toBe(false);
    expect(
      resourceReady({
        ...unsupported,
        preferences: { ...catalog.preferences, pinnedModelEntryId: 'model' },
      }),
    ).toBe(false);
  });
  it('renders actual dependency edges and current models without phantom pending nodes', () => {
    const scopes = [
      {
        id: 'research',
        dependencies: [],
        state: 'CLOSED',
        packet: { goal: '核对来源' },
        slot: { modelBinding: { model: 'source-model' } },
      },
      {
        id: 'synthesis',
        dependencies: ['research'],
        state: 'RUNNING',
        packet: { goal: '综合结论' },
        slot: { modelBinding: { model: 'long-model' } },
      },
    ] as ClusterScope[];
    const html = renderToStaticMarkup(
      createElement(UltraGraph, { scopes, selected: 'synthesis', onSelect: vi.fn() }),
    );
    expect(html.match(/class="ultra-work-node"/g)).toHaveLength(2);
    expect(html).toContain('marker-end=');
    expect(html).toContain('source-model');
    expect(html).toContain('long-model');
    expect(html).toContain('aria-pressed="true"');
    expect(html).not.toContain('待推进');
  });
  it('redacts arbitrary provider errors beside configuration inputs', () => {
    expect(resourceError(new Error('secret-response-abc'))).not.toContain('secret-response');
    expect(resourceError(new Error('RESOURCE_REVISION_CONFLICT'))).toContain('配置已更新');
  });
  it('preserves resource first-send identity and the old preset replay format', () => {
    const values = new Map<string, string>();
    const storage = () => ({
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
    });
    const input = {
      requestId: 'request-resource',
      taskId: 'task-resource',
      goal: '核对结论',
      mode: 'research' as const,
      expectedResourcesRevision: 8,
      strategy: 'ULTRA' as const,
      executorPool: 'LARGE_EXECUTOR' as const,
      pinnedModelEntryId: null,
      extraReview: true,
      autoReasoning: true,
    };
    expect(saveFirstSend(input, storage)).toBe('');
    expect(readFirstSend(storage).value).toMatchObject(input);
    const legacy = {
      requestId: 'request-legacy',
      taskId: 'task-legacy',
      presetId: 'old-preset',
      presetRevision: 2,
      goal: '继续旧任务',
    };
    expect(saveFirstSend(legacy, storage)).toBe('');
    expect(readFirstSend(storage).value).toMatchObject(legacy);
  });
});
