import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionSummary } from '../packages/contracts/src/connections.js';
import { ConnectionEditor } from '../apps/desktop/src/renderer/connection-editor.js';
import { connectionCallProfile } from '../apps/desktop/src/renderer/model-task.js';
import { parseContextTokens } from '../apps/desktop/src/renderer/context-token-fields.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import { ModelEntryEditor } from '../apps/desktop/src/renderer/resource-settings/model-entry-editor.js';

const connection: ConnectionSummary = {
  id: 'read',
  revision: 3,
  label: 'Local',
  provider: 'openai',
  model: 'reader',
  verification: 'UNTESTED',
  hasCredential: true,
};

describe('context window settings', () => {
  afterEach(() => setInterfaceLanguage('zh-CN'));

  it('keeps exact whole tokens including a pasted grouped number', () => {
    for (const text of ['1000000', '1,000,000', '1，000，000'])
      expect(parseContextTokens(text)).toBe(1_000_000);
    expect(parseContextTokens('1,048,576')).toBe(1_048_576);
    expect(parseContextTokens('1,024')).toBe(1024);
    expect(parseContextTokens('10,000,000')).toBe(10_000_000);
    for (const text of ['', '1023', '10,000,001', '1M', '1e6', '1,2,000', '1234.5', '-1024'])
      expect(parseContextTokens(text)).toBeNull();
  });

  it.each([
    [262144, '262144'],
    [1048576, '1048576'],
    [1000000, 'custom'],
  ] as const)('opens both model editors with the saved context %i', (tokens, selected) => {
    const old = renderToStaticMarkup(
      createElement(ConnectionEditor, {
        initial: { ...connection, contextTokens: tokens },
        onSaved: vi.fn(),
      }),
    );
    const resource = renderToStaticMarkup(
      createElement(ModelEntryEditor, {
        connection: {
          version: 2,
          id: 'api',
          revision: 1,
          label: 'Local',
          provider: 'openai',
          endpoint: 'https://offline.invalid/v1',
          credentialGeneration: 1,
          quotaGroupId: 'fixture',
          quota: { concurrency: 1 },
          enabled: true,
          hasCredential: true,
        },
        initial: {
          version: 2,
          id: 'resource',
          revision: 1,
          apiConnectionId: 'api',
          model: 'reader',
          label: 'Local',
          capabilities: { contextTokens: tokens, structuredText: true },
          maxOutputTokens: 8192,
          enabled: true,
          verification: 'UNTESTED',
        },
        onSave: vi.fn(),
        onCancel: vi.fn(),
      }),
    );
    for (const html of [old, resource]) {
      expect(html).toContain('aria-label="上下文窗口"');
      expect(html).toContain('<option value="' + selected + '" selected=""');
      expect(html).toContain('value="' + tokens + '"');
      expect(html.indexOf('上下文窗口')).toBeLessThan(html.indexOf('模型参数'));
      expect(html).toContain('服务商支持的窗口');
    }
    expect(resource).toContain('输出 token 上限');
    expect(resource).toContain('value="8192"');
  });

  it('keeps legacy connection defaults and run-specific allowances separate across revisions', () => {
    const initial = {
      connectionId: connection.id,
      connectionRevision: connection.revision,
      budgetMicroUsd: 100,
      maxOutputTokens: 4096,
      priceProfile: connectionCallProfile({ ...connection, contextTokens: 65536 }, 4096),
    };
    expect(connectionCallProfile(connection, 4096).inputTokenCeiling).toBe(262_144);
    expect(connectionCallProfile(connection, 4096, initial).inputTokenCeiling).toBe(65_536);
    expect(
      connectionCallProfile({ ...connection, revision: 4 }, 4096, initial).inputTokenCeiling,
    ).toBe(262_144);
    expect(
      connectionCallProfile({ ...connection, contextTokens: 1_000_000 }, 8192, initial),
    ).toMatchObject({
      inputTokenCeiling: 1_000_000,
      outputTokenCeiling: 8192,
    });
    setInterfaceLanguage('en-US');
    const html = renderToStaticMarkup(
      createElement(ConnectionEditor, { initial: connection, onSaved: vi.fn() }),
    );
    expect(html).toContain('Context window');
    expect(html).toContain('value="262144"');
    expect(html).toContain('per-request output limit');
  });
});
