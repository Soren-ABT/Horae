import type { UserTurnRecord } from '../../contracts/src/user-task.js';

const workKinds = ['tool', 'progress', 'recall', 'cluster', 'review', 'request_reasoning'];
export const reportWorkSqlKinds = workKinds.map((kind) => `'${kind}'`).join(',');
export const withoutReportWorkUnitSql = `COALESCE(NULLIF(json_extract(turn.json,'$.dialogueReportWorkUnitId'),''),
  json_extract(turn.json,'$.legacyDialogueReportWorkUnitId'),'')=''`;

export function isReportWork(kind: string, turn: UserTurnRecord | undefined): boolean {
  return (
    !!(turn?.dialogueReportWorkUnitId || turn?.legacyDialogueReportWorkUnitId) &&
    workKinds.includes(kind)
  );
}

/** Older records did not mark report-working messages internal. Read their immutable source turn. */
export function isInternalMessage(
  message: {
    taskId: string;
    role: string;
    kind: string;
    turnId: string | null;
    operationId: string | null;
    internal?: unknown;
  },
  source: (turnId: string) => UserTurnRecord | undefined,
) {
  if (message.internal === true) return true;
  if (message.role !== 'assistant' || !message.turnId || !workKinds.includes(message.kind))
    return false;
  const turn = source(message.turnId);
  return (
    turn?.id !== message.turnId ||
    turn.taskId !== message.taskId ||
    turn.operationId !== message.operationId ||
    isReportWork(message.kind, turn)
  );
}
