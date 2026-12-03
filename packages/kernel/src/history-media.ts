import { createHash } from 'node:crypto';
import {
  HISTORY_ATTACHMENT_BYTES,
  type HistoryAttachment,
} from '../../contracts/src/history-import.js';
import {
  historyObject,
  historyText,
  type HistoryFragment,
  type HistoryStats,
} from './history-source.js';
import type { ArtifactStore } from '../../storage/src/index.js';

export interface HistoryMedia {
  mimeType: string | null;
  data: string | null;
  reference: string | null;
}
const supported = new Set([
  'image',
  'input_image',
  'image_reference',
  'document',
  'input_file',
  'file',
  'attachment',
]);
const inline = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,(.+)$/isu;

function media(raw: unknown): HistoryMedia | null {
  const item = historyObject(raw);
  if (typeof item.type !== 'string' || !supported.has(item.type)) return null;
  const source = historyObject(item.source);
  const resource =
    historyText(item.image_url) ??
    historyText(historyObject(item.image_url).url) ??
    historyText(source.url) ??
    historyText(item.file_url) ??
    historyText(item.file_data) ??
    historyText(item.url);
  const parsed = resource ? inline.exec(resource) : null;
  const data =
    parsed?.[2] ?? historyText(source.data) ?? historyText(item.data) ?? historyText(item.base64);
  const reference =
    historyText(item.path) ?? historyText(item.filename) ?? (resource && !parsed ? resource : null);
  const mimeType =
    parsed?.[1] ??
    historyText(source.media_type) ??
    historyText(item.mimeType) ??
    historyText(item.media_type);
  return { data, mimeType, reference };
}

export function contentOf(fragment: HistoryFragment, stats: HistoryStats) {
  const text: string[] = [];
  const assets: HistoryMedia[] = [];
  const read = (value: unknown, readText: boolean): void => {
    const item = historyObject(value);
    if (
      ['thinking', 'reasoning', 'redacted_thinking', 'encrypted_reasoning'].includes(
        String(item.type),
      )
    ) {
      stats.omittedPrivateBlocks++;
      return;
    }
    if (
      [
        'tool_use',
        'tool_result',
        'server_tool_use',
        'function_call',
        'function_call_output',
      ].includes(String(item.type))
    ) {
      stats.omittedToolBlocks++;
      if (Array.isArray(item.content))
        for (const part of item.content) {
          const attached = media(part);
          if (attached) assets.push(attached);
        }
      return;
    }
    if (
      readText &&
      ['text', 'input_text', 'output_text'].includes(String(item.type)) &&
      typeof item.text === 'string'
    )
      text.push(item.text);
    else {
      const attached = media(item);
      if (attached) assets.push(attached);
    }
  };
  if (Array.isArray(fragment.blocks)) for (const part of fragment.blocks) read(part, true);
  else if (typeof fragment.blocks === 'string') text.push(fragment.blocks);
  return { ...fragment, assets, text: text.join('\n') };
}

export function retainHistoryMedia(
  artifacts: Pick<ArtifactStore, 'put'>,
  asset: HistoryMedia,
  fragment: Pick<HistoryFragment, 'row' | 'id'>,
  sequence: number | null,
  index: number,
): HistoryAttachment {
  const sourceMessageId = fragment.id?.slice(0, 200) ?? null;
  const id =
    'history-asset-' +
    createHash('sha256')
      .update(JSON.stringify([fragment.row.line, sourceMessageId, sequence, index]))
      .digest('hex')
      .slice(0, 40);
  const entry: HistoryAttachment = {
    id,
    line: fragment.row.line,
    sourceMessageId,
    sequence,
    mimeType: asset.mimeType?.slice(0, 128) ?? null,
    reference: asset.reference?.slice(0, 1024) ?? null,
    bytes: null,
    artifactHash: null,
    state: 'MISSING',
  };
  if (!asset.data) return entry;
  if (asset.data.length > Math.ceil(HISTORY_ATTACHMENT_BYTES / 3) * 4)
    return { ...entry, state: 'LIMIT' };
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(asset.data)) return { ...entry, state: 'MALFORMED' };
  const content = Buffer.from(asset.data, 'base64');
  if (content.length > HISTORY_ATTACHMENT_BYTES) return { ...entry, state: 'LIMIT' };
  if (
    !content.length ||
    content.toString('base64').replace(/=+$/u, '') !== asset.data.replace(/=+$/u, '')
  )
    return { ...entry, state: 'MALFORMED' };
  return {
    ...entry,
    bytes: content.length,
    state: 'RETAINED',
    artifactHash: artifacts.put(content).hash,
  };
}
