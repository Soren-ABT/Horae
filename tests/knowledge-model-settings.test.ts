import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browser, render, unmount } from './fixtures/renderer-hooks.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import {
  ApiConnectionEditor,
  ModelEntryEditor,
  ModelResourceSettings,
} from '../apps/desktop/src/renderer/model-resources.js';
import { useApiConnectionEditorController } from '../apps/desktop/src/renderer/resource-settings/api-connection-editor-controller.js';
import {
  connectionBaseUrl,
  connectionServices,
} from '../apps/desktop/src/renderer/resource-settings/connection-services.js';
import { useModelEntryEditorController } from '../apps/desktop/src/renderer/resource-settings/model-entry-editor-controller.js';
import { useModelResourceSettingsController } from '../apps/desktop/src/renderer/resource-settings/model-resource-settings-controller.js';
import {
  eligibleMembers,
  roleDescription,
} from '../apps/desktop/src/renderer/resource-settings/resource-presentation.js';
import { ResourceModelTest } from '../apps/desktop/src/renderer/resource-settings/resource-model-test.js';
import { chatModels } from '../packages/contracts/src/chat-models.js';
import { resourceRoleIssue } from '../packages/contracts/src/resource-eligibility.js';
import {
  SaveApiConnectionInputSchema,
  SaveModelEntryInputSchema,
  type ApiConnectionSummary,
  type ModelEntrySummary,
  type ModelResourceCatalog,
  type SaveModelEntryInput,
} from '../packages/contracts/src/model-resources.js';

