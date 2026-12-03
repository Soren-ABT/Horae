import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { BrowserConnection } from '../packages/contracts/src/browser-workspace.js';
import { BrowserConnectionsSettings } from '../apps/desktop/src/renderer/features/settings/browser-connections.js';

const workspace = vi.hoisted(() => vi.fn());
vi.mock('../apps/desktop/src/renderer/use-browser-workspace.js', () => ({
  useBrowserWorkspace: workspace,
}));

const chrome: BrowserConnection = {
  source: 'chrome',
  profile: '',
  name: '',
  connected: false,
  enabled: true,
  tabs: [],
};
function render(connections: BrowserConnection[] | null, error = '') {
  workspace.mockReturnValue({ view: connections && { connections }, error, act: vi.fn() });
  return renderToStaticMarkup(createElement(BrowserConnectionsSettings));
}

it('keeps unconfigured and disabled browser connections out of the allowed list', () => {
  const html = render([
    chrome,
    { ...chrome, source: 'edge', bridgeConfigured: true, enabled: false },
  ]);
  expect(html).toContain('暂无');
  expect(html).not.toContain('<ul class="browser-allowed-connections">');
  expect(html).toContain('已停用');
  expect(html).toContain('安装 Google Chrome 扩展');
  expect(render(null, '读取失败')).toContain('无法读取');
});

it('lists an enabled browser once and reports only tabs from connected profiles', () => {
  const html = render([
    {
      ...chrome,
      profile: 'first',
      connected: true,
      tabs: [{ id: 'a', url: 'https://example.com', title: '可见', taskId: null }],
    },
    {
      ...chrome,
      profile: 'old',
      connected: false,
      tabs: [{ id: 'b', url: 'https://example.com', title: '旧标签', taskId: null }],
    },
    { ...chrome, source: 'edge', bridgeConfigured: true },
  ]);
  expect(html).toContain(
    '<ul class="browser-allowed-connections"><li>Google Chrome</li><li>Microsoft Edge</li></ul>',
  );
  expect(html).toContain('已连接 · 1 个标签');
  expect(html).toContain('等待扩展连接');
  expect(html).toContain('管理 Google Chrome 扩展');
});
