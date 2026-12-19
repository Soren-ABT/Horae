import { t } from '../../i18n.js';
import { useEffect, useState } from 'react';
import type { AssistantPreviewPage } from '../../../../../../packages/contracts/src/assistant-preview.js';
import type {
  UserRunRecord,
  UserTaskView,
} from '../../../../../../packages/contracts/src/user-task.js';
import { Icon } from '../../icons.js';

export function RateLimitWait({ retryAt }: { retryAt: number }) {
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
        {seconds > 0 ? t('模型服务限流，{seconds} 秒后重试', { seconds }) : t('正在重试模型请求')}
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

function useAnswerPreview(taskId: string, runId: string | undefined, active: boolean) {
  const [preview, setPreview] = useState<{
    taskId: string;
    runId: string;
    page: AssistantPreviewPage;
  } | null>(null);
  useEffect(() => {
    if (!active || !runId) return;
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
      if (!stopped) setPreview(current ? { taskId, runId, page: current } : null);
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
  }, [taskId, runId, active]);
  return preview?.taskId === taskId && preview.runId === runId ? preview.page : null;
}

function awaitingMessage(operationId: string, task: UserTaskView, run: UserRunRecord) {
  const turn = task.turns.find((item) => item.operationId === operationId);
  const latest = task.turns.findLast(
    (item) => item.runId === run.id && !item.reasoning && !item.reasoningAdvisory,
  );
  if (turn && latest && latest.ordinal > turn.ordinal) return false;
  if (
    task.messages.some(
      (message) =>
        message.operationId === operationId && message.role === 'assistant' && !message.internal,
    )
  )
    return true;
  const operation = task.view.operations.find((item) => item.id === operationId);
  if (run.state === 'STOPPED' && run.reason === 'DELIVERED')
    return !operation || operation.status === 'SUCCEEDED';
  return (
    run.state === 'ACTIVE' &&
    (!operation || operation.status === 'ADMITTED' || operation.status === 'DISPATCHED')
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
  const sameInput =
    run &&
    current.inputVersion === run.inputVersion &&
    current.contractVersion === run.contractVersion;
  const preview = useAnswerPreview(current.id, run?.id, !!sameInput && run?.state === 'ACTIVE');
  return preview &&
    run &&
    sameInput &&
    !messages.some(({ operationId }) => operationId === preview.operationId) &&
    awaitingMessage(preview.operationId, task, run)
    ? preview
    : null;
}
