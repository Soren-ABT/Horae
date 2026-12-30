import {
  disjointEdits,
  siblingModes,
  siblingVersion,
  type SiblingVersion,
} from './coding-chat-siblings.js';
import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { UserToolRequest, WorkProposal } from '../../contracts/src/user-task.js';
import type { NativeCompletion, NativeExchange } from '../../providers/src/native-conversation.js';
import { atomicReplacements, retryDisposition } from './native-atomic-edits.js';
import {
  isNativeControlName,
  isolatedReadCalls,
  nativeToolRejection,
} from './native-tool-proposal.js';

export { rootRequestId, scopedRequestId } from './native-request-id.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

// Keep V2's decoded-call hash byte-for-byte. V3 also binds the provider
// and original items, including call ids and unexpanded pin spellings.
function atomicSourceHash(
  { provider, items, calls }: NativeCompletion,
  version: 2 | SiblingVersion,
) {
  if (version === 2) return hash(canonicalJson(calls));
  return hash(
    canonicalJson(version === 3 ? { provider, items, calls } : { version, provider, items, calls }),
  );
}

type Entry = { wireIndex: number; callId: string } & (
  { rejection: string } | { batchIndex: number; argsHash: string }
);
type Plan =
  | { version: 1; operationId: string; entries: Entry[] }
  | {
      version: 2 | SiblingVersion;
      operationId: string;
      entries: Entry[];
      sourceHash: string;
      transactionHash: string;
    };
export type RecordedCompletion = NativeCompletion & { callPlan?: Plan };

function conflict(): never {
  throw new HoraeError(
    'TOOL_RESULT_SOURCE_MISMATCH',
    'Native call and tool receipt have different origins',
  );
}

// Eligibility alone does not issue a transaction. The outer proposal may, for
// example, exceed its UTF-8 limit after adding commentary and the frontier.
// A refused V1 plan must never carry a sealed transaction marker.
function unissued(completion: NativeCompletion) {
  if (!siblingVersion(completion.toolBatchMode)) return completion;
  const { toolBatchMode: _, ...original } = completion;
  return original;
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
    return unissued(completion);
  const disjoint = siblingVersion(completion.toolBatchMode);
  if (
    (disjoint || completion.toolBatchMode === 'atomic-replacements-v1') &&
    proposal.kind === 'tool'
  ) {
    const combined = disjoint ? disjointEdits(calls, disjoint) : atomicReplacements(calls);
    if (
      !combined ||
      !advertised.includes('workspace.edit') ||
      proposal.toolBatch?.length ||
      new Set(calls.map((c) => c.id)).size !== calls.length ||
      canonicalJson(combined) !== canonicalJson(proposal.tool)
    )
      conflict();
    const transactionHash = hash(canonicalJson(combined));
    const entries = calls.map((c, wireIndex) => ({
      wireIndex,
      callId: c.id,
      batchIndex: 0,
      argsHash: transactionHash,
    }));
    return {
      ...completion,
      callPlan: {
        version: disjoint ?? 2,
        operationId,
        entries,
        sourceHash: atomicSourceHash(completion, disjoint ?? 2),
        transactionHash,
      },
    };
  }
  const accepted =
    proposal.kind === 'tool' ? (isolatedReadCalls(completion, advertised) ?? calls) : [];
  const tools = proposal.kind === 'tool' ? [proposal.tool!, ...(proposal.toolBatch ?? [])] : [];
  if (accepted.length !== tools.length || new Set(calls.map((c) => c.id)).size !== calls.length)
    conflict();
  const entries = calls.map((call, wireIndex) => {
    const identity = { wireIndex, callId: call.id };
    const batchIndex = accepted.indexOf(call);
    if (batchIndex >= 0)
      return { ...identity, batchIndex, argsHash: hash(canonicalJson(tools[batchIndex])) };
    const rejection = nativeToolRejection(call, advertised, proposal.message);
    const reason = JSON.parse(rejection);
    const retry = reason.status === 'BATCH_ABORTED' && retryDisposition(calls, wireIndex);
    return {
      ...identity,
      rejection: retry ? canonicalJson({ ...reason, retry, wireIndex }) : rejection,
    };
  });
  return { ...unissued(completion), callPlan: { version: 1, operationId, entries } };
}

