import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpTaskGrant } from '../packages/contracts/src/mcp-registry.js';
import type { SkillCard } from '../packages/contracts/src/skills.js';
import type { SkillCatalogView } from '../packages/contracts/src/desktop-skills.js';

// Mirror the existing workspace-read-lifetimes test's hook approach. This
// counts calls at the controller boundary. Native focus and layout use Electron.
type Slot = { value?: unknown; deps?: readonly unknown[]; dispose?: (() => void) | undefined };
const hooks = vi.hoisted(() => {
  const slots: Slot[] = [];
  const queue: Array<() => void> = [];
  let index = 0;
  function slot() {
    const i = index++;
    return (slots[i] ??= {});
  }
  function changed(s: Slot, deps: readonly unknown[]) {
    if (s.deps?.length === deps.length && deps.every((v, i) => Object.is(v, s.deps![i])))
      return false;
    s.deps = deps;
    return true;
  }
  function effect(setup: () => void | (() => void), deps: readonly unknown[]) {
    const item = slot();
    if (changed(item, deps))
      queue.push(() => {
        item.dispose?.();
        item.dispose = setup() ?? undefined;
      });
  }
  return {
    slot,
    changed,
    effect,
    render<T>(read: () => T) {
      index = 0;
      const state = read();
      for (const commit of queue.splice(0)) commit();
      return state;
    },
    dispose() {
      for (const item of slots.splice(0)) item.dispose?.();
      queue.length = 0;
    },
  };
});
vi.mock('react', () => ({
  useState(initial: unknown) {
    const item = hooks.slot();
    if (!('value' in item)) item.value = typeof initial === 'function' ? initial() : initial;
    return [
      item.value,
      (next: unknown) => {
        item.value = typeof next === 'function' ? next(item.value) : next;
      },
    ];
  },
  useRef(value: unknown) {
    return (hooks.slot().value ??= { current: value });
  },
  useCallback(callback: unknown, deps: readonly unknown[]) {
    const item = hooks.slot();
    if (hooks.changed(item, deps)) item.value = callback;
    return item.value;
  },
  useLayoutEffect: hooks.effect,
  useEffect: hooks.effect,
}));
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import {
  useMcpDirectory,
  useMcpChats,
} from '../apps/desktop/src/renderer/features/settings/mcp-controller.js';
import { useSkillCatalog } from '../apps/desktop/src/renderer/features/settings/skills-controller.js';
import { skillChange } from '../apps/desktop/src/renderer/features/settings/skills-catalog.js';

const card: SkillCard = {
  owner: 'BUILTIN',
  name: 'ieee-writing',
  scope: null,
  locator: 'professional/ieee-writing/SKILL.md',
  version: '1',
  description: 'Test description',
  contentHash: 'a'.repeat(64),
  sourceHash: 'b'.repeat(64),
};
const scope = { taskId: 'chat', path: null };
const catalog: SkillCatalogView = { catalog: [card], activation: null };
const grant: McpTaskGrant = {
  taskId: scope.taskId,
  serverId: 'paper',
  status: 'ACTIVE',
  grantRevision: 3,
  serverRevision: 1,
  allowedTools: ['read_skill'],
  catalogHash: 'c'.repeat(64),
};
function setup() {
  const api = {
    skillCatalog: vi.fn().mockResolvedValue(catalog),
    skillProfile: vi.fn().mockResolvedValue([]),
    activateSkill: vi.fn().mockResolvedValue({
      taskId: scope.taskId,
      requestedPath: null,
      authorizationVersion: 4,
      revision: 1,
      card,
    }),
    mcpServers: vi.fn().mockResolvedValue([]),
    mcpTaskGrants: vi.fn().mockResolvedValue([grant, { ...grant, taskId: 'other' }]),
    changeMcpGrant: vi.fn().mockResolvedValue(grant),
    queryNavigationIndex: vi.fn().mockResolvedValue({
      realm: 'conversations',
      items: [{ taskId: scope.taskId, title: 'A chat' }],
      nextCursor: null,
    }),
  };
  vi.stubGlobal('window', { horae: api });
  return api;
}
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  hooks.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setInterfaceLanguage('zh-CN');
});

