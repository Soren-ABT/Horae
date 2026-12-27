import {
  ACTIVITY_LIMITS,
  ActivityEntrySchema,
  ListActivityInputSchema,
  ListActivityViewSchema,
  type ActivityEntry,
  type ActivityFile,
  type ActivityKind,
  type ListActivityView,
} from '../../contracts/src/activity.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import type { SubagentRecord } from '../../contracts/src/subagent.js';
import {
  WorkspaceRevisionSchema,
  WorkspaceToolResultSchema,
  workspaceWriteScope,
} from '../../contracts/src/workspace.js';
import { presentToolCall } from './tool-presentation.js';
import { describeChange } from './change-review-state.js';
import type { Store } from '../../storage/src/index.js';

/**
 * The executed-tool stream for one task.
 *
 * Derived, never recorded: every row is one `user-tool-request` record, so the
 * stream cannot claim something ran when no receipt exists. Two consequences:
 *
 * - A request that predates `dispatchedAt` has `durationMs: null`. Reporting 0 ms
 *   would be a measurement of nothing.
 * - The files a call touched come from the revision its *receipt* names, not from
 *   the call arguments. A call that failed changed nothing, and the row says so.
 */

export const ACTIVITY_REQUEST_KIND = 'user-tool-request';

export interface ActivityHost {
  /** Read one artifact exactly. */
  read(hash: string): Buffer;
}

/**
 * Capability name → the kind a person recognises.
 *
 * Re-exported from the shared projection so the panel and any future stream frame
 * cannot disagree about what a call was.
 */
export { activityKind } from './tool-presentation.js';

/**
 * A single edit batch can create, modify and delete at once; the row takes the
 * kind of the whole batch and the per-file statuses carry the detail.
 */
function editKind(files: readonly ActivityFile[]): ActivityKind {
  if (files.length === 0) return 'file-edit';
  if (files.every((file) => file.status === 'added')) return 'file-create';
  if (files.every((file) => file.status === 'deleted')) return 'file-delete';
  return 'file-edit';
}

function statusOf(request: UserToolRequest): Pick<ActivityEntry, 'status' | 'pendingState'> {
  switch (request.state) {
    case 'QUEUED':
    case 'DISPATCHED':
    case 'RECOVERY_REQUIRED':
      return { status: 'RUNNING', pendingState: request.state };
    case 'CANCELLED':
      return { status: 'CANCELLED' };
    case 'SUCCEEDED':
      // Older snapshot requests marked conflicts and limits as a successful dispatch.
      if (request.resultStatus && request.resultStatus !== 'OK') return { status: 'FAILED' };
      return { status: 'OK' };
    case 'FAILED':
      if (
        request.call.name === 'workspace.edit' &&
        request.attempt === 0 &&
        request.reason === 'EDIT_LOOP_STALLED'
      )
        return { status: 'DENIED' };
      if (
        request.call.name === 'workspace.read' &&
        request.attempt === 0 &&
        (request.reason === 'READ_ALREADY_VISIBLE' || request.reason === 'READ_LOOP_STALLED')
      )
        return { status: 'DENIED' };
      // The engine turns a policy refusal into a tool error, so an invalid
      // request is a decision far more often than a crash. `reason` tells the
      // reader which one it was.
      return { status: request.resultStatus === 'INVALID_REQUEST' ? 'DENIED' : 'FAILED' };
    case 'STALE':
      return { status: 'STALE' };
    default:
      return { status: 'FAILED' };
  }
}

function durationOf(request: UserToolRequest): number | null {
  if (!request.dispatchedAt || !request.settledAt) return null;
  const started = Date.parse(request.dispatchedAt);
  const ended = Date.parse(request.settledAt);
  if (Number.isNaN(started) || Number.isNaN(ended) || ended < started) return null;
  return ended - started;
}

export class ActivityAuthority {
  constructor(
    private readonly store: Store,
    private readonly host: ActivityHost,
  ) {}

