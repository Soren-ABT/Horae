import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import { McpSettings } from '../apps/desktop/src/renderer/features/settings/mcp-settings.js';
import { McpChatTarget } from '../apps/desktop/src/renderer/features/settings/mcp-permissions.js';
import type { McpChats } from '../apps/desktop/src/renderer/features/settings/mcp-controller.js';
import { SkillsSettings } from '../apps/desktop/src/renderer/features/settings/skills-settings.js';
import { defaultMcpServers } from '../packages/knowledge/src/scholarly-catalog.js';
import type { McpServerView } from '../packages/contracts/src/mcp-registry.js';

const hooks = vi.hoisted(() => ({ directory: vi.fn(), chats: vi.fn(), skills: vi.fn() }));
vi.mock('../apps/desktop/src/renderer/features/settings/mcp-controller.js', () => ({
  useMcpDirectory: hooks.directory,
  useMcpChats: hooks.chats,
}));
vi.mock('../apps/desktop/src/renderer/features/settings/skills-controller.js', () => ({
  useSkillCatalog: hooks.skills,
}));
afterEach(() => {
  setInterfaceLanguage('zh-CN');
  vi.clearAllMocks();
});

function servers(rows: McpServerView[] | null, loadFailed = false, loading = false) {
  hooks.directory.mockReturnValue({
    servers: rows,
    loading,
    loadFailed,
    pending: null,
    error: '',
    message: '',
    clear: vi.fn(),
  });
  hooks.chats.mockReturnValue({ taskId: '' });
  return renderToStaticMarkup(createElement(McpSettings, { snapshot: null }));
}

function chats(overrides: Partial<McpChats>) {
  const state: McpChats = {
    chats: new Map(),
    taskId: '',
    returnToCurrent: null,
    select: vi.fn(),
    search: vi.fn(),
    searchable: false,
    query: '',
    next: null,
    more: vi.fn(),
    loading: false,
    failed: false,
    reload: vi.fn(),
    accept: vi.fn(),
    grants: undefined,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(McpChatTarget, { chats: state, panel: null }));
}
function skills(taskId: string | null, status: 'loading' | 'failed' | 'ready') {
  hooks.skills.mockReturnValue({
    key: 'empty',
    read: { status, ...(status === 'ready' && { view: { catalog: [], activation: null } }) },
    pending: false,
    commit: vi.fn(),
    reload: vi.fn(),
    feedback: null,
    clear: vi.fn(),
  });
  return renderToStaticMarkup(
    createElement(SkillsSettings, { snapshot: null, taskId, currentTask: null }),
  );
}

describe('visible integration states without a provider or a live worker', () => {
  it('distinguishes loading, an empty registry and an unavailable registry', () => {
    const loading = servers(null, false, true);
    expect(loading).toContain('正在读取服务列表');
    expect(loading).not.toContain('尚未添加服务');
    const empty = servers([]);
    expect(empty).toContain('尚未添加服务');
    expect(empty).toContain('添加自定义 MCP');
    expect(empty).not.toContain('role="alert"');
    for (const view of [servers(null, true), servers([], true)]) {
      expect(view).toContain('未能读取服务列表');
      expect(view).toContain('重试');
      expect(view).not.toContain('尚未添加服务');
    }
  });
  it('retains the previous directory with explicit stale notice and no configuration action on failed refresh', () => {
    const rows = defaultMcpServers().map(({ credentialRef, ...server }) => ({
      ...server,
      credentialConfigured: !!credentialRef,
    }));
    const view = servers(rows, true);
    expect(view).toContain('服务列表刷新失败');
    expect(view).toContain('上次结果');
    expect(view).toContain('arXiv');
    expect(view).toContain('连接后默认用于新对话');
    expect(view).toContain('连接后默认用于 Metis');
    expect(view).toMatch(/<button[^>]*disabled[^>]*>配置<\/button>/);
    expect(view).toMatch(/<button[^>]*disabled[^>]*>连接 GitHub<\/button>/);
    expect(view).not.toMatch(/<button(?![^>]*disabled)[^>]*>配置<\/button>/);
    expect(view).not.toContain('尚未添加服务');
  });
  it('never suggests sending a message when the chat list or its grant state failed to load', () => {
    expect(chats({})).toContain('先发送一条消息');
    expect(chats({ query: 'none' })).toContain('没有匹配的对话');
    const unavailable = chats({ failed: true });
    expect(unavailable).toContain('未能读取对话列表');
    expect(unavailable).not.toContain('先发送一条消息');
    const target = { taskId: 'mine', chats: new Map([['mine', 'Current']]) };
    expect(chats({ ...target })).toContain('正在读取任务授权');
    const failed = chats({ ...target, grants: null });
    expect(failed).toContain('未能读取对话授权');
    expect(failed).toContain('重试');
    expect(failed).not.toContain('先发送一条消息');
  });
  it('keeps a first-use guide out of loading and failed skill states', () => {
    expect(skills(null, 'loading')).toContain('正在读取技能目录');
    const profile = skills(null, 'ready');
    expect(profile).toContain('暂无个人技能');
    expect(profile).toContain('skills propose ./SKILL.md');
    expect(profile).not.toContain('激活技能');
    expect(skills(null, 'failed')).toContain('未能读取个人技能');
    const unavailable = skills('mine', 'failed');
    expect(unavailable).toContain('未能读取此对话的技能目录和选择状态');
    expect(unavailable).not.toContain('如何添加技能');
    expect(unavailable).not.toContain('暂无个人技能');
    setInterfaceLanguage('en-US');
    expect(skills(null, 'ready')).toContain('How to add a skill');
    expect(skills('mine', 'failed')).toContain(
      'Could not load the skill catalog or selection for this chat.',
    );
  });
});
