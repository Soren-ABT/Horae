import { z } from 'zod';
import { HoraeError, IdentifierSchema } from '../../contracts/src/index.js';
import type {
  RunEvent,
  SessionInfo,
  SessionRun,
  SessionRunResult,
} from '../../contracts/src/session-api.js';
import type {
  UserRunRecord,
  UserTaskState,
  UserToolRequest,
  UserTurnRecord,
} from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { TaskForkRecord } from '../../contracts/src/task-branch.js';
import { GoalChangedSchema } from '../../contracts/src/session-goal.js';
import { SessionTitleSchema } from '../../contracts/src/protocol-primitives.js';
import { conversationsTitled } from '../../storage/src/navigation-query-revision.js';
import type { SubagentRecord } from '../../contracts/src/subagent.js';
import { readSessionTiming } from './session-run-timing.js';
import { runMessage } from './session-run-message.js';
import { findUserSession, readConversationOrganization } from './session-records.js';
import { findTaskRun, settledUserRunOutcome } from './task-run-record.js';

import { HistoricalToolOutcome } from './historical-tool-outcome.js';
type Records = Pick<Store, 'db' | 'getRecord'>;
type Artifacts = Pick<ArtifactStore, 'readRange'>;
const sessionRef = z.strictObject({ taskId: IdentifierSchema });
const sessionLookup = z.union([sessionRef, z.strictObject({ title: SessionTitleSchema })]);
const runRef = sessionRef.extend({ runId: IdentifierSchema });
const cursor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const eventPageInput = runRef.extend({ after: cursor });
const eventTypes = [
  'UserRunAuthorized',
  'UserRunResumed',
  'UserProposalRecorded',
  'UserToolReleased',
  'UserKnowledgeToolReleased',
  'UserKnowledgeToolSettled',
  'UserToolDenied',
  'SubagentStarted',
  'SubagentDenied',
  'SubagentSettled',
  'UserToolResultRecorded',
  'UserLocalToolSettled',
  'UserResearchToolSettled',
  'UserToolApprovalRequired',
  'SessionGoalChanged',
] as const;
type EventRow = {
  seq: number;
  type: (typeof eventTypes)[number];
  json: string;
  created_at: number;
};
const PAGE_SIZE = 16;

function requiredRun(store: Records, taskId: string, runId: string): UserRunRecord {
  const run = findTaskRun(store, taskId, runId);
  if (!run || !findUserSession(store, taskId))
    throw new HoraeError('RUN_NOT_FOUND', 'The run is unavailable in this session.');
  return run;
}

function stepStillRunning(store: Records, run: UserRunRecord): boolean {
  return !!store.db
    .prepare(
      `SELECT 1 FROM records AS turn INDEXED BY records_user_turn_run
       WHERE turn.kind='user-turn' AND json_extract(turn.json,'$.taskId')=?
       AND json_extract(turn.json,'$.runId')=?
       AND json_extract(turn.json,'$.id')=turn.id
       AND EXISTS (
         SELECT 1 FROM records AS tool WHERE tool.kind='user-tool-request'
         AND json_extract(tool.json,'$.id')=tool.id
         AND json_extract(tool.json,'$.taskId')=json_extract(turn.json,'$.taskId')
         AND json_extract(tool.json,'$.sourceTurnId')=turn.id
         AND json_extract(tool.json,'$.state') IN ('QUEUED','DISPATCHED')
       ) LIMIT 1`,
    )
    .get(run.taskId, run.id);
}

function publicRun(store: Records, run: UserRunRecord, current: boolean): SessionRun {
  const reason = run.reason;
  let outcome: SessionRun['outcome'] = settledUserRunOutcome(run) ?? 'FAILED';
  if (current && (reason === 'WAITING_APPROVAL' || reason === 'APPROVAL_REQUIRED'))
    outcome = 'WAITING_APPROVAL';
  else if (
    current &&
    (run.state === 'ACTIVE' ||
      run.state === 'PAUSING' ||
      (reason === 'STEP_LIMIT' && stepStillRunning(store, run)))
  )
    outcome = 'RUNNING';
  else if (run.state === 'PAUSED') outcome = 'PAUSED';
  return {
    id: run.id,
    outcome,
    reason,
    maxSteps: run.maxSteps,
    stepsAllocated: run.stepsAllocated,
  };
}

function currentRun(store: Records, taskId: string): string | null {
  return store.getRecord<UserTaskState>('user-state', taskId)?.runId ?? null;
}

export function readSessionInfo(
  store: Records,
  artifacts: Artifacts,
  raw: unknown,
): SessionInfo | null {
  const ref = sessionLookup.parse(raw);
  return store.db.transaction(() => sessionInfo(store, artifacts, ref)).deferred();
}
function sessionInfo(
  store: Records,
  artifacts: Artifacts,
  ref: z.infer<typeof sessionLookup>,
): SessionInfo | null {
  const matches = 'title' in ref ? conversationsTitled(store.db, ref.title) : [];
  if (matches.length > 1)
    throw new HoraeError(
      'AMBIGUOUS_SESSION_NAME',
      'Several conversations have this title. Choose a session ID.',
    );
  const taskId = 'taskId' in ref ? ref.taskId : matches[0]?.task_id;
  if (!taskId) return null;
  const session = findUserSession(store, taskId);
  if (!session) return null;
  const { task, root } = session;
  const runId = currentRun(store, taskId);
  const fork = store.getRecord<TaskForkRecord>('task-fork', taskId);
  const organization = readConversationOrganization(store, taskId);
  return {
    id: taskId,
    title: organization?.title ?? task.title,
    organizationRevision: organization?.revision ?? 1,
    goal: root.goal,
    mode: task.mode,
    revision: task.revision,
    ...(fork && {
      forkedFrom: {
        sessionId: fork.parentTaskId,
        revision: fork.parentRevision,
        throughSequence: fork.throughSequence,
      },
    }),
    fence: {
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      ownerEpoch: task.ownerEpoch,
      runId,
    },
    run: runId
      ? publicRun(
          store,
          new HistoricalToolOutcome(store, artifacts, taskId).run(
            requiredRun(store, taskId, runId),
          ),
          true,
        )
      : null,
  };
}

