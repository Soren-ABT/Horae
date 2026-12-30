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
  chatModelLabel,
  collaborationSelection,
  newChatIssue,
  ResourceComposerOptions,
  resourceReady,
  resourceModelLabel,
} from '../apps/desktop/src/renderer/resource-composer.js';
import { chatDefaultSummary } from '../apps/desktop/src/renderer/resource-settings/connection-overview.js';
import { connectionServices } from '../apps/desktop/src/renderer/resource-settings/connection-services.js';
import { chatModelNames } from '../apps/desktop/src/renderer/features/chat/chat-model-names.js';
import { ExistingPoolMemberRow } from '../apps/desktop/src/renderer/resource-settings/resource-pool-rows.js';
import { eligibleMembers } from '../apps/desktop/src/renderer/resource-settings/resource-presentation.js';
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
describe('API setup and explicit model choices', () => {
  const single: ModelResourceCatalog = { ...catalog, pools: [] };
  const first = single.models[0]!;
  const second = { ...first, id: 'second', label: '第二模型', model: 'other' };

  it('offers presets with no side effects and keeps the generic entry available', () => {
    const onChange = vi.fn();
    const html = renderToStaticMarkup(
      createElement(ModelResourceSettings, {
        catalog: { ...single, connections: [], models: [] },
        onChange,
        enabled: true,
        section: 'connections',
      }),
    );
    expect(html).toContain('添加 API');
    expect(html).toContain('常用服务');
    expect(html).toContain('DeepSeek');
    expect(html).not.toContain('API Key');
    expect(onChange).not.toHaveBeenCalled();
    const form = renderToStaticMarkup(
      createElement(ApiConnectionEditor, {
        service: connectionServices.find((item) => item.label === 'DeepSeek'),
        connections: [],
        onSave: vi.fn(),
        onCancel: vi.fn(),
      }),
    );
    expect(form).toContain('https://api.deepseek.com/anthropic');
    expect(form).toMatch(/value="anthropic" selected/);
    expect(form).not.toContain('已保存，留空保留');
  });

  it('distinguishes an automatic single candidate, a pending choice and an explicit pin', () => {
    expect(chatDefaultSummary(single)).toMatchObject({ title: '新会话使用 执行模型' });
    expect(chatDefaultSummary(single).detail).toContain('只有一个聊天模型');
    const many = { ...single, models: [first, second] };
    expect(chatDefaultSummary(many).title).toBe('新会话还没有默认模型');
    expect(resourceReady(many)).toBe(false);
    const pinned = { ...many, preferences: { ...many.preferences, pinnedModelEntryId: 'second' } };
    expect(chatDefaultSummary(pinned).title).toBe('新会话使用 第二模型');
    expect(chatDefaultSummary(pinned).detail).toContain('已有会话保留原配置');
    expect(single.preferences.pinnedModelEntryId).toBeNull();
  });

  it('keeps stale pins, non-chat models and missing Ultra roles out of the ready summary', () => {
    expect(chatDefaultSummary({ ...single, models: [] }).title).toBe('已保存 API 连接');
    expect(
      chatDefaultSummary({
        ...single,
        models: [{ ...first, capabilities: { ...first.capabilities, structuredText: false } }],
      }).title,
    ).toBe('尚无可用的聊天模型');
    expect(
      chatDefaultSummary({
        ...single,
        preferences: { ...single.preferences, pinnedModelEntryId: 'deleted' },
      }).title,
    ).toContain('不可用');
    const incomplete: ModelResourceCatalog = {
      ...catalog,
      preferences: { ...catalog.preferences, strategy: 'ULTRA' },
    };
    expect(chatDefaultSummary(incomplete).title).toContain('指挥者');
    const html = renderToStaticMarkup(
      createElement(ModelResourceSettings, {
        catalog: incomplete,
        enabled: true,
        section: 'connections',
        onChange: vi.fn(),
      }),
    );
    expect(html).toContain('新会话改用单执行者');
    expect(html).not.toContain('设为聊天默认');
  });

  it('identifies aliases across providers, configurations and frozen task references', () => {
    const overlapping = {
      ...single,
      connections: [...single.connections, { ...single.connections[0]!, id: 'api-2' }],
      models: [
        first,
        { ...first, id: 'same-name', model: 'other-id' },
        { ...first, id: 'same-id' },
        { ...first, id: 'other-source', apiConnectionId: 'api-2' },
      ],
    };
    const names = chatModelNames(overlapping);
    expect(names.providers.get('api')).toBe('DeepSeek #1');
    expect(names.providers.get('api-2')).toBe('DeepSeek #2');
    expect(names.details.get('same-name')).toBe('other-id');
    expect(names.details.get('same-id')).toBe('deepseek-flash #2');
    expect(chatModelLabel(overlapping, first)).toBe('执行模型 · deepseek-flash #1 · DeepSeek #1');
    expect(
      chatModelLabel(overlapping, {
        modelEntryId: 'same-id',
        label: first.label,
        apiConnectionId: first.apiConnectionId,
      }),
    ).toBe('执行模型 · deepseek-flash #2 · DeepSeek #1');
    expect(chatModelLabel(overlapping, overlapping.models[3]!)).toBe('执行模型 · DeepSeek #2');
    const html = renderToStaticMarkup(
      createElement(ModelResourceSettings, {
        catalog: overlapping,
        enabled: true,
        section: 'connections',
        onChange: vi.fn(),
      }),
    );
    expect(html).toContain('<strong>DeepSeek #1</strong>');
    expect(html).toContain('<strong>DeepSeek #2</strong>');
    expect(html).toContain('<small>deepseek-flash #2</small>');
    expect(html).toContain('aria-label="编辑模型 执行模型 · deepseek-flash #1 · DeepSeek #1"');
  });
});

