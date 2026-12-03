import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import type { DialogueHistoryPage } from './reasoning-dialogue-context.js';

/** The stored page stays immutable; only its visible prefix is charged to the outgoing packet. */
export function fitDialogueReadPage(
  page: DialogueHistoryPage,
  budget: number,
): DialogueHistoryPage | undefined {
  if (Buffer.byteLength(canonicalJson(page)) <= budget) return page;
  if (page.kind !== 'history' && page.kind !== 'source') return;
  const chars = page.kind === 'source' ? Array.from(page.content) : [];
  let low = 0,
    high = (page.kind === 'source' ? chars.length : page.entries.length) - 1;
  const prefix = (n: number): DialogueHistoryPage => {
    if (page.kind === 'history')
      return { ...page, entries: page.entries.slice(0, n), nextOffset: page.offset + n };
    const content = chars.slice(0, n).join('');
    const lengthBytes = Buffer.byteLength(content);
    return {
      ...page,
      content,
      lengthBytes,
      nextOffsetBytes: page.offsetBytes + lengthBytes,
      contentHash: createHash('sha256').update(content).digest('hex'),
    };
  };
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(canonicalJson(prefix(mid))) <= budget) low = mid;
    else high = mid - 1;
  }
  if (low) return prefix(low);
  if (page.kind === 'history' && page.entries[0]) {
    // An exceptionally long label must not hide its addressable source.
    const short = {
      ...page,
      entries: [{ ...page.entries[0], label: '…' }],
      nextOffset: page.offset + 1 < page.total ? page.offset + 1 : null,
    };
    if (Buffer.byteLength(canonicalJson(short)) <= budget) return short;
  }
  return undefined;
}
