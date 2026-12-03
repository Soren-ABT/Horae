import { canonicalJson } from '../../contracts/src/index.js';
import { WorkProposalSchema, type WorkProposal } from '../../contracts/src/user-task.js';
import {
  NATIVE_REPORT_DELIVERY_FUNCTION,
  nativeReportDeliveryProposal,
} from './native-report-delivery.js';
import type { NativeCompletion } from '../../providers/src/native-conversation.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import { resolveNativeCall, toolNamesFromEnvelope } from './tool-registry.js';
import {
  declaresNativeFunction,
  nativeDialogueProposal,
  NATIVE_DIALOGUE_FUNCTION,
} from './native-dialogue-control.js';

const controlNames: readonly string[] = [NATIVE_DIALOGUE_FUNCTION, NATIVE_REPORT_DELIVERY_FUNCTION];
export const isNativeControlName = (name: unknown) =>
  typeof name === 'string' && controlNames.includes(name);
export function advertisedNativeControls(native: ProviderRequest['native']) {
  return controlNames.filter((name) => declaresNativeFunction(native, name));
}

/**
 * The assistant text of one native completion.
 *
 * Providers put it in different item shapes, but the loop only needs the prose a
 * person would read. Tool-only turns have no text and keep the generic message.
 */
function completionText(completion: NativeCompletion): string {
  const pieces: string[] = [];
  for (const item of completion.items) {
    const value = item as Record<string, unknown>;
    if (completion.provider === 'anthropic') {
      if (value.type === 'text' && typeof value.text === 'string') pieces.push(value.text);
    } else if (completion.provider === 'openai') {
      if (value.type === 'message' && Array.isArray(value.content))
        for (const part of value.content) {
          const block = part as Record<string, unknown>;
          if (block.type === 'output_text' && typeof block.text === 'string')
            pieces.push(block.text);
        }
    } else if (typeof value.text === 'string' && value.thought !== true) pieces.push(value.text);
  }
  return pieces.join('').trim();
}