describe('role model resources interface', () => {
  it('shows seven configurable roles and no duplicate topology or secret form', () => {
    const html = renderToStaticMarkup(
      createElement(ModelResourceSettings, { catalog, enabled: true, onChange: vi.fn() }),
    );
    expect(html.match(/data-resource-role=/g)).toHaveLength(7);
    expect(html).not.toMatch(/data-resource-role="CONTEXT"[^>]*disabled/);
    expect(html).not.toContain('多 Agent');
    expect(html).not.toContain('API Key');
    expect(html).toContain('计入任务调用次数');
    expect(html).not.toMatch(noMoney);
    expect(html).toContain('新会话默认');
    expect(html).toContain('可分配 1/1');
    expect(html).toContain('已有会话可手动更新');
  });
  it('explains unavailable members and disables incompatible additions without dropping old rows', () => {
    const stale: ModelResourceCatalog = {
      ...catalog,
      models: [
        { ...catalog.models[0]! },
        { ...catalog.models[0]!, id: 'other', label: '无视觉模型' },
      ],
      pools: [{ ...catalog.pools[0]!, role: 'VISION' }],
      preferences: { ...catalog.preferences, contextManagement: true },
    };
    expect(eligibleMembers(stale, 'VISION')).toEqual([]);
    const html = renderToStaticMarkup(
      createElement(ModelResourceSettings, { catalog: stale, enabled: true, onChange: vi.fn() }),
    );
    expect(html).toContain('可分配 0/1');
    expect(html).toContain('请先为上下文管理分配可用模型。');
    const row = renderToStaticMarkup(
      createElement(ExistingPoolMemberRow, {
        catalog: stale,
        role: 'VISION',
        pool: stale.pools[0],
        memberIds: ['model'],
        addModelId: 'other',
        setAddModelId: vi.fn(),
        busy: false,
        onChange: vi.fn(),
        savePool: vi.fn(),
      }),
    );
    expect(row).toMatch(
      /<option[^>]*disabled[^>]*>无视觉模型 · DeepSeek · 请在模型参数中确认支持图片输入/,
    );
    expect(row).toMatch(/<button[^>]*disabled[^>]*>加入/);
    stale.models[0]!.capabilities = { ...stale.models[0]!.capabilities, vision: true };
    expect(eligibleMembers(stale, 'VISION')).toHaveLength(1);
  });
  it('clears a pin only when changing strategy and explains the missing Ultra role', () => {
    const preferences = { ...catalog.preferences, pinnedModelEntryId: 'model' };
    expect({ ...preferences, ...collaborationSelection('SINGLE', 'SINGLE') }).toEqual(preferences);
    const ultra = {
      ...catalog,
      preferences: { ...preferences, ...collaborationSelection('SINGLE', 'ULTRA') },
    };
    expect(ultra.preferences.pinnedModelEntryId).toBeNull();
    expect(newChatIssue(ultra)).toContain('指挥者');
    const commander = { ...catalog.pools[0]!, role: 'COMMANDER' as const };
    expect(newChatIssue({ ...ultra, pools: [commander] })).toContain('大模型执行者');
    expect(resourceReady({ ...ultra, pools: [...ultra.pools, commander] })).toBe(true);
    expect(collaborationSelection('ULTRA', 'SINGLE')).toEqual({
      strategy: 'SINGLE',
      pinnedModelEntryId: null,
    });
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
  it('offers Single and Ultra without an extra review control', () => {
    const html = renderToStaticMarkup(
      createElement(ResourceComposerOptions, { catalog, onChange: vi.fn() }),
    );
    expect(html).toContain('Ultra');
    expect(html).toContain('单执行者');
    expect(html).not.toMatch(/多 Agent|双模型/);
    expect(html).not.toContain('额外审阅');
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
      createElement(ResourceComposerOptions, {
        catalog: pinned,
        initialView: 'model',
        onChange: vi.fn(),
      }),
    );
    expect(html).toContain('指定指挥者');
    expect(html).toContain('专用指挥模型');
    expect(html).not.toContain('执行模型池');
    expect(html).not.toContain('<strong>执行模型</strong>');
    expect(html).not.toContain('按需推理');
    expect(html).not.toContain('额外审阅');
    const roleMarkup = renderToStaticMarkup(
      createElement(ResourceComposerOptions, {
        catalog: pinned,
        initialView: 'overview',
        onChange: vi.fn(),
      }),
    );
    expect(roleMarkup).toContain('指挥者 · 专用指挥模型');
    expect(roleMarkup).toContain('大模型执行者 · 执行模型');
    expect(roleMarkup).toContain('小模型执行者 · 可选');
    expect(roleMarkup).not.toContain('推理');
    expect(
      newChatIssue({
        ...pinned,
        preferences: { ...pinned.preferences, ultraLargeModelEntryId: 'commander' },
      }),
    ).toContain('大模型执行者');
    expect(
      newChatIssue({
        ...pinned,
        preferences: { ...pinned.preferences, ultraSmallModelEntryId: 'missing' },
      }),
    ).toContain('小模型执行者');
    const single = renderToStaticMarkup(
      createElement(ResourceComposerOptions, { catalog, onChange: vi.fn() }),
    );
    expect(single).not.toContain('额外审阅');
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
