import { HoraeError } from '../../contracts/src/index.js';
import type {
  ToolBatchConcurrency,
  UserToolBatchHeld,
  UserToolBatchMember,
  UserToolBatchPlan,
  UserToolRequest,
} from '../../contracts/src/user-task.js';
import { toolDefinition, type ToolConcurrency } from './tool-registry.js';

/**
 * H-02: one batch, several calls.
 *
 * The actor is a single writer — releases, reservations and settlements are
 * transactions and stay serial. What can overlap is the work outside the
 * actor: reading a frozen project file, reading a workspace revision, querying
 * the pinned knowledge service. This module decides which calls a caller may
 * run beside each other, and enforces the three promises such a batch owes:
 *
 * 1. one call's failure or deadline never discards a sibling's result;
 * 2. settlements are applied in recorded order, never in completion order;
 * 3. only calls that cannot observe each other (declared `read`) share a lane,
 *    so running them together cannot change an outcome.
 *
 * A lane is a *plan* over recorded requests, not a grant: every member is
 * re-checked by the actor at release time.
 */
export const TOOL_BATCH_LIMITS = Object.freeze({
  /** Four reads per lane: enough to amortize a round trip, small enough to bound one stall. */
  maxParallelReads: 4,
});

/**
 * Tools the actor settles inside its own transaction.
 *
 * They are released and settled in the same call, so a lane would add a
 * descriptor and a round trip without any work to overlap. They are held out
 * of a lane instead of pretending to be parallel.
 */
const ACTOR_SETTLED: ReadonlySet<string> = new Set([
  'objects.list',
  'objects.read',
  'objects.assess',
  'objects.transform',
  'procedures.read',
  'procedures.apply',
  'tools.discover',
  'context.inspect',
  'research.read',
  'research.propose',
  'research.patch',
  'research.check',
  'research.view.read',
  'research.patch.propose',
  'workspace.log',
]);

const DEFAULT_TIMEOUT_MS = 30_000;

/** Frozen reads can run outside the actor without changing a sibling's grant or view. */
export function isIndependentRead(name: string): boolean {
  return toolDefinition(name)?.concurrency === 'read' && !ACTOR_SETTLED.has(name);
}

function concurrencyOf(request: UserToolRequest): ToolConcurrency {
  return toolDefinition(request.call.name)?.concurrency ?? 'exclusive';
}

function timeoutOf(request: UserToolRequest): number {
  return toolDefinition(request.call.name)?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
}

/**
 * The resource a write would serialize on.
 *
 * An edit names the paths it changes; two edits of the same file in one batch
 * must not race for the same expected hash. Other effects name their tool.
 */
export function toolBatchSerialKey(request: UserToolRequest): string | null {
  const call = request.call;
  if (call.name === 'workspace.edit') {
    const paths = [...new Set(call.arguments.edits.map((edit) => edit.path))].sort();
    return `workspace:${request.workspaceId ?? 'unbound'}:${paths.join(',')}`;
  }
  return concurrencyOf(request) === 'read' ? null : `tool:${call.name}`;
}

/** The lane member a released request would occupy; exported for the runner. */
export function toolBatchMember(request: UserToolRequest): UserToolBatchMember {
  return {
    requestId: request.id,
    batchIndex: request.batchIndex ?? 0,
    name: request.call.name,
    concurrency: concurrencyOf(request) as ToolBatchConcurrency,
    timeoutMs: timeoutOf(request),
    serialKey: toolBatchSerialKey(request),
  };
}

function heldOf(request: UserToolRequest, reason: UserToolBatchHeld['reason']): UserToolBatchHeld {
  return {
    requestId: request.id,
    batchIndex: request.batchIndex ?? 0,
    name: request.call.name,
    concurrency: concurrencyOf(request) as ToolBatchConcurrency,
    reason,
  };
}

function emptyPlan(): UserToolBatchPlan {
  return {
    sourceTurnId: null,
    sourceOperationId: null,
    lane: 'SERIAL',
    reason: 'NO_QUEUED_BATCH',
    members: [],
    held: [],
  };
}

/**
 * The next lane of one batch.
 *
 * Only the head batch is considered: a later turn's calls cannot be queued
 * while an earlier turn's calls are still unsettled, and mixing them would let
 * a read of a later packet run against an earlier revision. The caller passes
 * requests in recorded order (turn first, then `batchIndex`); the head is the
 * first queued one, and only that turn's batch is ordered here.
 */