describe('integration controller read frequency', () => {
  it('relabels an activation receipt across repeated renders without reloading or replaying the write', async () => {
    const api = setup();
    const render = () => hooks.render(() => useSkillCatalog({ ...scope }, 4));
    render();
    await Promise.resolve();
    const state = render();
    if (state.read.status !== 'ready') throw Error('Expected the latest catalog');
    await state.commit(skillChange(state.read.view, scope, 4, card)!);
    expect(render().feedback?.text).toContain('IEEE 论文写作');
    for (let i = 0; i < 40; i++) {
      setInterfaceLanguage(i % 2 ? 'en-US' : 'zh-CN');
      render();
    }
    expect(render().feedback?.text).toContain('Write an IEEE paper');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(api.skillCatalog).toHaveBeenCalledExactlyOnceWith(scope);
    expect(api.skillProfile).not.toHaveBeenCalled();
    expect(api.activateSkill).toHaveBeenCalledTimes(1);
  });
  it('drops a delayed response from an earlier path, then reads once when authorization changes', async () => {
    const api = setup();
    let resolveEarlier!: (view: SkillCatalogView) => void;
    const earlier = new Promise<SkillCatalogView>((resolve) => {
      resolveEarlier = resolve;
    });
    api.skillCatalog.mockReturnValueOnce(earlier);
    const render = (path: string | null, version: number) =>
      hooks.render(() => useSkillCatalog({ ...scope, path }, version));
    render(null, 4);
    render('src/index.ts', 4);
    await Promise.resolve();
    resolveEarlier({ catalog: [], activation: null });
    await Promise.resolve();
    expect(render('src/index.ts', 4).read).toMatchObject({ status: 'ready', view: catalog });
    expect(render('src/index.ts', 5).read.status).toBe('loading');
    await Promise.resolve();
    expect(render('src/index.ts', 5).read.status).toBe('ready');
    expect(api.skillCatalog).toHaveBeenCalledTimes(3);
    expect(api.activateSkill).not.toHaveBeenCalled();
  });
  it('keeps the chat index and grants cold until the access tab, without polling or re-reading on language changes', async () => {
    const api = setup();
    const render = (enabled: boolean) =>
      hooks.render(() => ({
        directory: useMcpDirectory(),
        chats: useMcpChats(enabled, null, scope.taskId),
      }));
    render(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(api.mcpServers).toHaveBeenCalledTimes(1);
    expect(api.queryNavigationIndex).not.toHaveBeenCalled();
    expect(api.mcpTaskGrants).not.toHaveBeenCalled();
    render(true);
    await vi.runOnlyPendingTimersAsync();
    render(true);
    await Promise.resolve();
    const state = render(true);
    expect(state.chats.grants).toEqual([grant]);
    const { grantRevision, status: _status, ...binding } = grant;
    await state.directory.change(
      { action: 'grant', ...binding, expectedGrantRevision: grantRevision - 1 },
      state.chats.accept,
    );
    expect(render(true).directory.message).toContain('已为此对话授权');
    for (let i = 0; i < 40; i++) {
      setInterfaceLanguage(i % 2 ? 'en-US' : 'zh-CN');
      render(true);
    }
    expect(render(true).directory.message).toContain('Tools granted to this chat');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(api.queryNavigationIndex).toHaveBeenCalledTimes(1);
    expect(api.mcpTaskGrants).toHaveBeenCalledExactlyOnceWith(scope.taskId);
    expect(api.mcpServers).toHaveBeenCalledTimes(1);
    expect(api.changeMcpGrant).toHaveBeenCalledTimes(1);
  });
  it('coalesces a burst of chat-title edits without loading grants for a guessed result', async () => {
    const api = setup();
    const render = () => hooks.render(() => useMcpChats(true, null, null));
    render();
    await vi.runOnlyPendingTimersAsync();
    for (const text of ['p', 'pr', 'pro', 'proo', 'proof']) {
      render().search(text);
      render();
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(api.queryNavigationIndex).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(180);
    expect(api.queryNavigationIndex).toHaveBeenCalledTimes(2);
    expect(api.queryNavigationIndex).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: 'proof' }),
    );
    expect(api.mcpTaskGrants).not.toHaveBeenCalled();
  });
});
