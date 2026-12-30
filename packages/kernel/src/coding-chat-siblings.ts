import { expandedChatEdit } from './coding-chat-edit-tool.js';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson } from '../../contracts/src/index.js';
import { hasDuplicateJsonKeys } from '../../contracts/src/json-member-keys.js';
import {
  WORKSPACE_LIMITS,
  WorkspaceToolCallSchema,
  type WorkspaceEdit,
} from '../../contracts/src/workspace.js';
import type { NativeCompletion } from '../../providers/src/native-conversation.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import { nativeToolSchemas } from './tool-registry.js';
import { record, type Row } from './coding-chat-packets.js';
import type { issuedCodingChat, receiptTools } from './coding-chat-receipts.js';

export const siblingModes = { 3: 'atomic-disjoint-v1', 4: 'atomic-disjoint-v2' } as const;
export type SiblingVersion = keyof typeof siblingModes;
export function siblingVersion(
  mode: NativeCompletion['toolBatchMode'],
): SiblingVersion | undefined {
  if (mode === siblingModes[3]) return 3;
  if (mode === siblingModes[4]) return 4;
}

// Choose only for a fresh response. History always uses the recorded version.
export function proposedSiblingVersion(calls: NativeCompletion['calls']): SiblingVersion {
  return calls.some(
    (c) =>
      record(c.arguments) &&
      Array.isArray(c.arguments.edits) &&
      c.arguments.edits.some((e) => record(e) && e.op === 'patch'),
  )
    ? 4
    : 3;
}

// Keep V3 limited to writes and replacements. V4 requires an explicit
// multi-hunk or single-hunk patch. Both preserve every original edit in
// order. Ordinary patch validation still runs on the original bytes.
export function disjointEdits(calls: NativeCompletion['calls'], version: SiblingVersion = 3) {
  if (calls.length < 2 || calls.length > 8) return;
  const edits: WorkspaceEdit[] = [];
  let expectedRevisionHash: string | undefined;
  const ids = new Set<string>(),
    providers = new Set<string>();
  for (const c of calls) {
    if (
      c.name !== 'workspace_edit' ||
      c.notDeclared ||
      !c.id ||
      ids.has(c.id) ||
      !c.providerId ||
      providers.has(c.providerId)
    )
      return;
    ids.add(c.id);
    providers.add(c.providerId);
    const parsed = WorkspaceToolCallSchema.safeParse({
      name: 'workspace.edit',
      arguments: c.arguments,
    });
    if (!parsed.success || parsed.data.name !== 'workspace.edit') return;
    const args = parsed.data.arguments;
    expectedRevisionHash ??= args.expectedRevisionHash;
    if (
      args.expectedRevisionHash !== expectedRevisionHash ||
      args.edits.some(
        (e) => e.op !== 'write' && e.op !== 'replace' && !(version === 4 && e.op === 'patch'),
      ) ||
      edits.length + args.edits.length > WORKSPACE_LIMITS.edits
    )
      return;
    edits.push(...args.edits);
  }
  if (version === 4 && !edits.some((e) => e.op === 'patch')) return;
  // The ordinary validator enforces path uniqueness including case aliases.
  const combined = WorkspaceToolCallSchema.safeParse({
    name: 'workspace.edit',
    arguments: { expectedRevisionHash, edits },
  });
  if (
    combined.success &&
    combined.data.name === 'workspace.edit' &&
    Buffer.byteLength(canonicalJson(combined.data)) <= WORKSPACE_LIMITS.callBytes
  )
    return combined.data;
}

// The map only retains verified literal reads since the last commit.
export function observedTargets(
  args: unknown,
  atHead: ReadonlyMap<string, string>,
  revision: unknown,
) {
  const parsed = WorkspaceToolCallSchema.safeParse({ name: 'workspace.edit', arguments: args });
  return (
    parsed.success &&
    parsed.data.name === 'workspace.edit' &&
    parsed.data.arguments.expectedRevisionHash === revision &&
    parsed.data.arguments.edits.every((e) => atHead.get(e.path) === e.expectedHash)
  );
}

// Only a newly collected terminal Chat response may opt in. Frozen plans
// are never upgraded. Match both advertised schemas to the normal registry.
export function canGroupSiblings(
  completion: NativeCompletion,
  calls: NativeCompletion['calls'],
  request: ProviderRequest,
  issued: NonNullable<ReturnType<typeof issuedCodingChat>>,
  project: typeof receiptTools,
  version: SiblingVersion = 3,
) {
  if (
    'callPlan' in completion ||
    completion.provider !== 'openai' ||
    completion.toolBatchMode !== 'isolated-reads-v2' ||
    issued.fullRevision ||
    request.native?.provider !== 'openai' ||
    calls.length < 2
  )
    return false;
  const { packet: p, atHead } = issued;
  const ws = p.workspaceAccess;
  if (
    !record(ws) ||
    ws.partial !== false ||
    p.deliveryProgress ||
    !record(p.availableToolCallSchema) ||
    !Array.isArray(p.availableToolCallSchema.oneOf)
  )
    return false;
  const combined = disjointEdits(calls, version);
  if (!combined || !observedTargets(combined.arguments, atHead, ws.revisionHash)) return false;
  const registry = nativeToolSchemas(['workspace.edit', 'workspace.read']);
  const expected = registry.find((t) => t.name === 'workspace.edit')!.parameters;
  const wire = project(registry)!.find((t) => t.name === 'workspace.edit')!.parameters;
  const declared = p.availableToolCallSchema.oneOf.filter(
    (t) => t?.properties?.name?.const === 'workspace.edit',
  );
  const tools = request.native.body.tools;
  if (
    declared.length !== 1 ||
    !isDeepStrictEqual(declared[0].properties.arguments, expected) ||
    !Array.isArray(tools)
  )
    return false;
  const onWire = tools.filter((t) => t?.name === 'workspace_edit');
  if (onWire.length !== 1 || !isDeepStrictEqual(expandedChatEdit(onWire[0].parameters), wire))
    return false;
  const items = completion.items.filter((x): x is Row => record(x) && x.type === 'function_call');
  if (items.length !== calls.length || items.length !== completion.calls.length) return false;
  for (const [i, item] of items.entries()) {
    const original = completion.calls[i]!;
    if (
      item.name !== original.name ||
      item.call_id !== original.providerId ||
      typeof item.arguments !== 'string' ||
      hasDuplicateJsonKeys(item.arguments) ||
      (item.status !== undefined && item.status !== 'completed')
    )
      return false;
    try {
      if (!isDeepStrictEqual(JSON.parse(item.arguments), original.arguments)) return false;
    } catch {
      return false;
    }
  }
  return true;
}
