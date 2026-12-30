import { disjointEdits, siblingVersion } from './coding-chat-siblings.js';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import { hasDuplicateJsonKeys } from '../../contracts/src/json-member-keys.js';
import type { NativeExchange, NativeToolCall } from '../../providers/src/native-conversation.js';
import { atomicReplacements } from './native-atomic-edits.js';
import { record, type Row } from './coding-chat-packets.js';

export type ChatExchange = NativeExchange & {
  originalUser: string;
  pointers: Record<string, string>;
  // From a verified replay plan. null means rejected before admission.
  slots?: readonly (number | null)[];
};

export type ChatPair = { call: Row; output: string; members?: Row[]; atomicEdit?: string };

// Bind the provider ids and the ordered, expanded arguments, independently
// of how the original wire spelled whitespace and receipt pins. This tag is
// a consistency check only. Permissions always come from the issued packet.
function binding(calls: NativeToolCall[]) {
  const rows = calls.map((c) => [c.providerId, c.name, c.arguments]);
  return createHash('sha256').update(canonicalJson(rows)).digest('base64url');
}
const alias = (status: string, index: number) =>
  JSON.stringify({ status, sameTransactionAs: 'projectToolObservations[' + index + ']' });

// Reduce a verified all-or-nothing batch to one observation while rendering.
// The assistant's original calls are retained, including all correlation ids.
export function sharedEdit(exchange: ChatExchange, index: number) {
  const { completion, slots, pointers, results } = exchange;
  const { calls } = completion;
  const first = results[0];
  const version = siblingVersion(completion.toolBatchMode);
  if (
    (completion.toolBatchMode !== 'atomic-replacements-v1' && !version) ||
    !first ||
    slots?.length !== calls.length ||
    !slots.every((slot) => slot === 0) ||
    !pointers[first.callId] ||
    calls.length !== results.length ||
    !calls.every(
      (c, i) =>
        c.name === 'workspace_edit' &&
        c.providerId &&
        c.id === results[i]?.callId &&
        pointers[c.id] === pointers[first.callId] &&
        results[i]!.failed === first.failed &&
        results[i]!.content === first.content,
    )
  )
    return;
  return {
    single: {
      ...exchange,
      completion: { ...completion, calls: calls.slice(0, 1) },
      slots: [0],
      results: [first],
    },
    expand(rendered: NativeExchange): NativeExchange | undefined {
      const primary = rendered.results[0]?.content;
      if (!primary || primary === first.content || rendered.results.length !== 1) return;
      let value: unknown;
      try {
        value = JSON.parse(primary);
      } catch {
        return;
      }
      const status = first.failed ? 'CONFLICT' : 'OK';
      if (!record(value) || value.status !== status) return;
      const atomicEdit = (version ? 'v' + version + '.' : '') + binding(calls);
      const content = JSON.stringify({ ...value, atomicEdit });
      const shared = alias(status, index);
      return {
        ...exchange,
        results: results.map((r, i) => ({ ...r, content: i === 0 ? content : shared })),
      };
    },
  };
}

// Called only once the complete run of function calls has exactly one output
// per id. A reference cannot cross turns, hide a read or open a new revision.
export function appendChatBatch(
  pairs: ChatPair[],
  calls: Row[],
  outputs: string[],
  refused: (s: string) => boolean,
) {
  const first = calls[0]!;
  const output = outputs[0]!;
  if (first.name === 'workspace_edit') {
    let head: unknown;
    try {
      head = JSON.parse(output);
    } catch {
      return false;
    }
    if (record(head) && 'atomicEdit' in head) {
      const { atomicEdit, ...receipt } = head;
      if (
        typeof atomicEdit !== 'string' ||
        (head.status !== 'OK' && head.status !== 'CONFLICT') ||
        output !== JSON.stringify({ ...receipt, atomicEdit }) ||
        !calls.every((c) => c.name === 'workspace_edit') ||
        !outputs.slice(1).every((s) => s === alias(String(head.status), pairs.length))
      )
        return false;
      pairs.push({
        call: first,
        output: JSON.stringify(receipt),
        members: calls.slice(),
        atomicEdit,
      });
      return true;
    }
  }
  for (const [i, item] of outputs.entries())
    if (!refused(item)) pairs.push({ call: calls[i]!, output: item });
  return true;
}

export function restoredCall(pair: ChatPair, expand: (args: unknown) => unknown) {
  try {
    const calls: NativeToolCall[] = [];
    for (const item of pair.members ?? [pair.call]) {
      const raw = String(item.arguments);
      const args: unknown = JSON.parse(raw);
      if (hasDuplicateJsonKeys(raw)) return;
      calls.push({
        id: String(item.call_id),
        providerId: String(item.call_id),
        name: String(item.name),
        arguments: item.name === 'workspace_edit' ? expand(args) : args,
      });
    }
    if (!pair.members) return calls[0];
    const version = pair.atomicEdit?.startsWith('v3.')
      ? 3
      : pair.atomicEdit?.startsWith('v4.')
        ? 4
        : undefined;
    if ((version ? 'v' + version + '.' : '') + binding(calls) !== pair.atomicEdit) return;
    const combined = version ? disjointEdits(calls, version) : atomicReplacements(calls);
    if (combined) return { ...calls[0]!, arguments: combined.arguments };
  } catch {
    // Bad JSON or an unresolved pin cannot establish an atomic receipt.
    return;
  }
}
