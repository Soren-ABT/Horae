import { HoraeError, type Task } from '../../contracts/src/index.js';
import type { ConversationRecord } from '../../contracts/src/navigation.js';
import type { UserTaskRoot } from '../../contracts/src/user-task.js';
import type { Store } from '../../storage/src/index.js';

export function findUserSession(store: Pick<Store, 'getRecord'>, taskId: string) {
  const task = store.getRecord<Task>('task', taskId);
  const root = store.getRecord<UserTaskRoot>('user-root', taskId);
  return task?.id === taskId &&
    root?.taskId === taskId &&
    !store.getRecord('subagent-child', taskId)
    ? { task, root }
    : null;
}

export function readConversationOrganization(
  store: Pick<Store, 'getRecord'>,
  taskId: string,
  forMutation = false,
): ConversationRecord | undefined {
  const saved = store.getRecord<ConversationRecord>('navigation-conversation', taskId);
  if (!saved || saved.taskId === taskId) return saved;
  if (forMutation)
    throw new HoraeError(
      'NAVIGATION_IDENTITY_CONFLICT',
      'Conversation organization belongs to another task.',
    );
  return undefined;
}

export function requireUserSession(store: Pick<Store, 'getRecord'>, taskId: string) {
  const session = findUserSession(store, taskId);
  if (!session) throw new HoraeError('SESSION_NOT_FOUND', 'The session is unavailable.');
  return session;
}

export function conversationForTask(
  task: Pick<Task, 'id' | 'title' | 'createdAt' | 'updatedAt'>,
  saved?: ConversationRecord | null,
): ConversationRecord {
  if (saved && saved.taskId === task.id)
    return {
      ...saved,
      updatedAt: saved.updatedAt > task.updatedAt ? saved.updatedAt : task.updatedAt,
    };
  return {
    taskId: task.id,
    title: task.title,
    revision: 1,
    archived: false,
    pinned: false,
    projectId: null,
    presetId: null,
    presetRevision: null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}
