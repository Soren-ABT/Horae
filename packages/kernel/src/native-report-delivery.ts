import { z } from 'zod';
import { canonicalJson } from '../../contracts/src/index.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import { DialogueUseSchema } from '../../contracts/src/reasoning-dialogue.js';
import {
  WorkProposalSchema,
  type UserTurnRecord,
  type WorkProposal,
} from '../../contracts/src/user-task.js';
import type { NativeCompletion } from '../../providers/src/native-conversation.js';
import type { Store } from '../../storage/src/index.js';
import { nativeReportBinding, nativeReportReference } from './native-report-receipt.js';
import { publicAnswerForTurn } from './task-read-queries.js';

export const NATIVE_REPORT_DELIVERY_FUNCTION = 'horae_deliver_report_answer';
const use = DialogueUseSchema.omit({ workUnitId: true, reportArtifactHash: true });
function deliveryArguments(reportRef: string) {
  return z.strictObject({
    message: WorkProposalSchema.shape.message,
    dialogueUse: use.extend({ reportRef: z.literal(reportRef) }).optional(),
  });
}

export function nativeReportDeliveryDeclaration(packet: Record<string, unknown>) {
  const ref = nativeReportReference(packet);
  if (!ref) return;
  const { $schema, ...parameters } = z.toJSONSchema(deliveryArguments(ref), { io: 'input' });
  return {
    name: NATIVE_REPORT_DELIVERY_FUNCTION,
    description:
      'Deliver a final user-facing answer. Report references are optional. Call this function alone, or send the answer as ordinary text.',
    parameters,
  };
}

export function nativeReportDeliveryProposal(
  calls: NativeCompletion['calls'],
  packet: Record<string, unknown> | null,
  advertised: readonly string[],
  frontier: WorkProposal['frontier'],
): WorkProposal {
  const refused = (message: string): WorkProposal => ({
    version: 1,
    kind: 'progress',
    message,
    frontier,
  });
  const ref = packet && nativeReportReference(packet);
  if (!ref || !advertised.includes(NATIVE_REPORT_DELIVERY_FUNCTION))
    return refused('TOOL_NOT_ADVERTISED: this turn has no report delivery function.');
  if (calls.length !== 1)
    return refused(
      'INVALID_REQUEST: call the report delivery function alone. No calls in this batch ran.',
    );
  const args = calls[0]!.arguments;
  const message = z
    .strictObject({
      message: WorkProposalSchema.shape.message,
      dialogueUse: z.unknown().optional(),
    })
    .safeParse(args);
  if (!message.success) return refused('INVALID_ARGUMENTS: supply a public answer in message.');
  const metadata = deliveryArguments(ref).safeParse(args);
  const { reportRef, ...receipt } =
    (metadata.success ? metadata.data.dialogueUse : undefined) ?? {};
  const proposal = WorkProposalSchema.safeParse({
    version: 1,
    kind: 'candidate',
    message: message.data.message,
    frontier,
    ...(reportRef && { dialogueUse: { ...receipt, ...nativeReportBinding(packet, reportRef) } }),
  });
  return proposal.success
    ? proposal.data
    : refused('INVALID_ARGUMENTS: the report reply exceeds the allowed proposal bounds.');
}

/** An accepted final answer has a durable receipt and exactly one public message for this turn. */
export function nativeReportDeliveryResult(
  store: Store,
  taskId: string,
  turnId: string,
  callId: string,
  proposal: WorkProposal | null,
) {
  const turn = store.getRecord<UserTurnRecord>('user-turn', turnId);
  const unit =
    turn?.dialogueReportWorkUnitId &&
    store.getRecord<ReasoningWorkUnit>('reasoning-work-unit', turn.dialogueReportWorkUnitId);
  const message =
    proposal?.kind === 'candidate' &&
    turn?.taskId === taskId &&
    unit &&
    unit.taskId === taskId &&
    unit.dialogue?.deliveredTurnId === turnId
      ? publicAnswerForTurn(store, turn)
      : undefined;
  return {
    callId,
    failed: !message,
    content: canonicalJson(
      message
        ? { status: 'DELIVERED', messageId: message.id }
        : { status: 'NOT_DELIVERED', reason: 'PUBLIC_ANSWER_UNAVAILABLE' },
    ),
  };
}