export function readSessionRunResult(
  store: Records,
  artifacts: Artifacts,
  raw: unknown,
): SessionRunResult {
  const { taskId, runId } = runRef.parse(raw);
  const history = new HistoricalToolOutcome(store, artifacts, taskId);
  const run = history.run(requiredRun(store, taskId, runId));
  return {
    run: publicRun(store, run, currentRun(store, taskId) === runId),
    timing: readSessionTiming(store, run),
    lastMessage: runMessage(store, artifacts, history, run, 262_144),
  };
}

function projectEvent(
  store: Records,
  artifacts: Artifacts,
  history: HistoricalToolOutcome,
  run: UserRunRecord,
  row: EventRow,
): RunEvent | null {
  const payload = JSON.parse(row.json) as Record<string, unknown>;
  const detail = (payload.detail ?? payload) as Record<string, unknown>;
  const stamp = { sequence: row.seq, at: row.created_at };
  if (row.type === 'SessionGoalChanged') {
    const goal = GoalChangedSchema.parse(detail);
    return goal.runId === run.id ? { ...stamp, type: 'goal.changed', goal } : null;
  }
  if (row.type === 'UserRunAuthorized' || row.type === 'UserRunResumed') {
    return detail.runId === run.id
      ? {
          ...stamp,
          type: row.type === 'UserRunAuthorized' ? 'run.started' : 'run.resumed',
          runId: run.id,
        }
      : null;
  }
  if (row.type === 'UserProposalRecorded') {
    const message = runMessage(store, artifacts, history, run, 8192, detail);
    return message ? { ...stamp, type: 'message', message } : null;
  }
  let requestId = detail.requestId;
  if (row.type === 'SubagentSettled' || row.type === 'SubagentStarted') {
    if (typeof detail.subagentId !== 'string') return null;
    const child = store.getRecord<SubagentRecord>('subagent', detail.subagentId);
    if (
      child?.id !== detail.subagentId ||
      child.taskId !== run.taskId ||
      (row.type === 'SubagentStarted' && child.toolRequestId !== requestId)
    )
      return null;
    requestId = child.toolRequestId;
  }
  if (typeof requestId !== 'string') return null;
  const toolId = requestId;
  const tool = store.getRecord<UserToolRequest>('user-tool-request', toolId);
  if (tool?.id !== toolId || tool.taskId !== run.taskId) return null;
  const turn = store.getRecord<UserTurnRecord>('user-turn', tool.sourceTurnId);
  if (turn?.id !== tool.sourceTurnId || turn.taskId !== run.taskId || turn.runId !== run.id)
    return null;
  if (row.type === 'UserToolApprovalRequired')
    return typeof detail.approvalId === 'string'
      ? { ...stamp, type: 'approval.requested', toolId, approvalId: detail.approvalId }
      : null;
  if (row.type === 'UserToolReleased' || row.type === 'UserKnowledgeToolReleased')
    return typeof detail.name === 'string'
      ? { ...stamp, type: 'tool.started', toolId, name: detail.name }
      : null;
  if (row.type === 'UserToolDenied' || row.type === 'SubagentDenied')
    return { ...stamp, type: 'tool.finished', toolId, status: 'DENIED' };
  if (row.type === 'SubagentStarted' || row.type === 'SubagentSettled') {
    if (tool.call.name !== 'agent.delegate') return null;
    if (row.type === 'SubagentStarted')
      return { ...stamp, type: 'tool.started', toolId, name: tool.call.name };
    return typeof detail.state === 'string'
      ? { ...stamp, type: 'tool.finished', toolId, status: detail.state }
      : null;
  }
  if (detail.historical === true || detail.current === false)
    return { ...stamp, type: 'tool.finished', toolId, status: 'STALE' };
  const status = detail.status ?? detail.resultStatus;
  return typeof status === 'string' ? { ...stamp, type: 'tool.finished', toolId, status } : null;
}

/** One actor read establishes that the event page and run outcome describe the same committed state. */
export function readSessionRunEvents(store: Records, artifacts: Artifacts, raw: unknown) {
  const { taskId, runId, after } = eventPageInput.parse(raw);
  const history = new HistoricalToolOutcome(store, artifacts, taskId);
  const run = history.run(requiredRun(store, taskId, runId));
  const rows = store.db
    .prepare(
      `SELECT seq,type,json,created_at FROM events WHERE task_id=? AND seq>?
       AND type IN (${eventTypes.map(() => '?').join(',')}) ORDER BY seq LIMIT ?`,
    )
    .all(taskId, after, ...eventTypes, PAGE_SIZE + 1) as EventRow[];
  const page = rows.slice(0, PAGE_SIZE);
  return {
    events: page.flatMap((row) => {
      const event = projectEvent(store, artifacts, history, run, row);
      return event ? [event] : [];
    }),
    cursor: page.at(-1)?.seq ?? after,
    hasMore: rows.length > PAGE_SIZE,
    run: publicRun(store, run, currentRun(store, taskId) === runId),
  };
}
