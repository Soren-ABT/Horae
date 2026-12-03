import type {
  UserMessageSearchHit,
  UserMessageSearchSource,
  UserMessageSearchSourceView,
} from '../../../../packages/contracts/src/message-search.js';
import type { UserReasoningView } from '../../../../packages/contracts/src/reasoning-assist.js';

/** Local navigation, never an execution, permission or human-review receipt. */
export interface MessageSearchNavigation {
  id: string;
  hit: UserMessageSearchHit;
  view: UserMessageSearchSourceView;
  returnFocus: HTMLElement | null;
}
export type TranscriptLocation = {
  id: string;
  rootText?: string;
} & (ReportAnswerOrigin | { source: UserMessageSearchSource; reportWorkUnitId?: undefined });
export interface ReportAnswerOrigin {
  source: Extract<UserMessageSearchSource, { kind: 'MESSAGE' }>;
  reportWorkUnitId: string;
  reportArtifactHash: string;
}
export function locatedTranscriptMessage(
  item: { id: string; taskId: string; sequence: number; artifactHash: string } | undefined,
  source: UserMessageSearchSource | undefined,
) {
  return (
    !!item &&
    source?.kind === 'MESSAGE' &&
    source.taskId === item.taskId &&
    source.messageId === item.id &&
    source.sequence === item.sequence &&
    source.artifactHash === item.artifactHash
  );
}
export function reportReturnState(
  detail: UserReasoningView | null,
  report: ReportAnswerOrigin | null,
) {
  if (!report) return null;
  if (
    detail?.unit.workUnitId !== report.reportWorkUnitId ||
    detail.unit.taskId !== report.source.taskId
  )
    return 'opening';
  return detail.unit.dialogue?.reportArtifactHash === report.reportArtifactHash &&
    detail.deliveredAnswer &&
    sameMessageSearchSource(detail.deliveredAnswer, report.source)
    ? 'ready'
    : 'unavailable';
}
export function sameMessageSearchSource(
  a: UserMessageSearchSource,
  b: UserMessageSearchSource,
): boolean {
  return (
    a.kind === b.kind &&
    a.taskId === b.taskId &&
    (a.kind === 'ROOT_GOAL' && b.kind === 'ROOT_GOAL'
      ? a.contentHash === b.contentHash
      : a.kind === 'MESSAGE' &&
        b.kind === 'MESSAGE' &&
        a.messageId === b.messageId &&
        a.sequence === b.sequence &&
        a.artifactHash === b.artifactHash)
  );
}
export function messageSearchTarget(
  container: HTMLElement | null,
  source: UserMessageSearchSource,
): HTMLElement | null {
  if (!container) return null;
  return (
    Array.from(container.querySelectorAll<HTMLElement>('[data-message-id],[data-root-goal]')).find(
      (element) =>
        source.kind === 'ROOT_GOAL'
          ? element.dataset.rootGoal === source.taskId
          : element.dataset.messageId === source.messageId &&
            element.dataset.messageSequence === String(source.sequence) &&
            element.dataset.messageHash === source.artifactHash,
    ) ?? null
  );
}
