import { canonicalJson } from '../../contracts/src/index.js';
import type { DialogueReceipt } from '../../contracts/src/reasoning-dialogue.js';
import type { directedPacket } from './directed-dialogue.js';

type Speech = { message: string; omitted?: { offset: number; end: number } };
type Recent = ReturnType<typeof directedPacket>['priorRounds'][number] & Speech;
const size = (value: unknown) => Buffer.byteLength(canonicalJson(value));

/** Offsets count Unicode code points, just like message-only readDiscussion pages. */
function fitSpeech(message: string, budget: number, maxCharacters = Infinity): Speech {
  const chars = Array.from(message);
  if (chars.length <= maxCharacters && size({ message }) <= budget) return { message };
  function excerpt(count: number) {
    const offset = Math.ceil(count / 2);
    const end = chars.length - (count - offset);
    return {
      message: chars.slice(0, offset).join('') + '…' + chars.slice(end).join(''),
      omitted: { offset, end },
    };
  }
  if (budget === Infinity) return excerpt(Math.min(maxCharacters, chars.length));
  let low = 0;
  let high = Math.min(chars.length - 1, maxCharacters);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (size(excerpt(mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  return excerpt(low);
}

export function projectPeerSpeech(message: string, previous: string | Speech, extraBytes: number) {
  const before = typeof previous === 'string' ? { message: previous } : previous;
  const budget = size(before) + Math.max(0, extraBytes);
  const result = fitSpeech(message, budget);
  return size(result) <= budget ? result : before;
}

/** Keep a recallable identity and both limits of every cut, even when the smaller seat is tight. */
export function projectRecentSpeeches(
  previews: Recent[],
  receipts: DialogueReceipt[],
  budget: number,
): Recent[] {
  const originals = new Map(receipts.map((r) => [r.turnId, r.answer.proposal.message]));
  const messages = previews.map((p) => originals.get(p.turnId)!);
  const usual = previews.map((p, i) => ({ ...p, ...fitSpeech(messages[i]!, Infinity, 2000) }));
  if (size(usual) <= budget) return usual;
  const result: Recent[] = previews.map((p, i) => ({
    ...p,
    points: [],
    replies: [],
    ...fitSpeech(messages[i]!, 0),
  }));
  let remaining = Math.max(0, budget - size(result));
  // Preserve the structured previews when affordable. Every omitted point/reply remains in its receipt.
  for (let i = result.length - 1; i >= 0; i--) {
    const row = result[i]!;
    const { points, replies } = previews[i]!;
    const delta = size(points) + size(replies) - size([]) * 2;
    if (delta <= remaining / 2) {
      Object.assign(row, { points, replies });
      remaining -= delta;
    }
  }
  for (let i = result.length - 1; i >= 0; i--) {
    const row = result[i]!;
    const oldSize = size({ message: row.message, omitted: row.omitted });
    const excerpt = fitSpeech(messages[i]!, oldSize + Math.floor(remaining / (i + 1)), 2000);
    delete row.omitted;
    Object.assign(row, excerpt);
    remaining += oldSize - size(excerpt);
  }
  return result;
}

export function expandPeerSpeech(preview: Recent, message: string, extraBytes: number) {
  const before = {
    message: preview.message,
    ...(preview.omitted ? { omitted: preview.omitted } : {}),
  };
  const view = projectPeerSpeech(message, before, extraBytes);
  delete preview.omitted;
  Object.assign(preview, view);
}
