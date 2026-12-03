import { useEffect, useState } from 'react';
import type { AssistantPreviewPage } from '../../../../../../packages/contracts/src/assistant-preview.js';
import type {
  UserRunRecord,
  UserTaskView,
} from '../../../../../../packages/contracts/src/user-task.js';
import { ReadCoordinator } from '../../read-coordinator.js';

function useAnswerPreview(taskId: string, runId: string | undefined, active: boolean) {
  const [preview, setPreview] = useState<{
    taskId: string;
    runId: string;
    page: AssistantPreviewPage;
  } | null>(null);
  useEffect(() => {
    if (!active || !runId) return;
    let current: AssistantPreviewPage | null = null;
    let fastUntil = 0;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const reads = new ReadCoordinator(
      () =>
        window.horae.readAssistantPreview({
          taskId,
          runId,
          ...(current
            ? { operationId: current.operationId, afterSequence: current.nextSequence }
            : {}),
        }),
      (page) => {
        if (!page) return;
        if (page.text && !page.truncated) fastUntil = performance.now() + 650;
        if (current?.operationId === page.operationId && !page.reset) {
          const { text, nextSequence, truncated } = page;
          if (!text && nextSequence === current.nextSequence && truncated === current.truncated)
            return;
          page = { ...page, text: current.text + text };
        }
        current = page.text ? page : null;
        setPreview(current ? { taskId, runId, page: current } : null);
      },
    );
    const refresh = () => {
      const started = performance.now();
      void reads
        .refresh()
        .catch(() => {})
        .finally(() => {
          if (stopped) return;
          const cadence = performance.now() < fastUntil ? 100 : 250;
          timer = setTimeout(refresh, Math.max(16, cadence - (performance.now() - started)));
        });
    };
    refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
      reads.dispose();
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

function transcriptEntryKey(entry: TranscriptEntry) {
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
