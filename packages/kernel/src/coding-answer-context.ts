import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/canonical-json.js';
import type { ModelExecutionRecord, Operation } from '../../contracts/src/index.js';
import {
  USER_TASK_LIMITS,
  type UserMessageRecord,
  type UserTurnRecord,
} from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { intactRootRequest } from './loop-request.js';
import { previousToolRecovery } from './tool-recovery.js';
import type { ModelResultFacts, UserResultContext } from './user-result-types.js';

type Ledger = Pick<Store, 'getRecord'>;
type Files = Pick<ArtifactStore, 'read'>;
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

function rootTurn(turn: UserTurnRecord, ctx: UserResultContext) {
  return (
    turn.taskId === ctx.task.id &&
    turn.runId === ctx.run.id &&
    turn.status === 'SETTLED' &&
    turn.inputVersion === ctx.task.inputVersion &&
    turn.contractVersion === ctx.task.contractVersion &&
    !turn.reasoning &&
    !turn.reasoningAdvisory &&
    !turn.duringDialogue &&
    !turn.dialogueReportWorkUnitId &&
    !turn.legacyDialogueReportWorkUnitId &&
    turn.collaboration?.phase !== 'REVIEW'
  );
}

// Follow a host-authored point inside the frozen request only. A phrase in
// a user message, tool output or a newly generated answer is never a link.
function pointOf(turn: UserTurnRecord, execution: ModelExecutionRecord) {
  const frames = execution.request.prompt.matchAll(
    /(?:^|\n)BEGIN_TASK_PACKET\n([^\n]+)\nEND_TASK_PACKET(?=\n|$)/g,
  );
  const [frame, extra] = frames;
  if (!frame || extra) return;
  const text = frame[1]!;
  const packet: unknown = JSON.parse(text);
  if (
    !object(packet) ||
    packet.version !== 1 ||
    packet.mode !== 'coding' ||
    packet.scopeId ||
    packet.turnId !== turn.id ||
    packet.turnOrdinal !== turn.ordinal ||
    packet.taskId !== turn.taskId ||
    packet.inputVersion !== turn.inputVersion ||
    packet.contractVersion !== turn.contractVersion ||
    !object(packet.rootAuthority) ||
    canonicalJson(packet) !== text
  )
    return;
  const point = packet.continuationPoint;
  if (point === undefined) return null;
  if (
    !object(point) ||
    Object.keys(point).length !== 2 ||
    typeof point.messageId !== 'string' ||
    !point.messageId ||
    typeof point.publicTail !== 'string' ||
    !point.publicTail
  )
    return;
  return { id: point.messageId, tail: point.publicTail };
}

function binding(store: Ledger, files: Files, turn: UserTurnRecord, ctx: UserResultContext) {
  if (!rootTurn(turn, ctx)) return;
  const execution = store.getRecord<ModelExecutionRecord>('model-execution', turn.operationId);
  if (!execution || !intactRootRequest(files, turn, execution)) return;
  const op = store.getRecord<Operation>('operation', turn.operationId);
  if (
    !op ||
    op.id !== turn.operationId ||
    op.taskId !== ctx.taskId ||
    op.ownerEpoch !== ctx.task.ownerEpoch ||
    op.authorizationVersion !== ctx.task.authorizationVersion ||
    op.inputVersion !== turn.inputVersion ||
    op.contractVersion !== turn.contractVersion ||
    (op.status !== 'SUCCEEDED' && op.status !== 'FAILED')
  )
    return;
  return execution;
}

function scan(store: Ledger, files: Files, ctx: UserResultContext) {
  let turn = ctx.turn,
    sequence = ctx.state.nextMessageSequence;
  const first = store.getRecord<ModelExecutionRecord>('model-execution', ctx.operationId);
  // Avoid parsing request artifacts on ordinary coding replies.
  if (!first?.request.prompt.includes('"continuationPoint":')) return;
  let execution = binding(store, files, turn, ctx);
  const parts: string[] = [];
  while (execution) {
    const point = pointOf(turn, execution);
    if (point === null) return parts.reverse().join('');
    if (!point || parts.length >= 8) return;
    const message = store.getRecord<UserMessageRecord>('user-message', point.id);
    if (
      !message ||
      message.id !== point.id ||
      message.internal ||
      message.reasoningWorkUnitId ||
      message.kind !== 'answer' ||
      !message.turnId ||
      !message.operationId ||
      message.sequence !== --sequence ||
      previousToolRecovery(store, files, ctx.task, message) !== 'answer'
    )
      return;
    const prior = store.getRecord<UserTurnRecord>('user-turn', message.turnId);
    if (
      !prior ||
      prior.id !== message.turnId ||
      prior.operationId !== message.operationId ||
      prior.operationId === turn.operationId ||
      prior.proposalKind !== null ||
      prior.ordinal !== turn.ordinal - 1
    )
      return;
    const facts = store.getRecord<ModelResultFacts & { operationId: string }>(
      'model-result',
      prior.operationId,
    );
    if (
      !facts ||
      facts.operationId !== prior.operationId ||
      prior.responseArtifactHash !== facts.partialResponseArtifactHash
    )
      return;
    execution = binding(store, files, prior, ctx);
    if (!execution) return;
    // Public bytes may already contain a correction to an earlier claim.
    // Never use the unprojected response artifact as public context.
    const bytes = files.read(message.artifactHash);
    if (!bytes.length || bytes.length > USER_TASK_LIMITS.messageBytes) return;
    const text = bytes.toString('utf8');
    if (
      digest(text) !== message.artifactHash ||
      Array.from(text.slice(-1024)).slice(-480).join('') !== point.tail
    )
      return;
    parts.push(text);
    turn = prior;
  }
}

/** Optional context for checking this segment only. Missing or stale
 * artifacts leave the ordinary independent claim check in place. */
export function publicAnswerPrefix(store: Ledger, files: Files, ctx: UserResultContext) {
  if (
    ctx.task.mode !== 'coding' ||
    ctx.taskId !== ctx.task.id ||
    ctx.turn.operationId !== ctx.operationId ||
    ctx.turn.ordinal < 2 ||
    ctx.state.runId !== ctx.run.id ||
    ctx.staleReport ||
    ctx.toolProtocolError ||
    (ctx.parsed
      ? ctx.parsed.kind !== 'candidate'
      : !ctx.degraded && ctx.recovery !== 'answer' && !ctx.facts.partialResponseArtifactHash)
  )
    return;
  try {
    return scan(store, files, ctx) || undefined;
  } catch {
    return;
  }
}
