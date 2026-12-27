import { canonicalJson } from '../../contracts/src/index.js';
import { hasDuplicateJsonKeys } from '../../contracts/src/json-member-keys.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import { hasNativeDialogueFunction } from './native-dialogue-control.js';
import { normalizeNativeReportReceipt } from './native-report-receipt.js';
import { textToolCandidate } from './text-tool-proposal.js';
import { publicTextReply } from './public-text-reply.js';
import { publicReplyFrame } from '../../contracts/src/public-reply-frame.js';

/** The recorder and the settling actor must derive the same candidate from the frozen response. */
export function nativeTextCandidate(
  request: ProviderRequest,
  json: string | null,
  responseText = '',
): string | null {
  // A native tool action must come from the provider's call item. Text is transcript content.
  // A canonicalized JSON artifact cannot disclose duplicate members in the provider's original text.
  const tool = textToolCandidate(responseText || (json ?? ''), !!request.native);
  if (tool !== undefined) return tool;
  if (!request.native && request.prompt.includes('BEGIN_TASK_PACKET\n')) {
    const frame = publicReplyFrame(responseText || json || '');
    if (frame?.kind === 'echo') return null;
    const reply = frame && publicTextReply(frame, json);
    if (reply) return canonicalJson(reply);
  }
  if (json === null) return null;
  // Other root actions (cluster, recall, dialogue) also require an unambiguous
  // original object. Never authorize a separately extracted or repaired candidate.
  try {
    const wire = responseText || json;
    const text = JSON.parse(wire);
    if (hasDuplicateJsonKeys(wire) || (wire !== json && canonicalJson(text) !== json)) return null;
    // Only the declared native function can start a discussion. Quoted JSON is ordinary text.
    if (text?.kind === 'request_reasoning' && hasNativeDialogueFunction(request.native))
      return null;
  } catch {
    return null;
  }
  return normalizeNativeReportReceipt(request, json);
}
