import { useEffect, useMemo, useState } from 'react';
import type { ConversationRecord } from '../../../../packages/contracts/src/navigation.js';

export type SidebarChatSort = 'updated' | 'manual';
export type SidebarMoveDirection = 'up' | 'down';
type SidebarChat = Pick<
  ConversationRecord,
  'taskId' | 'projectId' | 'pinned' | 'archived' | 'updatedAt'
>;
type Order = { sort: SidebarChatSort; groups: Record<string, string[]> };

const STORAGE_KEY = 'horae.sidebar-chat-order.v1';
const DEFAULT: Order = { sort: 'updated', groups: {} };

export function parseSidebarChatOrder(raw: string | null): Order {
  try {
    const data = JSON.parse(raw ?? 'null');
    if (!data || !['manual', 'updated'].includes(data.sort)) return DEFAULT;
    const groups: Record<string, string[]> = {};
    for (const [key, ids] of Object.entries(data.groups ?? {})) {
      if (/^(active|archived):(pinned|unfiled|project:.+)$/.test(key) && Array.isArray(ids)) {
        groups[key] = [
          ...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0)),
        ];
      }
    }
    return { sort: data.sort, groups };
  } catch {
    return DEFAULT;
  }
}

function readPreference() {
  try {
    return parseSidebarChatOrder(localStorage.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT;
  }
}

function groupKey(chat: SidebarChat) {
  const scope = chat.archived ? 'archived:' : 'active:';
  return (
    scope + (chat.pinned ? 'pinned' : chat.projectId ? 'project:' + chat.projectId : 'unfiled')
  );
}

export function sidebarChatOrderView<T extends SidebarChat>(
  conversations: readonly T[],
  state: Order,
) {
  const byDate = [...conversations].sort(
    (a, b) =>
      (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
      a.taskId.localeCompare(b.taskId),
  );
  const groups = new Map<string, T[]>();
  for (const chat of byDate) {
    const key = groupKey(chat);
    const siblings = groups.get(key);
    if (siblings) siblings.push(chat);
    else groups.set(key, [chat]);
  }
  const byId = new Map<string, { group: string; index: number; siblings: T[] }>();
  for (const [group, siblings] of groups) {
    if (state.sort === 'manual') {
      const ranks = new Map(state.groups[group]?.map((id, index) => [id, index]));
      siblings.sort(
        (a, b) => (ranks.get(a.taskId) ?? ranks.size) - (ranks.get(b.taskId) ?? ranks.size),
      );
    }
    siblings.forEach((chat, index) => byId.set(chat.taskId, { group, index, siblings }));
  }
  // Keep the positions of other groups even when a caller displays a flat list.
  const offsets = new Map<string, number>();
  const orderedConversations =
    state.sort === 'updated'
      ? byDate
      : byDate.map((chat) => {
          const key = groupKey(chat),
            offset = offsets.get(key) ?? 0;
          offsets.set(key, offset + 1);
          return groups.get(key)![offset]!;
        });
  return { orderedConversations, byId, groups };
}

export function rememberSidebarChats<T extends SidebarChat>(
  state: Order,
  groups: Map<string, T[]>,
): Order {
  if (state.sort !== 'manual') return state;
  let next = state;
  for (const [key, chats] of groups) {
    const ids = state.groups[key] ?? [];
    const known = new Set(ids);
    const added = chats.map((chat) => chat.taskId).filter((id) => !known.has(id));
    if (!added.length) continue;
    if (next === state) next = { ...state, groups: { ...state.groups } };
    next.groups[key] = [...ids, ...added];
  }
  return next;
}

export function moveSidebarChat<T extends SidebarChat>(
  state: Order,
  view: ReturnType<typeof sidebarChatOrderView<T>>,
  sourceId: string,
  targetId: string,
  after = false,
): Order {
  const source = view.byId.get(sourceId),
    target = view.byId.get(targetId);
  if (
    state.sort !== 'manual' ||
    !source ||
    !target ||
    source.group !== target.group ||
    sourceId === targetId
  )
    return state;
  const remembered = rememberSidebarChats(state, view.groups);
  const ids = remembered.groups[source.group]!.filter((id) => id !== sourceId);
  ids.splice(ids.indexOf(targetId) + Number(after), 0, sourceId);
  return { ...remembered, groups: { ...remembered.groups, [source.group]: ids } };
}

export function useSidebarChatOrder<T extends SidebarChat>(conversations: readonly T[]) {
  const [state, setState] = useState(readPreference);
  const view = useMemo(() => sidebarChatOrderView(conversations, state), [conversations, state]);

  useEffect(() => {
    setState((current) => rememberSidebarChats(current, view.groups));
  }, [view.groups]);
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // The in-memory order still applies when the device store is unavailable.
    }
  }, [state]);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY || event.key === null) setState(readPreference());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  function neighbor(id: string, direction: SidebarMoveDirection) {
    const item = view.byId.get(id);
    return item?.siblings[item.index + (direction === 'up' ? -1 : 1)];
  }
  return {
    sort: state.sort,
    orderedConversations: view.orderedConversations,
    selectSort(sort: SidebarChatSort) {
      setState((current) =>
        current.sort === sort ? current : rememberSidebarChats({ ...current, sort }, view.groups),
      );
    },
    canMoveConversation(id: string, direction: SidebarMoveDirection) {
      return state.sort === 'manual' && !!neighbor(id, direction);
    },
    moveConversation(id: string, direction: SidebarMoveDirection) {
      const target = neighbor(id, direction);
      if (target)
        setState((current) =>
          moveSidebarChat(current, view, id, target.taskId, direction === 'down'),
        );
    },
    moveBefore(sourceId: string, targetId: string) {
      setState((current) => moveSidebarChat(current, view, sourceId, targetId));
    },
  };
}