const local = connectionServices.find((service) => service.label === '本机服务')!;
const connection: ApiConnectionSummary = {
  version: 2,
  id: 'local-api',
  revision: 1,
  label: 'Local',
  provider: 'openai',
  endpoint: 'http://127.0.0.1:8791/v1',
  backend: { kind: 'openai-chat' },
  enabled: true,
  hasCredential: true,
  credentialGeneration: 1,
  quotaGroupId: 'local-api',
  quota: { concurrency: 2 },
};
const { backend: _backend, ...plain } = connection;
const official: ApiConnectionSummary = {
  ...plain,
  id: 'official',
  endpoint: 'https://api.openai.com/v1',
  label: 'OpenAI',
};
const model: ModelEntrySummary = {
  version: 2,
  id: 'vector',
  apiConnectionId: connection.id,
  revision: 1,
  label: 'Local vector',
  model: 'vector-v2',
  enabled: true,
  maxOutputTokens: 1,
  capabilities: {
    structuredText: false,
    contextTokens: 8192,
    embedding: { dimensions: 768, version: 'r2', normalization: 'L2' },
  },
  verification: 'UNTESTED',
};
const catalog: ModelResourceCatalog = {
  version: 2,
  revision: 1,
  connections: [connection],
  models: [model],
  pools: [],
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
const callbacks = () => ({ onSave: vi.fn(async () => {}), onCancel: vi.fn() });
const noNetwork = vi.fn(() => {
  throw new Error('Unexpected network call');
});
beforeEach(() => {
  vi.useFakeTimers();
  browser({});
  noNetwork.mockClear();
  vi.stubGlobal('fetch', noNetwork);
});
afterEach(() => {
  setInterfaceLanguage('zh-CN');
  expect(noNetwork).not.toHaveBeenCalled();
});

function editor(
  api = connection,
  role: 'EMBEDDING' | null = 'EMBEDDING',
  initial?: ModelEntrySummary,
) {
  const onSave = vi.fn(async (_value: SaveModelEntryInput) => {});
  const update = () =>
    render(() =>
      useModelEntryEditorController({
        connection: api,
        initial,
        role,
        onSave,
        onCancel: vi.fn(),
      }),
    );
  return { update, onSave };
}

describe('official chat and independent local services', () => {
  it('keeps full-text search available without requiring embeddings or a model download', async () => {
    const html = render(() =>
      renderToStaticMarkup(
        createElement(ModelResourceSettings, {
          catalog: { ...catalog, connections: [], models: [] },
          section: 'connections',
          enabled: true,
          onChange: vi.fn(),
        }),
      ),
    );
    expect(html).toContain('只配聊天 API 即可在本机做知识库全文检索');
    expect(html).toContain('本机服务');
    expect(html).not.toContain('Ollama');
    expect(roleDescription('EMBEDDING')).toContain('资料片段和查询发送到所选向量服务');
    expect(roleDescription('EMBEDDING')).toContain('聊天使用的片段仍会发给聊天模型');
    unmount();
    const { update, onSave } = editor(official, null);
    update().setModel('chat-id');
    await update().save();
    expect(onSave.mock.calls[0]![0].capabilities).toMatchObject({ structuredText: true });
    expect(onSave.mock.calls[0]![0].capabilities).not.toHaveProperty('embedding');
  });

  it('uses a new connection and discards a draft key after changing the target by hand', async () => {
    expect(local).toMatchObject({ protocol: 'openai-chat', endpoint: connection.endpoint });
    const onSave = vi.fn(async (_value: unknown) => {});
    const update = () =>
      render(() =>
        useApiConnectionEditorController({
          service: local,
          embeddingRole: true,
          connections: [official],
          onSave,
          onCancel: vi.fn(),
        }),
      );
    expect(update().id).not.toBe(official.id);
    expect(update().sameTarget).toBe(false);
    update().setEndpoint(official.endpoint);
    update().setApiKey('discarded-fixture');
    update().setEndpoint(connection.endpoint + '/embeddings/');
    expect(update().apiKey).toBe('');
    await update().save();
    expect(onSave).not.toHaveBeenCalled();
    update().setApiKey('local-fixture');
    await update().save();
    expect(SaveApiConnectionInputSchema.parse(onSave.mock.calls[0]![0])).toMatchObject({
      provider: 'openai',
      endpoint: connection.endpoint,
      openaiProtocol: 'chat-completions',
      apiKey: 'local-fixture',
      quotaGroupId: update().id,
    });
    expect(update().apiKey).toBe('');
    expect(connectionBaseUrl('https://example.invalid/v1/chat/completions/', 'openai-chat')).toBe(
      'https://example.invalid/v1',
    );
    expect(connectionBaseUrl('https://example.invalid/v1/responses', 'openai')).toBe(
      'https://example.invalid/v1',
    );
  });

  it('only offers eligible services for the embedding role and explains local key isolation', () => {
    const html = render(() =>
      renderToStaticMarkup(
        createElement(ApiConnectionEditor, {
          connections: [official],
          service: local,
          embeddingRole: true,
          ...callbacks(),
        }),
      ),
    );
    expect(html).toContain(connection.endpoint);
    expect(html).toContain('专用令牌');
    expect(html).toContain('请勿使用云端密钥');
    expect(html).not.toMatch(/已保存，留空保留|DeepSeek|Anthropic Messages|Google Gemini/);
    expect(html).toMatch(/value="openai-chat" selected/);
  });

  it('switches pasted loopback URLs to the compatible protocol while preserving custom names', () => {
    const update = () =>
      render(() =>
        useApiConnectionEditorController({
          service: connectionServices.find((s) => s.label === 'OpenAI')!,
          connections: [official],
          ...callbacks(),
        }),
      );
    expect(update().label).toBe('OpenAI');
    update().setApiKey('discarded-fixture');
    update().setEndpoint(connection.endpoint);
    expect(update()).toMatchObject({ provider: 'openai-chat', label: '', apiKey: '' });
    update().setLabel('Custom local');
    update().setEndpoint('http://localhost:9090/v1');
    expect(update().label).toBe('Custom local');
    unmount();
    const existing = () =>
      render(() =>
        useApiConnectionEditorController({
          initial: official,
          connections: [official],
          ...callbacks(),
        }),
      );
    existing().setEndpoint(connection.endpoint);
    expect(existing().endpoint).toBe(official.endpoint);
  });
});

describe('embedding-only resources', () => {
  it('starts in the requested role, checks dimensions and revision, and omits input_type by default', async () => {
    const { update, onSave } = editor();
    expect(update()).toMatchObject({
      structuredText: false,
      embedding: true,
      embeddingDimensions: '',
      sendInputType: false,
    });
    update().setModel('embed');
    for (const invalid of ['', '0', '-1', '1.5', '3073']) {
      update().setEmbeddingDimensions(invalid);
      await update().save();
      expect(update().error).toContain('整数维度');
    }
    update().setEmbeddingDimensions('768');
    update().setEmbeddingVersion('  ');
    await update().save();
    expect(update().error).toContain('向量模型版本');
    expect(onSave).not.toHaveBeenCalled();
    update().setEmbeddingVersion(' rev-3 ');
    await update().save();
    const value = SaveModelEntryInputSchema.parse(onSave.mock.calls[0]![0]);
    expect(value.capabilities.embedding).toEqual({
      dimensions: 768,
      version: 'rev-3',
      normalization: 'L2',
    });
    expect(resourceRoleIssue('EMBEDDING', value, connection)).toBeNull();
    expect(resourceRoleIssue('CHAT', value, connection)).toBe('STRUCTURED_TEXT_REQUIRED');
  });

  it('keeps explicit local document/query roles through edits and removes the option when disabled', async () => {
    const { update, onSave } = editor(connection, null);
    update().setModel('local-id');
    update().setEmbedding(true);
    update().setEmbeddingDimensions('512');
    expect(update().structuredText).toBe(false);
    update().setSendInputType(true);
    await update().save();
    const saved = SaveModelEntryInputSchema.parse(onSave.mock.calls[0]![0]);
    expect(saved.capabilities.embedding?.sendInputType).toBe(true);
    unmount();
    const edited = editor(connection, null, {
      ...model,
      ...saved,
      id: model.id,
      label: model.label,
    });
    expect(edited.update().sendInputType).toBe(true);
    edited.update().setSendInputType(false);
    await edited.update().save();
    expect(edited.onSave.mock.calls[0]![0].capabilities?.embedding).not.toHaveProperty(
      'sendInputType',
    );
  });

  it.each([
    [connection, true],
    [{ ...connection, endpoint: 'http://localhost:9000/v1' }, true],
    [{ ...connection, endpoint: 'https://[::1]:9443/v1' }, true],
    [official, false],
    [{ ...connection, endpoint: 'https://api.example.invalid/v1' }, false],
    [{ ...connection, backend: { kind: 'ollama' as const } }, false],
  ] as const)('gates the input_type control and submitted data for %o', async (api, visible) => {
    const html = render(() =>
      renderToStaticMarkup(
        createElement(ModelEntryEditor, {
          connection: api,
          role: 'EMBEDDING',
          ...callbacks(),
        }),
      ),
    );
    expect(html.includes('input_type')).toBe(visible);
    expect(html).toContain('填写服务实际返回的维度');
    expect(html).not.toMatch(/输出 token 上限|原生工具调用|Temperature/);
    unmount();
    const { update, onSave } = editor(api);
    update().setModel('my-vector');
    update().setEmbeddingDimensions('768');
    update().setSendInputType(true);
    await update().save();
    expect(onSave.mock.calls[0]![0].capabilities?.embedding?.sendInputType).toBe(
      visible ? true : undefined,
    );
  });

  it('keeps dual-capability entries and their existing chat settings', async () => {
    const mixed = {
      ...model,
      maxOutputTokens: 2048,
      capabilities: { ...model.capabilities, structuredText: true, nativeTools: true },
    };
    const { update, onSave } = editor(connection, null, mixed);
    await update().save();
    expect(onSave.mock.calls[0]![0]).toMatchObject({
      maxOutputTokens: 2048,
      capabilities: {
        structuredText: true,
        nativeTools: true,
        embedding: model.capabilities.embedding,
      },
    });
  });

  it('retains existing inactive chat preferences on an embedding-only edit', async () => {
    const prior = { ...model, maxOutputTokens: 256, parameters: { temperature: 0.3 } };
    const { update, onSave } = editor(connection, null, prior);
    update().setEmbeddingVersion('r3');
    await update().save();
    expect(onSave.mock.calls[0]![0]).toMatchObject({
      expectedRevision: prior.revision,
      maxOutputTokens: 256,
      parameters: prior.parameters,
      capabilities: { structuredText: false, embedding: { version: 'r3' } },
    });
  });

  it('saves an embedding role member as a separate operation and keeps the chat picker clean', async () => {
    const saveModelEntry = vi.fn(async () => catalog);
    const saveRolePool = vi.fn(async () => catalog);
    browser({ saveModelEntry, saveRolePool });
    const update = () =>
      render(() =>
        useModelResourceSettingsController({
          catalog,
          enabled: true,
          onChange: vi.fn(),
        }),
      );
    update().setRole('EMBEDDING');
    const { revision: _revision, version: _version, verification: _verification, ...entry } = model;
    await update().saveModel(entry);
    expect(saveModelEntry).toHaveBeenCalledWith(entry);
    expect(saveRolePool).toHaveBeenCalledWith({
      role: 'EMBEDDING',
      expectedRevision: 0,
      members: [{ modelEntryId: model.id }],
      defaultModelEntryId: model.id,
      strategy: 'FIXED',
    });
    expect(chatModels(catalog)).toEqual([]);
    expect(
      eligibleMembers(
        {
          ...catalog,
          pools: [
            {
              role: 'EMBEDDING',
              revision: 1,
              enabled: true,
              members: [{ modelEntryId: model.id }],
              defaultModelEntryId: model.id,
              strategy: 'FIXED',
            },
          ],
        },
        'EMBEDDING',
      ),
    ).toEqual([model]);
  });

  it('shows a vector probe and dimension details in the model list in both languages', () => {
    const html = () =>
      render(() =>
        renderToStaticMarkup(
          createElement(ModelResourceSettings, {
            catalog,
            enabled: true,
            section: 'connections',
            onChange: vi.fn(),
          }),
        ),
      );
    const zh = html();
    expect(zh).toContain('向量 · 768 维 · 版本 r2');
    expect(zh).toContain('测试向量接口 Local vector');
    expect(zh).not.toMatch(/需要支持文本回复|设为聊天默认/);
    setInterfaceLanguage('en-US');
    expect(html()).toContain('Test embeddings for Local vector');
    expect(roleDescription('EMBEDDING')).toContain('Hybrid search');
  });

  it('sends the saved model identity only when the user starts the probe', async () => {
    const testModelEntry = vi.fn(async () => ({
      status: 'SUCCESS',
      code: 'CONNECTED',
      profile: 'embedding-v1',
    }));
    browser({ testModelEntry });
    const update = () => render(() => ResourceModelTest({ model, showLabel: true }));
    const controls = update();
    expect(testModelEntry).not.toHaveBeenCalled();
    controls.props.children[0].props.onClick();
    await vi.runAllTimersAsync();
    expect(testModelEntry).toHaveBeenCalledWith({
      modelEntryId: model.id,
      expectedRevision: model.revision,
    });
    expect(renderToStaticMarkup(update())).toContain('向量接口测试通过');
  });

  it.each([
    ['FAILED', 'INCOMPLETE_RESPONSE', 'embedding-v1', '请核对模型 ID 和维度'],
    ['SUCCESS', 'CONNECTED', 'short-text-connectivity-v1', '测试未完成'],
    ['REACHABLE', 'CONNECTED', 'embedding-v1', '测试未完成'],
  ])(
    'does not report a validated embedding after %s on %s for %s',
    async (status, code, profile, message) => {
      browser({ testModelEntry: vi.fn(async () => ({ status, code, profile })) });
      const update = () => render(() => ResourceModelTest({ model, showLabel: true }));
      update().props.children[0].props.onClick();
      await vi.runAllTimersAsync();
      const html = renderToStaticMarkup(update());
      expect(html).toContain(message);
      expect(html).not.toContain('向量接口测试通过');
    },
  );
});
