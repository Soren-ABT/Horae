import { gunzipSync, zstdDecompressSync } from 'node:zlib';
import { HoraeError } from '../../contracts/src/index.js';
import {
  HISTORY_UNPACKED_BYTES,
  type HistoryImportReport,
} from '../../contracts/src/history-import.js';

export type HistoryRecord = Record<string, unknown>;
export interface HistoryRow {
  line: number;
  value: HistoryRecord;
}
export type HistoryStats = Pick<
  HistoryImportReport,
  | 'invalidCount'
  | 'invalidLines'
  | 'offBranch'
  | 'omittedMessages'
  | 'omittedToolBlocks'
  | 'omittedPrivateBlocks'
  | 'missingParents'
  | 'omittedAttachments'
>;
export interface HistoryFragment {
  row: HistoryRow;
  role: 'user' | 'assistant';
  id: string | null;
  blocks: unknown;
  legacy?: boolean;
}
export const historyObject = (value: unknown): HistoryRecord =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as HistoryRecord) : {};
export const historyText = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;
const supported = new Set([
  'session_meta',
  'response_item',
  'event_msg',
  'compacted',
  'turn_context',
]);

function unpack(bytes: Buffer) {
  if (bytes[0] === 0x1f && bytes[1] === 0x8b)
    return {
      compression: 'gzip' as const,
      raw: gunzipSync(bytes, { maxOutputLength: HISTORY_UNPACKED_BYTES }),
    };
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0xfd2fb528)
    return {
      compression: 'zstd' as const,
      raw: zstdDecompressSync(bytes, { maxOutputLength: HISTORY_UNPACKED_BYTES }),
    };
  return { compression: 'none' as const, raw: bytes };
}

export function readHistoryRows(bytes: Buffer, format: 'codex' | 'claude-code' | 'auto') {
  let contents: ReturnType<typeof unpack>;
  try {
    contents = unpack(bytes);
  } catch {
    throw new HoraeError(
      'HISTORY_DECOMPRESSION_FAILED',
      'History compressed data is invalid or exceeds its limit',
    );
  }
  const { compression, raw } = contents;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const rows: HistoryRow[] = [];
  const stats: HistoryStats = {
    invalidCount: 0,
    invalidLines: [],
    offBranch: 0,
    omittedMessages: 0,
    omittedToolBlocks: 0,
    omittedPrivateBlocks: 0,
    missingParents: 0,
    omittedAttachments: 0,
  };
  let start = 0;
  let lines = 0;
  let codex = 0,
    claude = 0;
  while (start < raw.length) {
    const boundary = raw.indexOf(10, start);
    const end = boundary === -1 ? raw.length : boundary;
    const part = raw.subarray(start, end);
    start = end + 1;
    if (++lines > 200_000)
      throw new HoraeError('HISTORY_LINE_LIMIT', 'History exceeds 200,000 lines');
    try {
      const text = decoder.decode(part).trim();
      if (!text) continue;
      const value = historyObject(JSON.parse(text));
      if (typeof value.type !== 'string') throw new Error('Invalid history row');
      rows.push({ line: lines, value });
      if (supported.has(value.type)) codex++;
      else if (['user', 'assistant'].includes(value.type) && Object.hasOwn(value, 'message'))
        claude++;
    } catch {
      stats.invalidCount++;
      if (stats.invalidLines.length < 100) stats.invalidLines.push(lines);
    }
  }
  const sourceFormat = format === 'auto' ? (codex >= claude ? 'codex' : 'claude-code') : format;
  if ((sourceFormat === 'codex' ? codex : claude) === 0)
    throw new HoraeError(
      'HISTORY_FORMAT_NOT_RECOGNIZED',
      'The log has no records of the selected format',
    );
  return { compression, rows, sourceFormat, stats, lines };
}

function extractCodex(
  row: HistoryRow,
  item: HistoryRecord,
  stats: HistoryStats,
): HistoryFragment | null {
  const { role, type, content } = item;
  if (type === 'reasoning') stats.omittedPrivateBlocks++;
  if (typeof type === 'string' && /(?:tool|shell|function)_?(?:call|output|result)/u.test(type))
    stats.omittedToolBlocks++;
  if (type !== 'message' || (role !== 'user' && role !== 'assistant')) return null;
  return { row, role, id: historyText(item.id), blocks: content };
}

