import { hasDuplicateJsonKeys } from '../../contracts/src/json-member-keys.js';
import { WorkspaceToolCallSchema } from '../../contracts/src/workspace.js';
import type { ChatPair } from './coding-chat-batch.js';
import { record, type Row } from './coding-chat-packets.js';
import { completeFilePayload } from './coding-checkpoint.js';
import { validEditRejection } from './coding-chat-rejections.js';

// A fact about the skipped batch, not a current allowance. Old receipts
// stay byte-identical after the host's one-turn recovery notice expires.
export function recoveryFact(index: number, first: boolean) {
  return JSON.stringify({
    status: 'FAILED',
    reason: 'READ_ALREADY_VISIBLE',
    reuse: index,
    ...(first && {
      atRefusal: 'Batch skipped. No repeats left. A duplicate may stop the run. History only.',
    }),
  });
}

// Reject a moved, partial or fabricated reference before pairing the next
// output. Read evidence must be a direct literal in the issued request, at
// the revision current when this particular batch was refused.
export function validRecoveryFacts(
  pairs: readonly ChatPair[],
  rows: readonly Row[],
  calls: readonly Row[],
  outputs: readonly string[],
  messages: readonly Row[] = [],
) {
  try {
    const facts: unknown[] = outputs.map((text) => JSON.parse(text));
    if (!validEditRejection(facts, calls, outputs, messages)) return false;
    // Detect an incomplete fact even if both markers were removed or their
    // member names were JSON-escaped. File payloads cannot supply facts.
    if (
      !facts.some(
        (v) =>
          record(v) &&
          !('payload' in v) &&
          (v.reason === 'READ_ALREADY_VISIBLE' || 'reuse' in v || 'atRefusal' in v),
      )
    )
      return true;
    let first = 0;
    for (let i = pairs.length - 1; i >= 0; i--) {
      if (rows[i]?.name === 'workspace.edit' && rows[i]?.status === 'OK') {
        first = i + 1;
        break;
      }
    }
    return (
      calls.length === facts.length &&
      calls.every((call, i) => {
        const data = facts[i];
        if (
          !record(data) ||
          typeof data.reuse !== 'number' ||
          !Number.isSafeInteger(data.reuse) ||
          data.reuse < first ||
          data.reuse >= pairs.length ||
          outputs[i] !== recoveryFact(data.reuse, i === 0) ||
          call.name !== 'workspace_read' ||
          typeof call.arguments !== 'string' ||
          hasDuplicateJsonKeys(call.arguments)
        )
          return false;
        const read = WorkspaceToolCallSchema.safeParse({
          name: 'workspace.read',
          arguments: JSON.parse(call.arguments),
        });
        if (!read.success || read.data.name !== 'workspace.read') return false;
        const row = rows[data.reuse];
        const literal: unknown = JSON.parse(pairs[data.reuse]!.output);
        if (
          !row ||
          row.name !== 'workspace.read' ||
          row.status !== 'OK' ||
          !record(literal) ||
          !record(literal.payload)
        )
          return false;
        // Full support for both the original envelope and its literal payload projection.
        const file = completeFilePayload(row);
        const { path, offsetBytes, maxBytes } = read.data.arguments;
        return (
          !!file &&
          file.path === path &&
          offsetBytes === 0 &&
          Buffer.byteLength(file.text) <= maxBytes &&
          literal.payload.path === path &&
          literal.payload.text === file.text
        );
      })
    );
  } catch {
    return false;
  }
}