export function replayNativeCalls(
  plan: Plan | undefined,
  completion: NativeCompletion,
  operationId: string,
) {
  if (!plan) {
    if (siblingVersion(completion.toolBatchMode)) conflict();
    return;
  }
  if (
    (plan.version !== 1 && plan.version !== 2 && plan.version !== 3 && plan.version !== 4) ||
    plan.operationId !== operationId ||
    plan.entries.length !== completion.calls.length
  )
    conflict();
  if (plan.version !== 1) {
    if (
      completion.toolBatchMode !==
        (plan.version === 2 ? 'atomic-replacements-v1' : siblingModes[plan.version]) ||
      plan.sourceHash !== atomicSourceHash(completion, plan.version)
    )
      conflict();
    // Each version has a distinct frozen transform. Check the original
    // relation without consulting the grants of a later turn.
    const combined =
      plan.version === 2
        ? atomicReplacements(completion.calls)
        : disjointEdits(completion.calls, plan.version);
    if (!combined || hash(canonicalJson(combined)) !== plan.transactionHash) conflict();
  } else if (
    siblingVersion(completion.toolBatchMode) ||
    (completion.toolBatchMode === 'atomic-replacements-v1' &&
      plan.entries.some((entry) => 'batchIndex' in entry))
  )
    conflict();
  let next = 0;
  const ids = new Set<string>();
  for (const [i, entry] of plan.entries.entries()) {
    if (entry.wireIndex !== i || entry.callId !== completion.calls[i]?.id || ids.has(entry.callId))
      conflict();
    ids.add(entry.callId);
    if (plan.version !== 1) {
      if ('rejection' in entry || entry.batchIndex !== 0 || entry.argsHash !== plan.transactionHash)
        conflict();
    } else if ('rejection' in entry ? !entry.rejection : entry.batchIndex !== next++) conflict();
  }
  return plan.entries;
}

// Only replayNativeCalls can establish that two positions refer to the same
// request. Equal arguments, bytes or artifact hashes are never enough. V1
// admitted slots strictly increase. Atomic members alias slot zero.
export function mapNativeResults(
  calls: NativeCompletion['calls'],
  entries: ReturnType<typeof replayNativeCalls>,
  pointers: Record<string, string>,
  load: (
    call: NativeCompletion['calls'][number],
    index: number,
  ) => NativeExchange['results'][number],
): NativeExchange['results'] {
  if (
    calls.length < 2 ||
    entries?.length !== calls.length ||
    !entries.every((entry) => 'batchIndex' in entry && entry.batchIndex === 0)
  )
    return calls.map(load);
  const result = load(calls[0]!, 0);
  const pointer = pointers[result.callId];
  return calls.map(({ id }) => {
    if (pointer) pointers[id] = pointer;
    return { ...result, callId: id };
  });
}

// Different refused calls often produce the very same progress message.
// Retain the attempted work and per-member disposition, never volatile ids.
// Neither the action arguments nor their contents enter the public event.
export function refusedBatchKey(completion: RecordedCompletion, operationId: string) {
  const plan = completion.callPlan;
  if (plan?.version !== 1 || !plan.entries.length || !plan.entries.every((e) => 'rejection' in e))
    return;
  const entries = replayNativeCalls(plan, completion, operationId)!;
  return hash(
    canonicalJson(
      entries.map((entry, i) => {
        if (!('rejection' in entry)) conflict();
        const { id: _id, providerId: _provider, ...call } = completion.calls[i]!;
        return { call, rejection: entry.rejection };
      }),
    ),
  );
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
