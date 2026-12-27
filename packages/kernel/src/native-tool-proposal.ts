import { canonicalJson } from '../../contracts/src/index.js';
import {
  inspectTextToolEnvelope,
  isMisplacedNativeToolText,
} from '../../contracts/src/text-tool-envelope.js';
import { WorkProposalSchema, type WorkProposal } from '../../contracts/src/user-task.js';
import {
  NATIVE_REPORT_DELIVERY_FUNCTION,
  nativeReportDeliveryProposal,
} from './native-report-delivery.js';
import {
  nativeToolWireName,
  type NativeCompletion,
} from '../../providers/src/native-conversation.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import { isIndependentRead } from './tool-batch.js';
import { canGroupSiblings, disjointEdits, proposedSiblingVersion, siblingModes, siblingVersion } from './coding-chat-siblings.js';
import { issuedCodingChat, receiptTools, resolveReceiptPins } from './coding-chat-receipts.js';
import { atomicReplacements, patchOnWire } from './native-atomic-edits.js';
import {
  workspaceEditDeclaration,
  logicalNativeToolName,
  resolveNativeCall,
  toolDefinition,
  toolNamesFromEnvelope,
} from './tool-registry.js';
import {
  declaresNativeFunction,
  nativeDialogueProposal,
  NATIVE_DIALOGUE_FUNCTION,
} from './native-dialogue-control.js';
import { NATIVE_HISTORY_FUNCTION, nativeHistoryProposal } from './native-history-control.js';
import {
  NATIVE_WORKSPACE_QUESTION,
  workspaceQuestionProposal,
} from './native-workspace-question.js';

const controlNames: readonly string[] = [
  NATIVE_DIALOGUE_FUNCTION,
  NATIVE_REPORT_DELIVERY_FUNCTION,
  NATIVE_HISTORY_FUNCTION,
  NATIVE_WORKSPACE_QUESTION,
];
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