export function toolBatchLane(requests: readonly UserToolRequest[]): UserToolBatchPlan {
  const queued = requests.filter((request) => request.state === 'QUEUED');
  const first = queued[0];
  if (!first) return emptyPlan();
  const batch = queued
    .filter(
      (request) =>
        request.sourceOperationId === first.sourceOperationId &&
        request.sourceTurnId === first.sourceTurnId,
    )
    .sort((a, b) => (a.batchIndex ?? 0) - (b.batchIndex ?? 0));
  const head = batch[0]!;
  const identity = {
    sourceTurnId: head.sourceTurnId,
    sourceOperationId: head.sourceOperationId,
  };
  const headConcurrency = concurrencyOf(head);
  if (headConcurrency !== 'read' || ACTOR_SETTLED.has(head.call.name)) {
    const held = batch
      .slice(1)
      .map((request) =>
        heldOf(
          request,
          ACTOR_SETTLED.has(request.call.name) && concurrencyOf(request) === 'read'
            ? 'ACTOR_LOCAL'
            : 'AWAITS_EFFECT',
        ),
      );
    return {
      ...identity,
      lane: 'SERIAL',
      reason:
        headConcurrency === 'read' ? 'ACTOR_LOCAL_HEAD' : `${headConcurrency.toUpperCase()}_HEAD`,
      members: [toolBatchMember(head)],
      held,
    };
  }
  const members: UserToolBatchMember[] = [toolBatchMember(head)];
  const held: UserToolBatchHeld[] = [];
  // Do not jump across a write or an actor-local settlement (e.g. a changed discovery grant).
  let barrier: 'ACTOR_LOCAL' | 'AWAITS_EFFECT' | undefined;
  for (const request of batch.slice(1)) {
    const concurrency = concurrencyOf(request);
    if (!barrier && concurrency !== 'read') barrier = 'AWAITS_EFFECT';
    if (!barrier && ACTOR_SETTLED.has(request.call.name)) barrier = 'ACTOR_LOCAL';
    if (barrier) {
      held.push(heldOf(request, barrier));
      continue;
    }
    if (members.length >= TOOL_BATCH_LIMITS.maxParallelReads) {
      held.push(heldOf(request, 'LANE_FULL'));
      continue;
    }
    members.push(toolBatchMember(request));
  }
  return {
    ...identity,
    lane: 'PARALLEL_READS',
    reason: 'READ_HEAD',
    members,
    held,
  };
}

/** One call's result, or why it produced none. */
export type ToolBatchOutcome<T> =
  | { readonly ok: true; readonly member: UserToolBatchMember; readonly value: T }
  | {
      readonly ok: false;
      readonly member: UserToolBatchMember;
      /** TOOL_TIMEOUT / TOOL_CANCELLED when the deadline-owned failure applies. */
      readonly code: string;
      readonly message: string;
      readonly timedOut: boolean;
    };

export interface ToolBatchRun<T> {
  readonly members: readonly UserToolBatchMember[];
  /** Runs one member. The signal aborts when its deadline lapses or the batch is cancelled. */
  run(member: UserToolBatchMember, signal: AbortSignal): Promise<T>;
  /** Applies the next outcome in batch order, even while later reads are pending. */
  settle(outcome: ToolBatchOutcome<T>): Promise<void>;
  readonly signal?: AbortSignal;
}

export interface ToolBatchRunResult<T> {
  readonly outcomes: ToolBatchOutcome<T>[];
  /** Settlements that threw; siblings were still attempted and recorded. */
  readonly settlementFailures: Error[];
}

export async function runToolBatch<T>(input: ToolBatchRun<T>): Promise<ToolBatchRunResult<T>> {
  const members = [...input.members].sort((a, b) => a.batchIndex - b.batchIndex);
  const seen = new Set<string>();
  for (const member of members) {
    if (seen.has(member.requestId))
      throw new HoraeError('TOOL_BATCH_DUPLICATE', 'One batch cannot release a request twice');
    seen.add(member.requestId);
  }
  if (
    members.length > TOOL_BATCH_LIMITS.maxParallelReads ||
    (members.length > 1 &&
      members.some((member) => member.concurrency !== 'read' || member.serialKey !== null))
  )
    throw new HoraeError(
      'TOOL_BATCH_UNSAFE',
      'Only a bounded lane of independent reads may execute together',
    );
  // Start the entire lane, then commit each ready prefix without waiting for its tail.
  const pending = members.map((member) => attempt(member, input.run, input.signal));
  const outcomes: ToolBatchOutcome<T>[] = [];
  const settlementFailures: Error[] = [];
  for (const work of pending) {
    const outcome = await work;
    outcomes.push(outcome);
    try {
      await input.settle(outcome);
    } catch (error) {
      // A settlement nobody accepts still must not cancel its siblings' records.
      settlementFailures.push(error instanceof Error ? error : new Error(String(error)));
    }
  }
  return { outcomes, settlementFailures };
}

async function attempt<T>(
  member: UserToolBatchMember,
  run: ToolBatchRun<T>['run'],
  outer?: AbortSignal,
): Promise<ToolBatchOutcome<T>> {
  if (outer?.aborted)
    return {
      ok: false,
      member,
      code: 'TOOL_CANCELLED',
      message: 'The batch was cancelled before this call started',
      timedOut: false,
    };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopOuter: (() => void) | undefined;
  const interruption = new Promise<never>((_, reject) => {
    const stop = (error: HoraeError) => {
      // Abort handlers may synchronously settle the executor with stale data.
      // Queue our terminal reason first, including for a reentrant cancellation.
      reject(error);
      controller.abort();
    };
    timer = setTimeout(
      () =>
        stop(
          new HoraeError('TOOL_TIMEOUT', `Tool call exceeded its ${member.timeoutMs}ms deadline`),
        ),
      Math.max(1, member.timeoutMs),
    );
    timer.unref?.();
    stopOuter = () => stop(new HoraeError('TOOL_CANCELLED', 'The batch was cancelled'));
    outer?.addEventListener('abort', stopOuter, { once: true });
  });
  try {
    let work: Promise<T>;
    try {
      work = run(member, controller.signal);
    } catch (error) {
      // Always attach both handlers if the executor cancels and throws on startup.
      work = Promise.reject(error);
    }
    const value = await Promise.race([interruption, work]);
    return { ok: true, member, value };
  } catch (error) {
    const code =
      error instanceof HoraeError
        ? error.code
        : error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'TOOL_FAILED';
    return {
      ok: false,
      member,
      code,
      message: error instanceof Error ? error.message.slice(0, 512) : 'The tool call failed',
      timedOut: code === 'TOOL_TIMEOUT',
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (stopOuter) outer?.removeEventListener('abort', stopOuter);
  }
}
