import { canonicalJson } from '../../contracts/src/index.js';
import { inspectTextToolEnvelope } from '../../contracts/src/text-tool-envelope.js';
import { WorkProposalSchema } from '../../contracts/src/user-task.js';

export const unexecutedToolMessage = '这轮回复只给出了工具请求，工具没有执行。';

export function isTextToolEnvelope(text: string): boolean {
  return inspectTextToolEnvelope(text) !== undefined;
}

/** A complete protocol shell with no action at all. Never infer a call from message or frontier. */
export function missingTextToolCall(value: Record<string, unknown>): boolean {
  return (
    value.version === 1 &&
    value.kind === 'tool' &&
    Object.keys(value).length === 4 &&
    WorkProposalSchema.shape.message.safeParse(value.message).success &&
    WorkProposalSchema.shape.frontier.safeParse(value.frontier).success
  );
}

/** Undefined denotes ordinary text, null denotes a recognized but non-dispatchable body. */
export function textToolCandidate(
  text: string,
  nativeTransport: boolean,
): string | null | undefined {
  const envelope = inspectTextToolEnvelope(text);
  if (!envelope) return;
  if (nativeTransport || envelope.kind === 'malformed') return null;
  const object = envelope.value;
  // Validate the complete batch after translating the known text-protocol alias.
  const { toolCall, ...proposal } = object;
  if ('toolCall' in object && 'tool' in object) return null;
  const result = WorkProposalSchema.safeParse(
    'toolCall' in object ? { ...proposal, tool: toolCall } : proposal,
  );
  return result.success ? canonicalJson(result.data) : null;
}
