import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  SearchQueryDriver,
  type SearchReadPorts,
} from '../apps/desktop/src/renderer/search-query-driver.js';
import { SearchMessageGroup } from '../apps/desktop/src/renderer/search-message-group.js';
import {
  emptyGroups,
  emptyMessages,
  type MetadataState,
  type MessageState,
  type SearchQueryContext,
  type SearchPaletteProps,
} from '../apps/desktop/src/renderer/search-palette-types.js';

const hash = 'c'.repeat(64);
function messagePage(overrides: Record<string, unknown> = {}) {
  return {
    taskId: 'task-a',
    query: 'needle',
    role: 'all',
    history: 'all',
    items: [],
    searchScope: 'registered-root-goal-and-public-message-bodies',
    catalogHash: hash,
    nextCursor: 'frozen-cursor',
    complete: false,
    total: null,
    maxSequence: 2,
    matchedSoFar: 0,
    scannedSources: 1,
    totalSources: 3,
    scannedBytes: 20,
    snapshot: { inputVersion: 1, contractVersion: 1, authorizationVersion: 1, ownerEpoch: 1 },
    ...overrides,
  };
}
function fixture() {
  let state: MetadataState = { key: 'scan', groups: emptyGroups() };
  let messages: MessageState = { key: 'scan', group: emptyMessages() };
  const callbacks = {
    current: {
      onConversation: vi.fn(),
      onProject: vi.fn(),
      onKnowledge: vi.fn(),
      onFile: vi.fn(),
      onMessage: vi.fn(),
    } as unknown as SearchPaletteProps,
  };
  const ports: SearchReadPorts = {
    closed: { current: false },
    generation: { current: 1 },
    currentKey: { current: 'scan' },
    serials: { current: { conversations: 0, projects: 0, knowledge: 0, files: 0, messages: 0 } },
    inFlight: { current: new Set() },
    callbacks,
    messageStateRef: { current: messages },
    setState: (update) => {
      state = typeof update === 'function' ? update(state) : update;
    },
    setMessageState: (update) => {
      messages = typeof update === 'function' ? update(messages) : update;
      ports.messageStateRef.current = messages;
    },
  };
  const context: SearchQueryContext = {
    requestKey: 'scan',
    search: 'needle',
    category: 'all',
    scope: { kind: 'PROJECT', projectId: 'project-a', revisionHash: 'a'.repeat(64) } as never,
    fileScopeStatus: 'ready',
    messageTaskId: 'task-a',
    role: 'all',
    history: 'all',
  };
  const api = {
    queryNavigationIndex: vi.fn(async (input: { realm: string }) => ({
      realm: input.realm,
      items: [],
      total: 0,
      nextCursor: null,
      catalogHash: hash,
    })),
    queryKnowledgeLibrary: vi.fn(async () => ({
      items: [],
      total: 0,
      nextCursor: null,
      catalogHash: hash,
    })),
    queryProjectFileNames: vi.fn(async () => ({
      items: [],
      total: 0,
      nextCursor: null,
      catalogHash: hash,
    })),
    queryUserMessages: vi.fn(async () => messagePage()),
  };
  const driver = new SearchQueryDriver(ports, api as never);
  return { ports, context, api, driver, state: () => state, messages: () => messages };
}
afterEach(() => vi.useRealTimers());