/** The packet a native turn was built from, whichever marker it used. */
function promptPacket(prompt?: string): Record<string, unknown> | null {
  if (!prompt) return null;
  const match = prompt.match(
    /BEGIN_(?:TASK|CLUSTER|SCOPED_REASONING)_PACKET\n([\s\S]*?)\nEND_(?:TASK|CLUSTER|SCOPED_REASONING)_PACKET/,
  );
  try {
    const body = JSON.parse(match?.[1] ?? prompt);
    const parsed =
      !match && typeof body?.currentPacket === 'string' ? JSON.parse(body.currentPacket) : body;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Names the packet advertised, so replay never re-derives them from live grants. */
export function advertisedToolsInPrompt(prompt?: string): string[] {
  return toolNamesFromEnvelope(promptPacket(prompt)?.availableToolCallSchema);
}

export function nativeToolArguments(args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !('coordination' in args))
    return args;
  const { coordination: _, ...toolArgs } = args;
  return toolArgs;
}

function legacyWrappedTool(args: unknown): WorkProposal['tool'] {
  if (!args || typeof args !== 'object' || !('call' in args)) return undefined;
  const parsed = WorkProposalSchema.shape.tool.safeParse(args.call);
  return parsed.success ? parsed.data : undefined;
}

export function nativeToolRejection(
  call: NativeCompletion['calls'][number],
  advertised: readonly string[],
  batchReason: string | undefined,
): string {
  if (isNativeControlName(call.name))
    return canonicalJson({
      version: 1,
      status: !advertised.includes(call.name) ? 'TOOL_NOT_ADVERTISED' : 'INVALID_REQUEST',
      tool: call.name,
      ...(batchReason ? { reason: batchReason } : {}),
    });
  const legacy = call.name === 'horae_tool';
  const wrapped = legacy ? legacyWrappedTool(call.arguments) : undefined;
  if (legacy && !wrapped)
    return canonicalJson({
      version: 1,
      status: 'INVALID_REQUEST',
      tool: call.name,
      reason: 'The legacy tool wrapper requires one typed call.',
    });
  const resolution = resolveNativeCall(
    wrapped?.name ?? call.name,
    wrapped?.arguments ?? nativeToolArguments(call.arguments),
    advertised,
  );
  if (resolution.kind === 'unknown')
    return canonicalJson({
      version: 1,
      status: 'UNKNOWN_TOOL',
      tool: call.name,
      reason: 'No such tool exists in this build.',
      advertised,
    });
  if (resolution.kind === 'not-advertised')
    return canonicalJson({
      version: 1,
      status: 'TOOL_NOT_ADVERTISED',
      ...(legacy && { code: 'TOOL_POLICY_DENIED' }),
      tool: resolution.name,
      reason: 'This request did not advertise that tool; tools.discover expands grants.',
      advertised,
    });
  return canonicalJson({
    version: 1,
    status: 'INVALID_ARGUMENTS',
    tool: call.name,
    reason:
      resolution.kind === 'invalid' ? resolution.reason : (batchReason ?? 'Invalid arguments.'),
  });
}

export function nativeToolProposal(
  completion: NativeCompletion,
  prompt?: string,
  continuation = false,
  advertised: readonly string[] = advertisedToolsInPrompt(prompt),
): WorkProposal | null {
  if (!completion.calls.length && !continuation) return null;
  let frontier: WorkProposal['frontier'] = {
    summary: 'Continue the current work.',
    nextSteps: [],
    unresolved: [],
  };
  const packet = promptPacket(prompt);
  if (packet) {
    const raw = (packet.untrustedFrontierProposal ?? packet.frontier) as
      WorkProposal['frontier'] | undefined;
    if (raw)
      frontier = WorkProposalSchema.shape.frontier.parse({
        summary: raw.summary,
        nextSteps: raw.nextSteps,
        unresolved: raw.unresolved,
      });
  }
  const text = completionText(completion);
  if (!completion.calls.length)
    return {
      version: 1,
      kind: 'progress',
      message: text || 'Continuing the provider session.',
      frontier,
    };
  if (completion.calls.some((call) => call.name === NATIVE_DIALOGUE_FUNCTION))
    return nativeDialogueProposal(completion.calls, packet, advertised, frontier);
  if (completion.calls.some((call) => call.name === NATIVE_REPORT_DELIVERY_FUNCTION))
    return nativeReportDeliveryProposal(completion.calls, packet, advertised, frontier);
  /**
   * A native call is either the legacy wrapper, a declared tool, or a refusal.
   * The three refusals stay distinct: "no such tool", "not advertised here" and
   * "the arguments do not match the schema" need different fixes from the model,
   * and the per-call tool result repeats the exact reason.
   */
  const rejections: string[] = [];
  const calls = completion.calls.map((call) => {
    if (call.name === 'horae_tool') {
      const tool = legacyWrappedTool(call.arguments);
      if (!tool) {
        rejections.push('INVALID_ARGUMENTS horae_tool');
        return null;
      }
      if (advertised.length && !advertised.includes(tool.name)) {
        rejections.push(`TOOL_NOT_ADVERTISED ${tool.name}`);
        return null;
      }
      return tool;
    }
    const resolution = resolveNativeCall(
      call.name,
      nativeToolArguments(call.arguments),
      advertised,
    );
    if (resolution.kind === 'call') return resolution.call as WorkProposal['tool'];
    rejections.push(
      resolution.kind === 'unknown'
        ? `UNKNOWN_TOOL ${resolution.name}`
        : resolution.kind === 'not-advertised'
          ? `TOOL_NOT_ADVERTISED ${resolution.name}`
          : `INVALID_ARGUMENTS ${resolution.name}: ${resolution.reason}`,
    );
    return null;
  });
  if (calls.some((call) => !call))
    return {
      version: 1,
      kind: 'progress',
      message: `Native tool batch rejected: ${rejections.join('; ')}. Only the advertised tools exist; tools.discover expands the grant but never invents a tool.`,
      frontier,
    };
  const argumentsByCall = completion.calls.map(
    (call) => call.arguments as Record<string, unknown> | undefined,
  );
  const metadata = argumentsByCall.map((args) => args?.coordination).filter((c) => c !== undefined);
  if (metadata.length && packet && packet.availableCoordinationProposalSchema === undefined)
    return {
      version: 1,
      kind: 'progress',
      message: 'Native tool batch rejected: coordination is unavailable in this request.',
      frontier,
    };
  if (metadata.some((c) => canonicalJson(c) !== canonicalJson(metadata[0])))
    return {
      version: 1,
      kind: 'progress',
      message: 'Native tool batch rejected: coordination metadata must agree across the batch.',
      frontier,
    };
  const targets = argumentsByCall.map((args) => args?.knowledgeTarget ?? null);
  if (
    targets.some((target, index) => target !== null && !calls[index]?.name.startsWith('knowledge.'))
  )
    return {
      version: 1,
      kind: 'progress',
      message: 'Native tool batch rejected: knowledge targets require a knowledge tool.',
      frontier,
    };
  const proposal = WorkProposalSchema.safeParse({
    version: 1,
    kind: 'tool',
    message: text || `Requested ${calls.length} tool operation(s).`,
    frontier,
    toolKnowledgeTargets: targets,
    ...(metadata.length ? { coordination: metadata[0] } : {}),
    tool: calls[0],
    ...(calls.length > 1 ? { toolBatch: calls.slice(1) } : {}),
  });
  return proposal.success
    ? proposal.data
    : {
        version: 1,
        kind: 'progress',
        message: 'Native tool batch rejected: invalid knowledge targets.',
        frontier,
      };
}
