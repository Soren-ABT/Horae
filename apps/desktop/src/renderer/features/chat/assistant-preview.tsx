import { t } from '../../i18n.js';
import { useEffect, useMemo, useState } from 'react';
import {
  allowsAssistantPreview,
  type AssistantPreviewPage,
} from '../../../../../../packages/contracts/src/assistant-preview.js';
import { taskReadIdentity } from '../../task-read-identity.js';
import type {
  UserRunRecord,
  UserTaskView,
} from '../../../../../../packages/contracts/src/user-task.js';
import { Icon } from '../../icons.js';

export function RateLimitWait({ retryAt, reason }: { retryAt: number; reason?: 'overload' }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= retryAt) clearInterval(tick);
    }, 250);
    return () => clearInterval(tick);
  }, [retryAt]);
  const seconds = Math.ceil((retryAt - now) / 1000);
  return (
    <div className="flow-head flow-note" role="status" aria-live="polite">
      <Icon name="refresh" running size={17} />
      <span>
        {seconds <= 0
          ? t('正在重试模型请求')
          : reason === 'overload'
            ? t('模型服务繁忙，{seconds} 秒后重试', { seconds })
            : t('模型服务限流，{seconds} 秒后重试', { seconds })}
      </span>
    </div>
  );
}

export function ToolPreparation({ count }: { count: number }) {
  return (
    <div className="flow-head flow-note" role="status">
      <Icon name="work" running size={17} />
      <span>{count > 1 ? t('正在准备 {count} 个工具调用', { count }) : t('正在准备工具调用')}</span>
    </div>
  );
}

export function previewNeedsBaseline(
  current: AssistantPreviewPage | null,
  page: AssistantPreviewPage,
) {
  if (page.reset) return false;
  if (!current || current.operationId !== page.operationId) return true;
  if (
    page.reasoningSummaryPatch &&
    page.nextSequence > current.nextSequence &&
    (!current.reasoningSummary ||
      current.reasoningSummarySequence !== page.reasoningSummaryPatch.fromSequence)
  )
    return true;
  return (
    page.nextSequence > current.nextSequence &&
    page.fromSequence !== undefined &&
    page.fromSequence !== current.nextSequence
  );
}

export function mergeAssistantPreview(
  current: AssistantPreviewPage | null,
  page: AssistantPreviewPage,
) {
  if (previewNeedsBaseline(current, page)) return current;
  // A retired operation's clearing frame cannot clear a newer operation.
  if (
    current &&
    current.operationId !== page.operationId &&
    !page.text &&
    !page.preparingTools &&
    !page.rateLimitWait &&
    !page.reasoningSummary
  )
    return current;
  if (current && current.operationId === page.operationId) {
    if (page.nextSequence < current.nextSequence) return current;
    if (!page.reset) {
      if (page.nextSequence === current.nextSequence) return current;
      const { reasoningSummaryPatch, ...next } = page;
      page = {
        ...next,
        text: current.text + page.text,
        ...(reasoningSummaryPatch && {
          reasoningSummary: current.reasoningSummary! + reasoningSummaryPatch.text,
        }),
      };
    }
  }
  return page.text || page.preparingTools || page.rateLimitWait || page.reasoningSummary
    ? page
    : null;
}

function useAnswerPreview(taskId: string, runId: string | undefined, authority: string) {
  const source = useMemo(
    () => (runId ? { taskId, runId, authority } : null),
    [taskId, runId, authority],
  );
  const [preview, setPreview] = useState<{
    source: NonNullable<typeof source>;
    page: AssistantPreviewPage;
  } | null>(null);
  useEffect(() => {
    if (!source) return;
    const { taskId, runId } = source;
    let current: AssistantPreviewPage | null = null;
    const readerId = crypto.randomUUID();
    let stopped = false;
    let frame: number | undefined;
    let painted: (() => void) | undefined;
    let paintTimer: ReturnType<typeof setTimeout> | undefined;
    let recovery: ReturnType<typeof setTimeout> | undefined;
    let baseline = true;
    const publish = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(paintTimer);
      frame = undefined;
      if (!stopped) setPreview(current ? { source, page: current } : null);
      painted?.();
      painted = undefined;
    };
    const refresh = async () => {
      try {
        while (!stopped) {
          const cursor =
            !baseline && current
              ? {
                  operationId: current.operationId,
                  afterSequence: current.nextSequence,
                  ...(current.reasoningSummarySequence && {
                    afterReasoningSummarySequence: current.reasoningSummarySequence,
                  }),
                }
              : {};
          const page = await window.horae.readAssistantPreview({
            taskId,
            runId,
            readerId,
            includeReasoningSummary: true,
            waitMs: 8000,
            ...cursor,
          });
          if (stopped || !page) continue;
          if (previewNeedsBaseline(current, page)) {
            baseline = true;
            continue;
          }
          baseline = false;
          const next = mergeAssistantPreview(current, page);
          if (next === current) continue;
          current = next;
          if (frame === undefined) {
            frame = requestAnimationFrame(publish);
            paintTimer = setTimeout(publish, 50);
          }
          // During a burst, read the next group of summary tokens together.
          // A hidden window still flushes on the bounded paint timeout.
          if (!page.text && next?.reasoningSummarySequence)
            await new Promise<void>((resolve) => {
              painted = resolve;
            });
        }
      } catch {
        if (!stopped) recovery = setTimeout(() => void refresh(), 500);
      }
    };
    void refresh();
    return () => {
      stopped = true;
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(paintTimer);
      clearTimeout(recovery);
      painted?.();
      void window.horae
        .readAssistantPreview({ taskId, runId, readerId, release: true })
        .catch(() => {});
    };
  }, [source]);
  return preview?.source === source ? preview.page : null;
}