describe('production search query driver', () => {
  it('keeps the 150ms debounce and starts independent metadata/message domains together', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const finish: Array<() => void> = [];
    f.api.queryNavigationIndex.mockImplementation(
      (input: { realm: string }) =>
        new Promise((resolve) => {
          finish.push(() =>
            resolve({
              realm: input.realm,
              items: [],
              total: 0,
              nextCursor: null,
              catalogHash: hash,
            }),
          );
        }),
    );
    const cancel = f.driver.start(f.context);
    await vi.advanceTimersByTimeAsync(149);
    expect(f.api.queryNavigationIndex).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.api.queryNavigationIndex).toHaveBeenCalledTimes(2);
    expect(f.api.queryKnowledgeLibrary).toHaveBeenCalledTimes(1);
    expect(f.api.queryProjectFileNames).toHaveBeenCalledTimes(1);
    expect(f.api.queryUserMessages).toHaveBeenCalledTimes(1);
    cancel();
    for (const resolve of finish) resolve();
    await Promise.resolve();
  });
  it('cancels an obsolete debounce without making any request', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const cancel = f.driver.start(f.context);
    cancel();
    await vi.advanceTimersByTimeAsync(150);
    expect(f.api.queryNavigationIndex).not.toHaveBeenCalled();
    expect(f.api.queryUserMessages).not.toHaveBeenCalled();
  });
  it('passes the complete v2 next cursor back and keeps the original callback contract', async () => {
    const f = fixture();
    const cursor = { catalogHash: hash, offset: 1, version: 2 as const };
    f.api.queryNavigationIndex.mockImplementation(
      async (input: { realm: string }) =>
        ({
          realm: input.realm,
          items: [{ taskId: 'task-b', title: 'found', archived: false }],
          total: 2,
          nextCursor: cursor,
          catalogHash: hash,
        }) as never,
    );
    await f.driver.load(f.context, 'conversations', 1);
    const next = f.state().groups.conversations.nextCursor!;
    await f.driver.load(f.context, 'conversations', 1, next);
    expect(f.api.queryNavigationIndex).toHaveBeenNthCalledWith(2, {
      query: 'needle',
      limit: 8,
      realm: 'conversations',
      includeArchived: true,
      cursorVersion: 2,
      cursor,
    });
    expect((f.api.queryNavigationIndex.mock.calls[1]![0] as { cursor?: unknown }).cursor).toBe(
      next,
    );
    const latest = vi.fn();
    f.ports.callbacks.current.onConversation = latest;
    f.state().groups.conversations.items[0]!.invoke();
    expect(latest).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-b' }));
  });
  it('rejects a changed catalog during metadata pagination', async () => {
    const f = fixture();
    await f.driver.load(f.context, 'knowledge', 1, { catalogHash: 'd'.repeat(64), offset: 8 });
    expect(f.state().groups.knowledge.error).toContain('目录已变化');
    expect(f.state().groups.knowledge.items).toEqual([]);
  });
  it('uses only the frozen message cursor and refuses changed catalog/source identity', async () => {
    const f = fixture();
    await f.driver.loadMessages(f.context, 1);
    await f.driver.loadMessages(f.context, 1, 'unrelated-cursor');
    expect(f.api.queryUserMessages).toHaveBeenCalledTimes(1);
    await f.driver.loadMessages(f.context, 1, 'frozen-cursor');
    expect(f.api.queryUserMessages).toHaveBeenLastCalledWith({
      taskId: 'task-a',
      query: 'needle',
      role: 'all',
      history: 'all',
      limit: 8,
      cursor: 'frozen-cursor',
    });
    f.api.queryUserMessages.mockResolvedValue(messagePage({ catalogHash: 'd'.repeat(64) }));
    await f.driver.loadMessages(f.context, 1, 'frozen-cursor');
    expect(f.messages().group.error).toContain('来源已变化');
    f.api.queryUserMessages.mockResolvedValue(messagePage({ taskId: 'other-task' }));
    await f.driver.loadMessages(f.context, 1);
    expect(f.messages().group.error).toContain('来源已变化');
  });
  it.each(['success', 'failure'] as const)(
    'suppresses late %s and finally after query change/close',
    async (mode) => {
      const f = fixture();
      let finish!: () => void;
      f.api.queryUserMessages.mockImplementation(
        () =>
          new Promise((resolve, reject) => {
            finish = () =>
              mode === 'failure' ? reject(new Error('old scan')) : resolve(messagePage());
          }),
      );
      const old = f.driver.loadMessages(f.context, 1);
      const before = f.messages();
      f.ports.closed.current = true;
      f.ports.currentKey.current = 'replacement';
      finish();
      await old;
      expect(f.messages()).toBe(before);
      expect(f.ports.inFlight.current.has('messages')).toBe(true);
      await f.driver.loadMessages(f.context, 1);
      expect(f.api.queryUserMessages).toHaveBeenCalledTimes(1);
    },
  );
});

it('shows incomplete unknown-count scans and offers refresh for new messages without calling a read', () => {
  const onLoad = vi.fn();
  const html = renderToStaticMarkup(
    createElement(SearchMessageGroup, {
      messages: { ...emptyMessages(), page: messagePage() as never },
      messageTaskId: 'task-a',
      search: 'needle',
      messageNextSequence: 10,
      renderRow: () => null,
      onLoad,
    }),
  );
  expect(html).toContain('尚未完成');
  expect(html).toContain('对话已更新');
  expect(html).toContain('继续扫描当前对话');
  expect(onLoad).not.toHaveBeenCalled();
});
