import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import {
  ModelEntryEditor,
  ModelResourceSettings,
} from '../apps/desktop/src/renderer/model-resources.js';
import { modelEditorDefaults } from '../apps/desktop/src/renderer/resource-settings/model-editor-defaults.js';
import type { ConnectionRecord } from '../packages/contracts/src/connections.js';
import { modelRecommendation } from '../packages/contracts/src/model-recommendation.js';
import type {
  ApiConnectionSummary,
  ModelEntrySummary,
} from '../packages/contracts/src/model-resources.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import { branchFixture } from './helpers/backend-branches.js';

const api: ApiConnectionSummary = {
  version: 2,
  id: 'api',
  revision: 1,
  label: 'Test',
  provider: 'anthropic',
  endpoint: 'https://api.deepseek.com/anthropic',
  credentialGeneration: 1,
  hasCredential: true,
  quotaGroupId: 'test',
  quota: { concurrency: 2 },
  enabled: true,
};
const saved: ModelEntrySummary = {
  version: 2,
  id: 'custom',
  apiConnectionId: api.id,
  revision: 1,
  model: 'deepseek-flash',
  label: 'Custom',
  parameters: { temperature: 0.2 },
  capabilities: {
    contextTokens: 1_000_000,
    structuredText: true,
    nativeTools: false,
    vision: true,
  },
  maxOutputTokens: 16384,
  enabled: true,
  verification: 'UNTESTED',
};
const recommended = { contextTokens: '1048576', maxOutputTokens: 32768, nativeTools: true };

afterEach(() => setInterfaceLanguage('zh-CN'));