function awaitingMessage(operationId: string, task: UserTaskView, run: UserRunRecord) {
  const turn = task.turns.find((item) => item.operationId === operationId);
  const latest = task.turns.findLast(
    (item) => item.runId === run.id && !item.reasoning && !item.reasoningAdvisory,
  );
  if (
    turn &&
    (turn.taskId !== run.taskId ||
      turn.runId !== run.id ||
      turn.inputVersion !== run.inputVersion ||
      turn.contractVersion !== run.contractVersion ||
      (turn.status !== 'ADMITTED' && turn.status !== 'DISPATCHED') ||
      !allowsAssistantPreview(turn) ||
      (latest && latest.ordinal > turn.ordinal))
  )
    return false;
  // A history/search page can lag the live task. A committed answer on either
  // surface supersedes provisional text, even before the other page refreshes.
  if (
    task.messages.some(
      (message) =>
        message.operationId === operationId && message.role === 'assistant' && !message.internal,
    )
  )
    return false;
  const operation = task.view.operations.find((item) => item.id === operationId);
  const current = task.view.task;
  return (
    !operation ||
    (operation.taskId === current.id &&
      operation.inputVersion === current.inputVersion &&
      operation.contractVersion === current.contractVersion &&
      operation.ownerEpoch === current.ownerEpoch &&
      operation.authorizationVersion === current.authorizationVersion &&
      (operation.status === 'ADMITTED' || operation.status === 'DISPATCHED'))
  );
}

export type TranscriptEntry = UserTaskView['messages'][number] | AssistantPreviewPage;

export function transcriptEntryKey(entry: TranscriptEntry) {
  if (!('id' in entry)) return 'operation:' + entry.operationId;
  if (
    entry.role === 'assistant' &&
    entry.operationId &&
    !entry.internal &&
    !entry.reasoningWorkUnitId
  )
    return 'operation:' + entry.operationId;
  return 'message:' + entry.id;
}

export function keyedTranscriptEntries(entries: readonly TranscriptEntry[]) {
  const seen = new Set<string>();
  const shared = new Set<string>();
  const rows = entries.map((entry) => {
    const key = transcriptEntryKey(entry);
    if (seen.has(key)) shared.add(key);
    seen.add(key);
    return { entry, key };
  });
  // A preview can retain its row on commit. Historical operations can also own
  // several public messages, each of which must retain a distinct DOM identity.
  for (const row of rows) {
    if (shared.has(row.key) && 'id' in row.entry) row.key = 'message:' + row.entry.id;
  }
  return rows;
}

export function useAssistantAnswerPreview(
  task: UserTaskView,
  run: UserRunRecord | null | undefined,
  messages: ReadonlyArray<{ operationId: string | null }>,
) {
  const current = task.view.task;
  const active =
    run?.state === 'ACTIVE' &&
    current.status !== 'CANCELLED' &&
    current.status !== 'ACCEPTED' &&
    current.id === run.taskId &&
    current.inputVersion === run.inputVersion &&
    current.contractVersion === run.contractVersion;
  const preview = useAnswerPreview(
    current.id,
    active ? run.id : undefined,
    taskReadIdentity(current),
  );
  return preview &&
    active &&
    !messages.some(({ operationId }) => operationId === preview.operationId) &&
    awaitingMessage(preview.operationId, task, run)
    ? preview
    : null;
}