export function codexHistory(rows: HistoryRow[], stats: HistoryStats) {
  const sourceId = rows.find(({ value }) => value.type === 'session_meta')?.value.payload;
  const id =
    historyText(historyObject(historyObject(sourceId).meta).id) ??
    historyText(historyObject(sourceId).id);
  const compact = rows.findLastIndex(
    ({ value }) =>
      value.type === 'compacted' && Array.isArray(historyObject(value.payload).replacement_history),
  );
  const fragments: HistoryFragment[] = [];
  if (compact >= 0) {
    stats.offBranch += rows
      .slice(0, compact)
      .filter(({ value }) => value.type === 'response_item').length;
    const boundary = rows[compact]!;
    for (const candidate of historyObject(boundary.value.payload)
      .replacement_history as unknown[]) {
      const item = historyObject(candidate);
      const message = extractCodex(
        boundary,
        Object.hasOwn(item, 'item') ? historyObject(item.item) : item,
        stats,
      );
      if (message) fragments.push(message);
    }
  }
  for (const row of rows.slice(compact + 1)) {
    const payload = historyObject(row.value.payload);
    if (row.value.type === 'response_item') {
      const message = extractCodex(
        row,
        Object.hasOwn(payload, 'item') ? historyObject(payload.item) : payload,
        stats,
      );
      if (message) fragments.push(message);
    } else if (row.value.type === 'event_msg') {
      const role =
        payload.type === 'user_message'
          ? 'user'
          : payload.type === 'agent_message'
            ? 'assistant'
            : null;
      if (!role) continue;
      const text = historyText(payload.message) ?? historyText(payload.text);
      const assets = Array.isArray(payload.local_images) ? payload.local_images : [];
      if (!text && !assets.length) continue;
      const blocks = [
        ...(text ? [{ type: 'text', text }] : []),
        ...assets.map((asset) => ({
          type: 'image_reference',
          path: historyText(asset) ?? historyText(historyObject(asset).path),
        })),
      ];
      fragments.push({ row, role, id: historyText(payload.id), blocks, legacy: true });
    }
  }
  return { id, fragments };
}

export function claudeHistory(rows: HistoryRow[], stats: HistoryStats) {
  const history = rows.filter(({ value }) => value.isSidechain !== true);
  stats.offBranch += rows.length - history.length;
  const ids = new Map(
    history.flatMap((row) =>
      typeof row.value.uuid === 'string' ? [[row.value.uuid, row] as const] : [],
    ),
  );
  const sourceId =
    history.map(({ value }) => historyText(value.sessionId)).find((value) => value !== null) ??
    null;
  const isMessage = ({ value }: HistoryRow) => value.type === 'user' || value.type === 'assistant';
  const parentId = (row: HistoryRow) =>
    historyText(row.value.logicalParentUuid) ?? historyText(row.value.parentUuid);
  const explicitlyNamed = history.findLast(
    ({ value }) => value.type === 'summary' && typeof value.leafUuid === 'string',
  );
  const latest = history.findLast(isMessage);
  const explicit = explicitlyNamed ? ids.get(explicitlyNamed.value.leafUuid as string) : undefined;
  const leaf = explicit && (!latest || explicitlyNamed!.line >= latest.line) ? explicit : latest;
  const active = new Set<HistoryRow>();
  if (leaf && typeof leaf.value.uuid === 'string' && history.some(parentId)) {
    let next: HistoryRow | undefined = leaf;
    while (next && !active.has(next)) {
      active.add(next);
      const parent = parentId(next);
      if (!parent) {
        next = undefined;
        break;
      }
      next = ids.get(parent);
      if (!next) stats.missingParents++;
    }
    if (next) stats.missingParents++;
  }
  const fragments: HistoryFragment[] = [];
  for (const row of history) {
    const { value } = row;
    if (!isMessage(row) && value.type !== 'attachment') continue;
    if (active.size && !active.has(row)) {
      stats.offBranch++;
      continue;
    }
    if (value.isMeta === true || value.isApiErrorMessage === true) {
      stats.omittedMessages++;
      continue;
    }
    const blocks =
      value.type === 'attachment'
        ? [historyObject(value.attachment)]
        : historyObject(value.message).content;
    fragments.push({
      row,
      role: value.type === 'assistant' || value.isCompactSummary === true ? 'assistant' : 'user',
      id: historyText(value.uuid),
      blocks,
    });
  }
  return { id: sourceId, fragments };
}