/** A bare text proposal can request regeneration, never authorize a native action. */
export function missingNativeCall(
  completion: NativeCompletion,
  reason: string,
  text: string,
): boolean {
  return !completion.calls.length && (reason === 'tool_calls' || isMisplacedNativeToolText(text));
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

export function issuedDeliveryProgress(prompt?: string) {
  return promptPacket(prompt)?.deliveryProgress;
}

export function issuedReadProgress(prompt?:string) {
  return promptPacket(prompt)?.requestedRead;
}

// Only the kernel's original packet can restrict an otherwise allowed edit.
// This never grants a path. Check every edit in the proposal before queueing any.
export function outsideIssuedTargets(calls: NonNullable<WorkProposal['tool']>[], prompt?: string) {
  const writes = calls.filter((c) => c.name === 'workspace.edit');
  if (!writes.length) return false;
  const progress = issuedDeliveryProgress(prompt) as
    | { exclusivePaths?: unknown; targets?: Array<{ path?: unknown; appendOnly?: unknown }> }
    | undefined;
  if (!Array.isArray(progress?.targets) || !progress.targets.length)
    return progress?.exclusivePaths === true;
  const allowed = new Map(progress.targets.map((t) => [t?.path, t]));
  // One unnamed file. Before its first receipt, there is no trusted path.
  // Let the ordinary create-only and approval checks run for a single edit.
  if (progress.exclusivePaths === true && progress.targets.length === 1 && allowed.has(null))
    return writes.length !== 1 || writes[0]!.arguments.edits.length !== 1;
  return writes.some((c) =>
    c.arguments.edits.some(
      (e) =>
        (progress.exclusivePaths === true && !allowed.has(e.path)) ||
        (allowed.get(e.path)?.appendOnly === true && e.op !== 'append'),
    ),
  );
}

/** Both the wrapper and native paths retain the original packet on the issued request. */
export function permitsIssuedEdit(
  call: NonNullable<WorkProposal['tool']>,
  prompt?: string,
): boolean {
  if (call.name !== 'workspace.edit') return true;
  const required = new Set(call.arguments.edits.map((edit) => edit.op));
  if (!required.has('append') && !required.has('patch') && !required.has('copy')) return true;
  const envelope = promptPacket(prompt)?.availableToolCallSchema;
  if(required.has('copy')&&!toolNamesFromEnvelope(envelope).includes('workspace.read'))return false;
  return (['append', 'patch','copy'] as const).every(
    (op) => !required.has(op) || workspaceEditDeclaration(envelope, op) === 'offered',
  );
}

export function issuedBeforeEdit(prompt: string, op:'append'|'patch'|'copy'): boolean {
  return workspaceEditDeclaration(promptPacket(prompt)?.availableToolCallSchema, op) === 'legacy';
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

/** Record the issued wire grant with refused calls so a later session replays the same outcome. */
export function bindNativeCallGrants(
  completion: NativeCompletion,
  request: ProviderRequest,
  freshToolResponse = false,
): NativeCompletion {
  const offered = advertisedToolsInPrompt(request.prompt);
  const issued = completion.calls.some((c) => c.name === 'workspace_edit')
    ? issuedCodingChat(request)
    : undefined;
  const calls = completion.calls.map((call) => {
    const wrapped = call.name === 'horae_tool' ? legacyWrappedTool(call.arguments) : undefined;
    const name = wrapped?.name ?? logicalNativeToolName(call.name);
    if (!toolDefinition(name)) return call;
    const declared =
      declaresNativeFunction(request.native, nativeToolWireName(name)) ||
      (wrapped && declaresNativeFunction(request.native, 'horae_tool'));
    if (!declared || !offered.includes(name)) return { ...call, notDeclared: true as const };
    if (!issued || call.notDeclared || call.name !== 'workspace_edit') return call;
    // Only normalize decoded calls. Replay uses the provider's original items.
    return { ...call, arguments: resolveReceiptPins(call.arguments, issued) };
  });
  if (
    calls[0]?.name === 'workspace_edit' &&
    offered.includes('workspace.edit') &&
    patchOnWire(request.native) &&
    atomicReplacements(calls) &&
    workspaceEditDeclaration(promptPacket(request.prompt)?.availableToolCallSchema, 'patch') ===
      'offered'
  )
    return { ...completion, calls, toolBatchMode: 'atomic-replacements-v1' };
  if (freshToolResponse && issued) {
    const version=proposedSiblingVersion(calls);
    if (canGroupSiblings(completion,calls,request,issued,receiptTools,version))
      return { ...completion, calls, toolBatchMode:siblingModes[version] };
  }
  // Only this request can grant a conversion. Do not reuse an earlier
  // conversion mode or infer an isolation mode when rebinding a completion.
  if (
    completion.toolBatchMode === 'atomic-replacements-v1' ||
    siblingVersion(completion.toolBatchMode)
  ) {
    const { toolBatchMode: _, ...plain } = completion;
    return { ...plain, calls };
  }
  return { ...completion, calls };
}

/** Both proposal construction and receipt playback use this same ordered selection.
 * V2 can reject malformed reads after a leading, independently admissible edit.
 * Never dispatch a write past a failed prerequisite or change historical batches. */
export function isolatedReadCalls(completion: NativeCompletion, advertised: readonly string[]) {
  const mode = completion.toolBatchMode;
  if (mode !== 'isolated-reads-v1' && mode !== 'isolated-reads-v2') return;
  const leadingEdit =
    mode === 'isolated-reads-v2' &&
    completion.calls[0]?.name === nativeToolWireName('workspace.edit');
  const accepted: NativeCompletion['calls'] = [];
  for (const call of completion.calls) {
    const args = call.arguments;
    if (args && typeof args === 'object' && ('coordination' in args || 'knowledgeTarget' in args))
      return;
    const wrapped = call.name === 'horae_tool' ? legacyWrappedTool(args) : undefined;
    const name = wrapped?.name ?? logicalNativeToolName(call.name);
    const edit = leadingEdit && call === completion.calls[0];
    if (!edit && !isIndependentRead(name)) return;
    const resolution = resolveNativeCall(name, wrapped?.arguments ?? args, advertised);
    if (resolution.kind === 'call' && !call.notDeclared) accepted.push(call);
    else if (leadingEdit && (edit || call.notDeclared || resolution.kind !== 'invalid')) return;
  }
  if (accepted.length && accepted.length < completion.calls.length) return accepted;
}

export function rejectedBatchMessage(rejections: readonly string[]) {
  return `Native tool batch rejected: ${rejections.join('; ')}. Only the advertised tools exist; tools.discover expands the grant but never invents a tool.`;
}

export function nativeToolRejection(
  call: NativeCompletion['calls'][number],
  advertised: readonly string[],
  batchReason: string | undefined,
): string {
  if (call.notDeclared)
    return canonicalJson({
      version: 1,
      status: 'TOOL_NOT_ADVERTISED',
      ...(call.name === 'horae_tool' && { code: 'TOOL_POLICY_DENIED' }),
      tool: legacyWrappedTool(call.arguments)?.name ?? logicalNativeToolName(call.name),
      reason: 'This call was outside the tools advertised by the issued request.',
    });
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
  if (resolution.kind === 'call' && batchReason)
    return canonicalJson({
      version: 1,
      status: 'BATCH_ABORTED',
      executed: false,
      tool: call.name,
      reason:
        'The batch was not admitted. This call did not run. Correct the failing member or submit the required operation separately against the current state.',
      batchReason,
    });
  return canonicalJson({
    version: 1,
    status: 'INVALID_ARGUMENTS',
    tool: call.name,
    reason: resolution.kind === 'invalid' ? resolution.reason : 'Invalid arguments.',
  });
}

function selectProposalCalls(
  completion: NativeCompletion,
  advertised: readonly string[],
  prompt?: string,
): NativeCompletion {
  // Only newly bound completions can enter the atomic path. Preserve every
  // original wire call for receipt correlation and immutable history.
  const version=siblingVersion(completion.toolBatchMode);
  if (
    (completion.toolBatchMode === 'atomic-replacements-v1' || version) &&
    advertised.includes('workspace.edit')
  ) {
    const edit =
      version
        ? disjointEdits(completion.calls,version)
        : atomicReplacements(completion.calls);
    if (edit && permitsIssuedEdit(edit, prompt))
      completion = {
        ...completion,
        calls: [{ ...completion.calls[0]!, arguments: edit.arguments }],
      };
  }
  const reads = isolatedReadCalls(completion, advertised);
  return reads ? { ...completion, calls: reads } : completion;
}

export function nativeToolProposal(
  original: NativeCompletion,
  prompt?: string,
  continuation = false,
  advertised: readonly string[] = advertisedToolsInPrompt(prompt),
): WorkProposal | null {
  if (!original.calls.length && !continuation) return null;
  const completion = selectProposalCalls(original, advertised, prompt);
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
  const rawText = completionText(completion);
  // An empty commentary means the entire text was a protocol copy. The
  // independently issued native items supply the only dispatchable arguments.
  const text = inspectTextToolEnvelope(rawText)?.commentary ?? rawText;
  if (!completion.calls.length)
    return {
      version: 1,
      kind: 'progress',
      message: text || 'Continuing the provider session.',
      frontier,
    };
  if (completion.calls.some((call) => call.name === NATIVE_WORKSPACE_QUESTION))
    return workspaceQuestionProposal(completion.calls, advertised, frontier);
  if (completion.calls.some((call) => call.name === NATIVE_HISTORY_FUNCTION))
    return nativeHistoryProposal(completion.calls, packet, advertised, frontier);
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
    if (call.notDeclared) {
      rejections.push(`TOOL_NOT_ADVERTISED ${call.name}`);
      return null;
    }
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
      message: rejectedBatchMessage(rejections),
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
  if (proposal.success) return proposal.data;
  const oversized = proposal.error.issues.some(
    (issue) =>
      (issue.code === 'too_big' && issue.path[0] === 'message') ||
      (issue.code === 'custom' && issue.message === 'Work proposal exceeds the 64 KiB UTF-8 limit'),
  );
  return {
    version: 1,
    kind: 'progress',
    message: oversized
      ? 'Native tool batch rejected: shorten the commentary or split the work. The whole proposal must fit 64 KiB and the message is limited to 32768 characters.'
      : 'Native tool batch rejected: invalid knowledge targets.',
    frontier,
  };
}
