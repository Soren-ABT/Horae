import { z } from 'zod';
import { canonicalJson } from '../../contracts/src/index.js';
import { RequestReasoningSchema } from '../../contracts/src/reasoning-assist.js';
import { DialogueIntentSchema } from '../../contracts/src/reasoning-dialogue.js';
import { WorkProposalSchema, type WorkProposal } from '../../contracts/src/user-task.js';
import type { NativeCompletion } from '../../providers/src/native-conversation.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import type { Store } from '../../storage/src/index.js';
import { SourceSchema } from './context-source-schema.js';

export const NATIVE_DIALOGUE_FUNCTION = 'horae_request_dialogue';
const dialogue = RequestReasoningSchema.shape.dialogue.unwrap();
const intent = DialogueIntentSchema.safeExtend({
  stageGoal: DialogueIntentSchema.shape.stageGoal.unwrap(),
});
const args = RequestReasoningSchema.pick({ question: true, reason: true }).extend({
  dialogue: dialogue.extend({
    intent,
    alternatives: z.array(RequestReasoningSchema.shape.question).length(2),
  }),
});
const { $schema, ...parameters } = z.toJSONSchema(args, { io: 'input' });
export const nativeDialogueDeclaration = {
  name: NATIVE_DIALOGUE_FUNCTION,
  description:
    'Request two independent judgments when two plausible alternatives would change the decision. Call this function alone and wait for the recorded outcome.',
  parameters,
};

export function rootDialogueOffer(packet: Record<string, unknown> | null) {
  if (
    !packet ||
    packet.ongoingDiscussion ||
    (Array.isArray(packet.dialogueReports) && packet.dialogueReports.length)
  )
    return;
  const result = SourceSchema.shape.dialogueRequest.safeParse(packet.dialogueRequest);
  if (result.success && result.data?.consumer.scopeId === 'root') return result.data;
}

/** Only inspect declarations from the issued wire request, never assistant text or tool history. */
export function declaresNativeFunction(native: ProviderRequest['native'], name: string) {
  if (!native) return false;
  const body = native.body as {
    tools?: { name?: string }[];
    config?: { tools?: { functionDeclarations?: { name?: string }[] }[] };
  };
  const declarations =
    native.provider === 'google'
      ? body.config?.tools?.flatMap((group) => group.functionDeclarations ?? [])
      : body.tools;
  return declarations?.some((tool) => tool.name === name) === true;
}

export function hasNativeDialogueFunction(native: ProviderRequest['native']) {
  return declaresNativeFunction(native, NATIVE_DIALOGUE_FUNCTION);
}

export function nativeDialogueProposal(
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
  const offer = rootDialogueOffer(packet);
  if (!advertised.includes(NATIVE_DIALOGUE_FUNCTION) || !offer)
    return refused('TOOL_NOT_ADVERTISED: this turn has no independent dialogue request.');
  if (calls.length !== 1)
    return refused(
      'INVALID_REQUEST: call the dialogue function alone. No calls in this batch ran.',
    );
  const parsed = args.safeParse(calls[0]!.arguments);
  if (!parsed.success)
    return refused(
      'INVALID_ARGUMENTS: use only the declared question, reason and dialogue arguments.',
    );
  const proposal = WorkProposalSchema.safeParse({
    version: 1,
    kind: 'request_reasoning',
    message: parsed.data.question,
    frontier,
    requestReasoning: { ...parsed.data, premiseVersion: offer.consumer.premiseVersion },
  });
  return proposal.success
    ? proposal.data
    : refused('INVALID_ARGUMENTS: the dialogue request exceeds the allowed proposal bounds.');
}

/** This event is written by the AUTO admission authority even when the request is declined. */
export function rootReasoningRequestResult(store: Store, taskId: string, turnId: string) {
  const row = store.db
    .prepare(
      "SELECT json FROM events WHERE task_id=? AND type='RootReasoningRequested' AND json_extract(json,'$.turnId')=? ORDER BY seq DESC LIMIT 1",
    )
    .get(taskId, turnId) as { json: string } | undefined;
  return (
    row &&
    (JSON.parse(row.json) as { started: boolean; reason: string; workUnitId?: string } | undefined)
  );
}

export function nativeDialogueResult(store: Store, taskId: string, turnId: string, callId: string) {
  const result = rootReasoningRequestResult(store, taskId, turnId);
  return {
    callId,
    failed: !result?.started,
    content: canonicalJson({
      status: result ? (result.started ? 'STARTED' : 'NOT_STARTED') : 'NO_ADMISSION_RECEIPT',
      reason: result?.reason ?? 'NO_ADMISSION_RECEIPT',
      ...(result?.workUnitId ? { workUnitId: result.workUnitId } : {}),
    }),
  };
}
