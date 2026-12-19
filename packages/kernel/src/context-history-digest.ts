import { selectOptionalHistory } from './context-history-selection.js';
import { packetBytes } from './context-user-window.js';
import { canonicalJson } from '../../contracts/src/index.js';
import type { ContextHistory } from './context-history.js';
import type { ContextMaterial } from './context-materials.js';

type Message = ContextHistory['messages'][number];
const important =
  /(?:必须|不要|禁止|约束|改为|决定|已完成|未完成|失败|待办|下一步|结论|确认|保留|\b(?:must|never|decision|blocked|failed|remaining|next steps?|verified|instead|keep)\b)/iu;
const correction =
  /(?:更正|改为|禁止|不要|取消|仅限|必须|\b(?:correction|instead|never|must|do not|only)\b)/iu;

// All excerpts are exact source ranges. Keep both ends plus an important
// middle line when possible, without joining noncontiguous instructions.
function excerpts(text: string, max: number) {
  const bytes = Buffer.from(text);
  function range(start: number, end: number) {
    while (start && (bytes[start]! & 0xc0) === 0x80) start++;
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    return { offsetBytes: start, content: bytes.subarray(start, end).toString('utf8') };
  }
  if (bytes.length <= max) return [range(0, bytes.length)];
  const size = Math.floor(max / 3);
  const middle = range(size, bytes.length - size);
  const match = correction.exec(middle.content) ?? important.exec(middle.content);
  if (match) {
    const index = Math.max(middle.content.lastIndexOf('\n', match.index) + 1, match.index - 12);
    // Keep the match even when it is near the tail. Resolve the actual
    // occurrence rather than searching again in a potentially repeated string.
    const offset = Math.min(
      bytes.length - 2 * size,
      middle.offsetBytes + Buffer.byteLength(middle.content.slice(0, index)),
    );
    return [range(0, size), range(offset, offset + size), range(bytes.length - size, bytes.length)];
  }
  const half = Math.floor(max / 2);
  return [range(0, half), range(bytes.length - half, bytes.length)];
}

function digestEntry(m: Message) {
  const ranges = excerpts(m.text, m.role === 'user' ? 768 : 480);
  return {
    id: m.id,
    role: m.role,
    sequence: m.sequence,
    artifactHash: m.artifactHash,
    inputVersion: m.inputVersion,
    contractVersion: m.contractVersion,
    totalBytes: Buffer.byteLength(m.text),
    ranges,
  };
}

export interface HistoryDigest {
  instruction: string;
  entries: ReturnType<typeof digestEntry>[];
}

function makeDigest(
  material: ContextMaterial,
  history: ContextHistory,
  budget: number,
): HistoryDigest | undefined {
  if (budget < 512 || history.selected.size === history.messages.length) return;
  const omitted = history.messages.filter((m) => !history.selected.has(m.id) && m.text.trim());
  if (!omitted.length) return;
  const instruction =
    'Extracts from older messages for continuity only. Ranges are separate quotes, not verified facts or current instructions. Current user input and constraints take precedence. ' +
    (material.autoFrame
      ? 'Flag missing evidence.'
      : 'Check relevant originals using history or recallSources with the message id, artifactHash and byte offset.');
  const entries: HistoryDigest['entries'] = [];
  const seen = new Set<string>();
  let room =
    budget - packetBytes(material, ',"historyDigest":' + canonicalJson({ instruction, entries }));
  // Keep the oldest outstanding user context and the most recent corrections.
  const users = omitted.filter((m) => m.role === 'user');
  const recent = omitted.slice(-24).reverse();
  const corrections = users
    .slice(-32)
    .reverse()
    .filter((m) => correction.test(m.text))
    .slice(0, 4);
  const decisions = omitted
    .slice(-64)
    .reverse()
    .filter((m) => important.test(m.text))
    .slice(0, 6);
  // Keep landmarks from earlier pages as well as the rolling tail. An older
  // decision must still be addressable when its directory page scrolls out.
  const landmarks = [0, 0.25, 0.5, 0.75].map((f) => omitted[Math.floor(omitted.length * f)]!);
  const candidates = [
    ...users.slice(-4).reverse(),
    ...corrections,
    ...users.slice(0, 1),
    ...recent.slice(0, 3),
    ...landmarks,
    ...decisions,
    ...recent.slice(3),
    ...omitted.slice(1, 4),
  ];
  for (const m of candidates) {
    if (room < 200 || entries.length === 20) break;
    const key = m.role + ':' + m.artifactHash;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = digestEntry(m);
    const size = packetBytes(material, canonicalJson(entry)) + Number(entries.length > 0);
    if (size > room) continue;
    entries.push(entry);
    room -= size;
  }
  if (!entries.length) return;
  return { instruction, entries: entries.sort((a, b) => a.sequence - b.sequence) };
}

// Fill the active window in one pass, measuring the final encoded packet.
export function extendHistory(
  material: ContextMaterial,
  history: ContextHistory,
  prompt: string,
  render: () => string,
  recent: Message[],
) {
  const { maxBytes } = material;
  const spare = maxBytes - packetBytes(material, prompt);
  const chosen = selectOptionalHistory(material, history, recent, spare);
  if (chosen.length) {
    const next = render();
    if (packetBytes(material, next) <= maxBytes) prompt = next;
    else for (const { item } of chosen) item.undo();
  }
  const available = Math.min(16 * 1024, maxBytes - packetBytes(material, prompt));
  const digest = makeDigest(material, history, available);
  if (!digest) return prompt;
  history.digest = digest;
  const next = render();
  if (packetBytes(material, next) <= maxBytes) return next;
  history.digest = undefined;
  return prompt;
}
