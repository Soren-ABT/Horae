import { formatDuration, type ActivityGroup } from './features/chat/activity-format.js';
import { t } from './i18n.js';
import type { useMessagePage } from './message-page-controller.js';

type TranscriptPage = ReturnType<typeof useMessagePage>['page'];

export function activitiesForMessages(
  messages: readonly Pick<TranscriptPage['messages'][number], 'id' | 'kind' | 'role' | 'turnId'>[],
  groups: ReadonlyMap<string, ActivityGroup>,
) {
  const anchors = new Map<string, string>();
  const proposals = new Set<string>();
  for (const message of messages) {
    const { turnId, role, kind } = message;
    if (!turnId || role !== 'assistant' || kind === 'invalid' || !groups.has(turnId)) continue;
    const proposal = kind === 'tool' || kind === 'cluster' || kind === 'recall';
    if (!anchors.has(turnId) || (proposal && !proposals.has(turnId))) {
      anchors.set(turnId, message.id);
      if (proposal) proposals.add(turnId);
    }
  }
  const byMessage = new Map<string, ActivityGroup>();
  for (const [turnId, id] of anchors) byMessage.set(id, groups.get(turnId)!);
  return byMessage;
}

export function workspaceTranscriptState(
  page: TranscriptPage,
  activityGroups: ReadonlyMap<string, ActivityGroup>,
) {
  const messageActivities = activitiesForMessages(page.messages, activityGroups);
  /*
   * Turn timing comes from the pair of stamps the loop writes when it admits and
   * settles a turn. A turn without both shows nothing: printing a duration from a
   * single stamp would be a measurement of the wrong interval.
   */
  const turnTiming = new Map<string, { duration: string; clock: string }>();
  for (const turn of page.turns) {
    if (!turn.startedAt) continue;
    const start = Date.parse(turn.startedAt);
    const end = turn.settledAt ? Date.parse(turn.settledAt) : Number.NaN;
    if (Number.isNaN(start)) continue;
    const duration = Number.isNaN(end) || end < start ? null : formatDuration(end - start);
    const stamp = new Date(Number.isNaN(end) ? start : end);
    const weekday = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][
      stamp.getDay()
    ];
    const clock =
      (weekday ? t(weekday) + ' ' : '') +
      String(stamp.getHours()).padStart(2, '0') +
      ':' +
      String(stamp.getMinutes()).padStart(2, '0');
    if (duration) turnTiming.set(turn.id, { duration, clock });
  }
  const last = page.messages.at(-1);
  const lastAssistantId =
    page.messagePage.latest &&
    last?.role === 'assistant' &&
    !last.internal &&
    !['tool', 'recall', 'cluster', 'request_reasoning', 'invalid'].includes(last.kind)
      ? last.id
      : null;
  return { messageActivities, turnTiming, lastAssistantId };
}
