import type { Store } from '../../storage/src/index.js';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import { DesktopReadInputSchema, type DesktopReadPage } from '../../contracts/src/desktop-read.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { ConversationRecord, RunPresetVersion } from '../../contracts/src/navigation.js';
import { ScheduledNoticeSchema } from '../../contracts/src/scheduled-task.js';
import { DesktopConfigurationReader } from './desktop-configuration.js';
import { conversationRecord, desktopConversations } from './desktop-conversations.js';
import { conversationForTask, readConversationOrganization } from './session-records.js';

interface DesktopReadPorts {
  view(taskId: string): TaskView;
  preset(input: { presetId: string; revision: number }): RunPresetVersion;
}

function selectedConversation(
  store: Store,
  task: Task | null | undefined,
): ConversationRecord | null {
  if (
    !task ||
    store.getRecord<{ taskId: string }>('user-root', task.id)?.taskId !== task.id ||
    store.getRecord('subagent-child', task.id)
  )
    return null;
  return conversationForTask(task, readConversationOrganization(store, task.id));
}
function completionPage(store: Store, afterEvent: number | undefined) {
  const maximum = (
    store.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get() as { seq: number }
  ).seq;
  const rows =
    afterEvent === undefined
      ? []
      : (store.db
          .prepare(
            `
    SELECT e.seq, e.task_id AS taskId, json_extract(t.json,'$.title') AS title,
      CASE WHEN e.type='ScheduledNotice' THEN e.json ELSE NULL END AS notice
    FROM events e LEFT JOIN records t ON t.kind='task' AND t.id=e.task_id
    WHERE e.seq>? AND (e.type='ScheduledNotice' OR
      (e.type IN ('TaskAccepted','HumanReviewRecorded') AND json_extract(t.json,'$.status')='ACCEPTED'))
    ORDER BY e.seq LIMIT 50`,
          )
          .all(afterEvent) as Array<{
          seq: number;
          taskId: string;
          title: string;
          notice: string | null;
        }>);
  const scheduledNotices = rows.flatMap(({ notice }) =>
    notice ? [ScheduledNoticeSchema.parse(JSON.parse(notice))] : [],
  );
  const eventCursor = rows.length === 50 ? rows.at(-1)!.seq : maximum;
  return {
    eventCursor,
    completions: rows.flatMap(({ taskId, title, notice }) => (notice ? [] : [{ taskId, title }])),
    ...(scheduledNotices.length ? { scheduledNotices } : {}),
    ...(eventCursor < maximum ? { hasMoreEvents: true as const } : {}),
  };
}

/** Actor lifetime. Read projections never grant execution or replace authoritative task records. */
export class DesktopReadModel {
  private readonly configuration: DesktopConfigurationReader;
  constructor(
    private readonly store: Store,
    private readonly ports: DesktopReadPorts,
  ) {
    this.configuration = new DesktopConfigurationReader(store, ports.preset);
  }
  read(raw: unknown): DesktopReadPage {
    const input = DesktopReadInputSchema.parse(raw);
    return this.store.db.transaction(() => this.page(input)).deferred();
  }
  private page(input: ReturnType<typeof DesktopReadInputSchema.parse>): DesktopReadPage {
    const conversations = desktopConversations(this.store, input);
    const configuration = this.configuration.read(input.knownConfigurationHash);
    const task = input.taskId ? this.store.getRecord<Task>('task', input.taskId) : null;
    const selected = task?.id === input.taskId ? task : null;
    const page: DesktopReadPage = {
      configurationHash: configuration.hash,
      navigation: {
        conversations: conversations.rows.map(conversationRecord),
        ...(configuration.value ?? { projects: null, presets: null, preferences: null }),
      },
      selectedConversation: selectedConversation(this.store, selected),
      view: selected ? this.ports.view(selected.id) : null,
      taskStatuses: Object.fromEntries(conversations.rows.map((row) => [row.id, row.status])),
      total: conversations.total,
      nextCursor: conversations.nextCursor
        ? {
            catalogHash: conversations.nextCursor.catalogHash,
            offset: conversations.nextCursor.offset,
          }
        : null,
      seekCursor: conversations.nextCursor,
      ...completionPage(this.store, input.afterEvent),
    };
    if (Buffer.byteLength(canonicalJson(page)) > 2 * 1024 * 1024)
      throw new HoraeError(
        'DESKTOP_READ_TOO_LARGE',
        'The desktop read exceeds its response limit.',
      );
    return page;
  }
}

/** Stateless compatibility entry point; long-lived actors should own one DesktopReadModel. */
export function readDesktopPage(
  store: Store,
  ports: DesktopReadPorts,
  raw: unknown,
): DesktopReadPage {
  return new DesktopReadModel(store, ports).read(raw);
}
