import type { ConversationRecord } from '../../../../packages/contracts/src/navigation.js';

/** Visible project previews; expanding retains the same authoritative conversation list. */
export const projectPreviewCount = 5;

/** Preserve both date and manual ordering from the caller. Pinned chats have
 * their own section even when they belong to a project. */
export function chatsByProject<T extends Pick<ConversationRecord, 'projectId' | 'pinned'>>(
  ordered: readonly T[],
) {
  const groups = new Map<string, T[]>();
  for (const chat of ordered) {
    if (chat.pinned || !chat.projectId) continue;
    const group = groups.get(chat.projectId);
    if (group) group.push(chat);
    else groups.set(chat.projectId, [chat]);
  }
  return groups;
}
