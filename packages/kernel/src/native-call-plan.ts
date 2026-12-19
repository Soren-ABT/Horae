import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { UserToolRequest, WorkProposal } from '../../contracts/src/user-task.js';
import type { NativeCompletion } from '../../providers/src/native-conversation.js';
import {
  isNativeControlName,
  isolatedReadCalls,
  nativeToolRejection,
} from './native-tool-proposal.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export const rootRequestId = (operationId: string, index: number) =>
  'tool-' + hash(operationId + ':' + index);
export const scopedRequestId = (turnId: string, callIndex: number) =>
  'cluster-tool-' + hash(canonicalJson(callIndex === 0 ? { turnId } : { turnId, callIndex }));

type Entry = { wireIndex: number; callId: string } & (
  { rejection: string } | { batchIndex: number; argsHash: string }
);
type Plan = { version: 1; operationId: string; entries: Entry[] };
export type RecordedCompletion = NativeCompletion & { callPlan?: Plan };

function conflict(): never {
  throw new HoraeError(
    'TOOL_RESULT_SOURCE_MISMATCH',
    'Native call and tool receipt have different origins',
  );
}

// This is kernel-owned metadata inside the hashed completion. Provider history
// only receives items/calls. A plan records correlation, never permission.
export function recordNativeCalls(
  completion: NativeCompletion,
  proposal: WorkProposal | null,
  operationId: string,
  advertised: readonly string[],
): RecordedCompletion {
  const { calls } = completion;
  if (!proposal || !calls.length || calls.some((c) => isNativeControlName(c.name)))
    return completion;
  const accepted =
    proposal.kind === 'tool' ? (isolatedReadCalls(completion, advertised) ?? calls) : [];
  const tools = proposal.kind === 'tool' ? [proposal.tool!, ...(proposal.toolBatch ?? [])] : [];
  if (accepted.length !== tools.length || new Set(calls.map((c) => c.id)).size !== calls.length)
    conflict();
  const entries = calls.map((call, wireIndex) => {
    const identity = { wireIndex, callId: call.id };
    const batchIndex = accepted.indexOf(call);
    return batchIndex < 0
      ? { ...identity, rejection: nativeToolRejection(call, advertised, proposal.message) }
      : { ...identity, batchIndex, argsHash: hash(canonicalJson(tools[batchIndex])) };
  });
  return { ...completion, callPlan: { version: 1, operationId, entries } };
}

export function replayNativeCalls(
  plan: Plan | undefined,
  completion: NativeCompletion,
  operationId: string,
) {
  if (!plan) return;
  if (
    plan.version !== 1 ||
    plan.operationId !== operationId ||
    plan.entries.length !== completion.calls.length
  )
    conflict();
  let next = 0;
  const ids = new Set<string>();
  for (const [i, entry] of plan.entries.entries()) {
    if (entry.wireIndex !== i || entry.callId !== completion.calls[i]?.id || ids.has(entry.callId))
      conflict();
    ids.add(entry.callId);
    if ('rejection' in entry ? !entry.rejection : entry.batchIndex !== next++) conflict();
  }
  return plan.entries;
}

export function checkNativeReceipt(
  request: UserToolRequest,
  id: string,
  taskId: string,
  turn: { operationId: string; turnId: string },
  batchIndex: number,
  argsHash: string,
) {
  if (
    request.id !== id ||
    request.taskId !== taskId ||
    request.sourceOperationId !== turn.operationId ||
    request.sourceTurnId !== turn.turnId ||
    (request.batchIndex ?? 0) !== batchIndex ||
    request.argsHash !== argsHash ||
    hash(canonicalJson(request.call)) !== argsHash
  )
    conflict();
}