describe('DeepSeek model settings', () => {
  it('matches only the exact native Anthropic endpoint and supported model IDs', () => {
    for (const model of ['deepseek-flash', 'deepseek-v4-pro']) {
      for (const endpoint of [api.endpoint, 'https://API.DEEPSEEK.COM/anthropic/'])
        expect(modelEditorDefaults({ ...api, endpoint }, model, undefined, {})).toMatchObject({
          ...recommended,
          matches: true,
        });
    }
    for (const endpoint of [
      'https://api.deepseek.com.evil.invalid/anthropic',
      'http://api.deepseek.com/anthropic',
      'https://api.deepseek.com@evil.invalid/anthropic',
      'https://user@api.deepseek.com/anthropic',
      'https://api.deepseek.com:8443/anthropic',
      api.endpoint + '-proxy',
      api.endpoint + '/v1',
      api.endpoint + '?proxy=true',
      api.endpoint + '#other',
      'malformed',
    ])
      expect(modelRecommendation({ ...api, endpoint }, saved.model), endpoint).toBeUndefined();
    for (const model of [
      'deepseek-flash-latest',
      'deepseek-v4',
      'DEEPSEEK-FLASH',
      'proxy/deepseek-flash',
    ])
      expect(modelRecommendation(api, model), model).toBeUndefined();
    expect(modelRecommendation({ ...api, provider: 'openai' }, saved.model)).toBeUndefined();
    expect(
      modelRecommendation(
        { ...api, backend: { kind: 'bedrock', region: 'eu-west-1', auth: 'api-key' } },
        saved.model,
      ),
    ).toBeUndefined();
  });

  it('preserves per-field edits and saved settings until a recommendation is explicitly applied', () => {
    const edits = { contextTokens: '1,000,000', nativeTools: false };
    expect(modelEditorDefaults(api, saved.model, undefined, edits)).toMatchObject({
      ...edits,
      maxOutputTokens: 32768,
      matches: false,
    });
    expect(modelEditorDefaults(api, 'unknown', undefined, edits)).toMatchObject({
      ...edits,
      maxOutputTokens: 8192,
    });
    expect(modelEditorDefaults(api, 'unknown', undefined, {})).toMatchObject({
      contextTokens: '262144',
      maxOutputTokens: 8192,
      nativeTools: false,
    });
    const existing = modelEditorDefaults(api, saved.model, saved, {});
    expect(existing).toMatchObject({
      contextTokens: '1000000',
      maxOutputTokens: 16384,
      nativeTools: false,
      matches: false,
    });
    expect(modelEditorDefaults(api, saved.model, saved, existing.recommended!)).toMatchObject({
      ...recommended,
      matches: true,
    });
    expect(
      modelEditorDefaults(api, saved.model, saved, { ...recommended, contextTokens: '1,048,576' })
        .matches,
    ).toBe(true);
  });

  it('offers the opt-in action in both languages without overwriting an old model on open', () => {
    const editor = (connection: ApiConnectionSummary) =>
      renderToStaticMarkup(
        createElement(ModelEntryEditor, {
          connection,
          initial: saved,
          onSave: vi.fn(),
          onCancel: vi.fn(),
        }),
      );
    const html = editor(api);
    expect(html).toContain('采用推荐设置');
    expect(html).toContain('已有会话保留原配置');
    expect(html).toContain('value="1000000"');
    expect(html).toContain('value="16384"');
    const other = editor({ ...api, endpoint: api.endpoint + '-proxy' });
    expect(other).not.toContain('采用推荐设置');
    expect(other).not.toContain('DeepSeek 会忽略 Top-K');
    setInterfaceLanguage('en-US');
    expect(editor(api)).toContain('Use recommended settings');
    expect(editor(api)).toContain('unverified for this connection');
  });

  it('applies import defaults only to new matches, and materializes the advertised profile', () => {
    const f = branchFixture();
    try {
      const resources = new ModelResourceAuthority(f.store, f.artifacts);
      const { hasCredential: _, ...record } = api;
      resources.saveApi({ ...record, deleted: false, credentialRef: randomUUID() }, null);
      const { id, apiConnectionId, model, capabilities, maxOutputTokens, parameters } = saved;
      resources.saveModel({
        id,
        apiConnectionId,
        model,
        capabilities,
        maxOutputTokens,
        parameters,
      });
      const selection = {
        apiConnectionId,
        expectedApiRevision: 1,
        models: [model, 'deepseek-v4-pro', 'other'],
        roles: [],
      };
      const catalog = resources.importModels(selection);
      expect(catalog.models.find((m) => m.id === id)).toMatchObject({
        revision: 1,
        capabilities,
        maxOutputTokens,
        parameters,
      });
      const pro = catalog.models.find((m) => m.model === 'deepseek-v4-pro')!;
      expect(pro).toMatchObject({
        revision: 1,
        maxOutputTokens: 32768,
        capabilities: { contextTokens: 1_048_576, nativeTools: true },
        verification: 'UNTESTED',
      });
      expect(resources.materialize(pro.id).slot).toMatchObject({
        maxOutputTokens: 32768,
        priceProfile: { inputTokenCeiling: 1_048_576, requestShape: 'native-client-tools-v1' },
      });
      expect(catalog.models.find((m) => m.model === 'other')).toMatchObject({
        maxOutputTokens: 8192,
        capabilities: { contextTokens: 262144 },
      });
      expect(resources.importModels(selection).models).toEqual(catalog.models);
      const view = () =>
        renderToStaticMarkup(
          createElement(ModelResourceSettings, {
            catalog: {
              ...catalog,
              preferences: { ...catalog.preferences, contextManagement: true },
            },
            enabled: true,
            onChange: vi.fn(),
          }),
        );
      expect(view()).toContain('本地历史摘要仍会按需生成');
      setInterfaceLanguage('en-US');
      expect(view()).toContain('Assign an eligible context model');
    } finally {
      f.close();
    }
  });

  it('keeps legacy windows and account-specific parameters through migration and re-save', () => {
    const f = branchFixture();
    try {
      const resources = new ModelResourceAuthority(f.store, f.artifacts);
      const legacy: ConnectionRecord = {
        id: 'legacy',
        label: 'Legacy',
        model: saved.model,
        revision: 1,
        provider: api.provider,
        baseUrl: api.endpoint,
        credentialRef: randomUUID(),
        deleted: false,
        verification: 'UNTESTED',
        parameters: { temperature: 0.3 },
        contextTokens: 1_000_000,
      };
      f.store.putRecord('connection', legacy.id, legacy);
      f.store.putRecord('connection-history', 'legacy:1', legacy);
      const saveLegacy = (record: ConnectionRecord) => {
        f.store.putRecord('connection-history', 'legacy:' + record.revision, record);
        f.store.putRecord('connection', legacy.id, record);
        resources.legacySaved(record);
      };
      resources.migrateLegacy();
      const modelId = resources.binding(legacy.id, 1)!.modelEntryId;
      const first = resources.model(modelId)!;
      expect(first).toMatchObject({
        capabilities: { contextTokens: 1_000_000 },
        parameters: legacy.parameters,
        maxOutputTokens: 8192,
      });
      expect(first.capabilities.nativeTools).toBeUndefined();
      resources.saveModel({
        id: modelId,
        apiConnectionId: first.apiConnectionId,
        model: first.model,
        expectedRevision: 1,
        capabilities: {
          ...first.capabilities,
          contextTokens: 500000,
          nativeTools: true,
          vision: true,
        },
        parameters: { temperature: 0.8 },
        maxOutputTokens: 65536,
      });
      saveLegacy({ ...legacy, revision: 2, label: 'Renamed' });
      expect(resources.model(modelId)).toMatchObject({
        revision: 3,
        capabilities: { contextTokens: 500000, nativeTools: true, vision: true },
        parameters: { temperature: 0.8 },
        maxOutputTokens: 65536,
      });
      saveLegacy({
        ...legacy,
        revision: 3,
        contextTokens: 1_048_576,
        parameters: { temperature: 0.5 },
      });
      expect(resources.model(modelId)).toMatchObject({
        revision: 4,
        capabilities: { contextTokens: 1_048_576, nativeTools: true, vision: true },
        parameters: { temperature: 0.5 },
        maxOutputTokens: 65536,
      });
      saveLegacy({
        ...legacy,
        revision: 4,
        contextTokens: undefined,
        parameters: undefined,
      });
      expect(resources.materialize(modelId).slot.priceProfile.inputTokenCeiling).toBe(1_048_576);
      expect(resources.model(modelId)?.parameters).toBeUndefined();
      saveLegacy({
        ...legacy,
        revision: 5,
        model: 'different',
        contextTokens: undefined,
        parameters: undefined,
      });
      const changed = resources.model(resources.binding(legacy.id, 5)!.modelEntryId)!;
      expect(changed.capabilities).toEqual({ contextTokens: 262144, structuredText: true });
      expect(changed.parameters).toBeUndefined();
    } finally {
      f.close();
    }
  });
});
