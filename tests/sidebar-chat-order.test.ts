import { describe, expect, it } from 'vitest';
import {
  moveSidebarChat,
  parseSidebarChatOrder,
  rememberSidebarChats,
  sidebarChatOrderView,
} from '../apps/desktop/src/renderer/sidebar-chat-order.js';

const chat = (
  taskId: string,
  day: number,
  projectId: string | null = null,
  pinned = false,
  archived = false,
) => ({
  taskId,
  updatedAt: new Date(Date.UTC(2026, 11, day)).toISOString(),
  projectId,
  pinned,
  archived,
});
const initial = () => ({ ...parseSidebarChatOrder(null), sort: 'manual' as const });
const ids = (rows: { taskId: string }[]) => rows.map((row) => row.taskId);

describe('device-local sidebar chat order', () => {
  it('sorts by real instants including offset timestamps and does not change incoming records', () => {
    const rows = [
      { ...chat('early', 4), updatedAt: '2026-12-04T01:00:00+08:00' },
      { ...chat('later', 3), updatedAt: '2026-12-03T23:00:00Z' },
    ];
    expect(
      ids(sidebarChatOrderView(rows, parseSidebarChatOrder(null)).orderedConversations),
    ).toEqual(['later', 'early']);
    expect(ids(rows)).toEqual(['early', 'later']);
  });

  it('moves within a group, retains ordering after reloading, and restores real recency on demand', () => {
    const rows = [chat('a', 4), chat('project', 3, 'x'), chat('b', 2), chat('c', 1)];
    const view = sidebarChatOrderView(rows, initial());
    const manual = moveSidebarChat(initial(), view, 'c', 'a');
    const reloaded = parseSidebarChatOrder(JSON.stringify(manual));
    expect(ids(sidebarChatOrderView(rows, reloaded).orderedConversations)).toEqual([
      'c',
      'project',
      'a',
      'b',
    ]);
    const after = moveSidebarChat(reloaded, sidebarChatOrderView(rows, reloaded), 'c', 'a', true);
    expect(ids(sidebarChatOrderView(rows, after).orderedConversations)).toEqual([
      'a',
      'project',
      'c',
      'b',
    ]);
    expect(
      ids(sidebarChatOrderView(rows, { ...after, sort: 'updated' }).orderedConversations),
    ).toEqual(['a', 'project', 'b', 'c']);
  });

  it('keeps manual order when a newer chat appears, an entry is updated, or only another page is loaded', () => {
    const original = [chat('a', 9), chat('b', 7), chat('c', 1)];
    const order = moveSidebarChat(initial(), sidebarChatOrderView(original, initial()), 'c', 'a');
    const page = [chat('d', 10), chat('c', 1)];
    const remembered = rememberSidebarChats(order, sidebarChatOrderView(page, order).groups);
    const reloaded = parseSidebarChatOrder(JSON.stringify(remembered));
    const fetched = [chat('b', 12), chat('a', 9), ...page];
    expect(ids(sidebarChatOrderView(fetched, reloaded).orderedConversations)).toEqual([
      'c',
      'a',
      'b',
      'd',
    ]);
  });

  it('restricts each move by archive, pin and project group, even for stale or unknown drag targets', () => {
    const rows = [
      chat('loose', 9),
      chat('p1', 8, 'p'),
      chat('p2', 7, 'q'),
      chat('pinP', 6, 'p', true),
      chat('pinQ', 5, 'q', true),
      chat('archived', 4, 'p', true, true),
    ];
    const order = initial();
    const view = sidebarChatOrderView(rows, order);
    for (const pair of [
      ['loose', 'p1'],
      ['p1', 'p2'],
      ['p1', 'pinP'],
      ['pinP', 'archived'],
      ['missing', 'pinP'],
      ['loose', 'loose'],
    ] as const) {
      expect(moveSidebarChat(order, view, ...pair)).toBe(order);
    }
    const moved = moveSidebarChat(order, view, 'pinQ', 'pinP');
    expect(moved.groups['active:pinned']).toEqual(['pinQ', 'pinP']);
    const updated = { ...moved, sort: 'updated' as const };
    expect(moveSidebarChat(updated, sidebarChatOrderView(rows, updated), 'pinQ', 'pinP')).toBe(
      updated,
    );
  });

  it('falls back from unreadable preferences and ignores malformed groups or duplicate IDs', () => {
    expect(parseSidebarChatOrder('bad json')).toEqual({ sort: 'updated', groups: {} });
    expect(
      parseSidebarChatOrder(
        JSON.stringify({
          sort: 'manual',
          groups: { 'active:unfiled': ['a', 2, 'a', 'b'], __other: [] },
        }),
      ),
    ).toEqual({ sort: 'manual', groups: { 'active:unfiled': ['a', 'b'] } });
  });
});
