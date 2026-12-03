import { createHash } from 'node:crypto';
import type { HistoryAttachment, HistoryImportReport } from '../../contracts/src/history-import.js';
import { USER_TASK_LIMITS } from '../../contracts/src/user-task-shared.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import { HoraeError } from '../../contracts/src/index.js';
import { claudeHistory, codexHistory, readHistoryRows } from './history-source.js';
import { contentOf, retainHistoryMedia } from './history-media.js';

type Content = ReturnType<typeof contentOf>;
const textKey = ({ role, text }: Content) =>
  createHash('sha256').update(role).update('\0').update(text).digest('hex');
function removeMirrors(messages: Content[]): Content[] {
  const authored = new Map<string, Content[]>();
  for (const message of messages)
    if (!message.legacy && message.text) {
      const key = textKey(message);
      const same = authored.get(key) ?? [];
      same.push(message);
      authored.set(key, same);
    }
  return messages.filter((message) => {
    if (!message.legacy || !message.text) return true;
    const same = authored.get(textKey(message));
    const neighbor = same?.find(({ row }) => Math.abs(row.line - message.row.line) <= 16);
    if (!neighbor) return true;
    for (const asset of message.assets)
      if (
        !neighbor.assets.some(
          (known) => known.reference === asset.reference && known.data === asset.data,
        )
      )
        neighbor.assets.push(asset);
    return false;
  });
}

function truncateUtf8(text: string, max: number) {
  const bytes = Buffer.from(text);
  return bytes.length <= max
    ? text
    : new TextDecoder().decode(bytes.subarray(0, max), { stream: true });
}

export function normalizeHistory(
  artifacts: Pick<ArtifactStore, 'put'>,
  original: Buffer,
  format: 'auto' | HistoryImportReport['sourceFormat'],
) {
  const { stats, rows, lines, sourceFormat, compression } = readHistoryRows(original, format);
  const source = sourceFormat === 'codex' ? codexHistory(rows, stats) : claudeHistory(rows, stats);
  const fragments = removeMirrors(
    source.fragments.map((fragment) => contentOf(fragment, stats)),
  ).filter((entry) => entry.text.trim() || entry.assets.length);
  if (!fragments.length)
    throw new HoraeError(
      'HISTORY_NO_MESSAGES',
      'No public messages or attachments could be imported',
    );
  const goal = truncateUtf8(
    fragments.find((f) => f.role === 'user' && f.text.trim())?.text.trim() ??
      'Review the imported conversation.',
    26000,
  );
  const kept: Content[] = [];
  let remaining = 8 * 1024 * 1024;
  for (let i = fragments.length - 1; i >= 0; i--) {
    const fragment = fragments[i]!;
    if (kept.length >= USER_TASK_LIMITS.messages - 1 || remaining < 4096) {
      stats.omittedMessages++;
      stats.omittedAttachments += fragment.assets.length;
      continue;
    }
    const text = fragment.text.trim() || '［原会话中的附件］';
    const selected = truncateUtf8(text, Math.min(remaining, USER_TASK_LIMITS.messageBytes));
    if (selected !== text) stats.omittedMessages++;
    remaining -= Buffer.byteLength(selected);
    kept.push({ ...fragment, text: selected });
  }
  kept.reverse();
  const attachments: HistoryAttachment[] = [];
  const messages = kept.map((fragment, index) => {
    const sequence = index + 1;
    for (const [assetIndex, asset] of fragment.assets.entries()) {
      if (attachments.length >= 64) {
        stats.omittedAttachments++;
        continue;
      }
      const attachment = retainHistoryMedia(artifacts, asset, fragment, sequence, assetIndex);
      if (attachment.state !== 'RETAINED') stats.omittedAttachments++;
      attachments.push(attachment);
    }
    return { sequence, role: fragment.role, text: fragment.text };
  });
  const partial = Object.entries(stats).some(
    ([name, value]) => name !== 'invalidLines' && typeof value === 'number' && value > 0,
  );
  return {
    goal,
    messages,
    report: {
      ...stats,
      lines,
      sourceFormat,
      compression,
      sourceId: source.id?.slice(0, 200) ?? null,
      importedMessages: messages.length,
      attachments,
      state: partial ? ('PARTIAL' as const) : ('COMPLETE' as const),
    },
  };
}
