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
import { WorkspaceToolResultSchema } from '../../contracts/src/workspace.js';
import { presentToolCall } from './tool-presentation.js';
import { describeRevisionFiles } from './change-review-state.js';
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
      return { status: 'OK' };
    case 'FAILED':
      // The engine turns a policy refusal into a tool error, so an invalid
      // request is a decision far more often than a crash. `reason` tells the
      // reader which one it was.
      return { status: request.resultStatus === 'INVALID_REQUEST' ? 'DENIED' : 'FAILED' };
    case 'STALE':
      return { status: request.resultStatus === 'OK' ? 'OK' : 'CANCELLED' };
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
    const entries = ordered
      .slice(0, input.limit)
      .map((request) => this.entry(request))
      .filter((entry): entry is ActivityEntry => entry !== null);
    const pendingCounts = { QUEUED: 0, DISPATCHED: 0, RECOVERY_REQUIRED: 0 };
    for (const request of requests) {
      const { pendingState } = statusOf(request);
      if (pendingState) pendingCounts[pendingState]++;
    }
    return ListActivityViewSchema.parse({
      taskId: input.taskId,
      entries,
      total: requests.length,
      running: pendingCounts.QUEUED + pendingCounts.DISPATCHED + pendingCounts.RECOVERY_REQUIRED,
      pendingCounts,
    });
  }

  private entry(request: UserToolRequest): ActivityEntry | null {
    const presented = presentToolCall(request.call);
    const files = request.call.name === 'workspace.edit' ? this.filesOf(request) : [];
    const kind = request.call.name === 'workspace.edit' ? editKind(files) : presented.kind;
    const parsed = ActivityEntrySchema.safeParse({
      id: request.id,
      taskId: request.taskId,
      turnId: request.sourceTurnId || null,
      tool: presented.tool,
      kind,
      target: presented.target,
      ...statusOf(request),
      startedAt: request.dispatchedAt ?? null,
      endedAt: request.settledAt ?? null,
      durationMs: durationOf(request),
      files,
      reason: request.reason,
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
  private filesOf(request: UserToolRequest): ActivityFile[] {
    if (!request.resultArtifactHash) return [];
    try {
      const result = WorkspaceToolResultSchema.parse(
        JSON.parse(this.host.read(request.resultArtifactHash).toString('utf8')),
      );
      if (result.payload.kind !== 'edit') return [];
      return describeRevisionFiles((hash) => this.host.read(hash), result.payload.nextRevisionHash)
        .slice(0, ACTIVITY_LIMITS.files)
        .map((file) => ({
          path: file.path,
          status: file.status,
          added: file.added,
          removed: file.removed,
          lines: file.lines,
        }));
    } catch {
      return [];
    }
  }
}