  list(raw: unknown): ListActivityView {
    const input = ListActivityInputSchema.parse(raw);
    const turns = input.turnIds && new Set(input.turnIds);
    const taskRequests = this.store.recordsForTask<UserToolRequest>(
      ACTIVITY_REQUEST_KIND,
      input.taskId,
    );
    const requests = turns
      ? taskRequests.filter((request) => turns.has(request.sourceTurnId))
      : taskRequests;
    // Newest first, by dispatch time; records without one fall back to their
    // position behind the timed ones rather than sorting by a fabricated stamp.
    const ordered = [...requests].sort((left, right) => {
      const a = left.dispatchedAt ?? '';
      const b = right.dispatchedAt ?? '';
      if (a !== b) return a < b ? 1 : -1;
      return left.id < right.id ? 1 : -1;
    });
    const entries: ActivityEntry[] = [];
    const pendingCounts = { QUEUED: 0, DISPATCHED: 0, RECOVERY_REQUIRED: 0 };
    for (const [index, request] of ordered.entries()) {
      const outcome = this.outcome(request);
      if (outcome.pendingState) pendingCounts[outcome.pendingState]++;
      if (index < input.limit) {
        const entry = this.entry(request, outcome);
        if (entry) entries.push(entry);
      }
    }
    return ListActivityViewSchema.parse({
      taskId: input.taskId,
      entries,
      total: requests.length,
      running: pendingCounts.QUEUED + pendingCounts.DISPATCHED + pendingCounts.RECOVERY_REQUIRED,
      pendingCounts,
    });
  }

  private outcome(request: UserToolRequest): ReturnType<typeof statusOf> {
    if (request.call.name === 'agent.delegate' && request.attemptId) {
      const child = this.store.getRecord<SubagentRecord>('subagent', request.attemptId);
      if (child?.taskId === request.taskId && child.toolRequestId === request.id) {
        if (child.state === 'CANCELLED') return { status: 'CANCELLED' };
        if (child.state === 'FAILED' || child.state === 'ORPHANED') return { status: 'FAILED' };
        if (child.state === 'UNKNOWN')
          return { status: 'RUNNING', pendingState: 'RECOVERY_REQUIRED' };
      }
    }
    return statusOf(request);
  }

  private entry(
    request: UserToolRequest,
    outcome: ReturnType<typeof statusOf>,
  ): ActivityEntry | null {
    const presented = presentToolCall(request.call);
    const edit = request.call.name === 'workspace.edit' && outcome.status === 'OK';
    const effect = edit ? this.editEffect(request) : null;
    const files = effect?.files ?? [];
    const kind = request.call.name === 'workspace.edit' ? editKind(files) : presented.kind;
    const parsed = ActivityEntrySchema.safeParse({
      id: request.id,
      taskId: request.taskId,
      turnId: request.sourceTurnId || null,
      tool: presented.tool,
      kind,
      target: presented.target,
      ...outcome,
      ...(edit && !effect && { status: 'UNCONFIRMED' }),
      ...(effect && { writeScope: effect.writeScope }),
      startedAt: request.dispatchedAt ?? null,
      endedAt: request.settledAt ?? null,
      durationMs: durationOf(request),
      files,
      reason: request.reason ?? (outcome.status === 'FAILED' ? request.resultStatus : null),
    });
    // A record that cannot be described is left out rather than published with a
    // guessed field: a wrong row is worse than a missing one on an audit surface.
    return parsed.success ? parsed.data : null;
  }

  /**
   * The files a *successful* edit produced.
   *
   * Read from the receipt's `nextRevisionHash`, so a forged or failed request
   * contributes no files at all. Any read failure is a missing row, not a crash:
   * the panel is a summary of work that already happened.
   */
  private editEffect(
    request: UserToolRequest,
  ): { files: ActivityFile[]; writeScope: ActivityEntry['writeScope'] } | null {
    if (
      !request.resultArtifactHash ||
      !request.receiptArtifactHash ||
      request.resultStatus !== 'OK'
    )
      return null;
    try {
      const result = WorkspaceToolResultSchema.parse(
        JSON.parse(this.host.read(request.resultArtifactHash).toString('utf8')),
      );
      if (result.status !== 'OK' || result.payload.kind !== 'edit') return null;
      const revision = WorkspaceRevisionSchema.parse(
        JSON.parse(this.host.read(result.payload.nextRevisionHash).toString('utf8')),
      );
      const files = revision.changes
        .slice(0, ACTIVITY_LIMITS.files)
        .map((change) => describeChange((hash) => this.host.read(hash), change))
        .map((file) => ({
          path: file.path,
          status: file.status,
          added: file.added,
          removed: file.removed,
          lines: file.lines,
        }));
      return { files, writeScope: workspaceWriteScope(revision) };
    } catch {
      return null;
    }
  }
}
