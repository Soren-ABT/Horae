import type { ScheduledNotice } from '../../../../packages/contracts/src/scheduled-task.js';
import { notify } from './features/settings/notify.js';
import type { NotificationTopic } from './features/settings/preferences.js';

const messages: Record<ScheduledNotice['status'], { topic: NotificationTopic; title: string }> = {
  SUCCEEDED: { topic: 'task-complete', title: '定时任务已完成' },
  FAILED: { topic: 'errors', title: '定时任务运行失败' },
  BLOCKED: { topic: 'approval', title: '定时任务等待处理' },
  MISSED: { topic: 'errors', title: '错过定时预约' },
  NOTIFIED: { topic: 'task-complete', title: '定时提醒' },
  CANCELLED: { topic: 'task-complete', title: '定时任务已取消' },
  SKIPPED: { topic: 'task-complete', title: '定时任务已跳过' },
};

export function notifyScheduledRun(notice: ScheduledNotice) {
  const message = messages[notice.status];
  notify(message.topic, message.title, notice.title);
}
