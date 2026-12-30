import { createHash } from 'node:crypto';
import { hasDuplicateJsonKeys } from '../../contracts/src/json-member-keys.js';
import { record, type Row } from './coding-chat-packets.js';

type Snapshot = { index: number; path: string; text: string; hash: string };

function snapshot(data: Row, index: number): Snapshot | undefined {
  const p = data.payload;
  if (
    !record(p) ||
    p.kind !== 'read' ||
    typeof p.path !== 'string' ||
    typeof p.text !== 'string' ||
    p.offsetBytes !== 0 ||
    data.truncated !== false ||
    p.bytesRead !== Buffer.byteLength(p.text) ||
    Buffer.byteLength(p.text) < 256 ||
    /[\0\p{Surrogate}]/u.test(p.text)
  )
    return;
  const hash = createHash('sha256').update(p.text).digest('hex');
  if (JSON.stringify(data.sourceRefs) !== JSON.stringify([{ artifactHash: hash }])) return;
  return { index, path: p.path, text: p.text, hash };
}

// Check the notice attached to this batch, including when replaying an old
// transcript. Later steps can add unrelated reminders or code reviews.
function permitsReference(input: unknown[], first: number) {
  let end = first;
  while (end < input.length) {
    const output = input[end];
    if (!record(output) || output.type !== 'function_call_output') break;
    end++;
  }
  const next = input[end];
  if (!record(next) || next.role !== 'user') return true;
  if (typeof next.content !== 'string' || hasDuplicateJsonKeys(next.content)) return false;
  try {
    const step: unknown = JSON.parse(next.content);
    const point = record(step) && step.codingCheckpoint;
    return (
      record(point) &&
      point.authority === 'guidance-only' &&
      point.repeatedReads === 0 &&
      typeof point.changedFilesInLatestEdit === 'number' &&
      point.changedFilesInLatestEdit > 0 &&
      point.changedFilesInLatestEdit === point.matchingWholeFiles &&
      typeof point.next === 'string' &&
      point.next.startsWith('Read-back confirms contents only.') &&
      !('reviews' in point || 'diagnostics' in point || 'deletedFilesExcluded' in point)
    );
  } catch {
    return false;
  }
}

// The two reads are separate facts. Share *only* equal text from a literal
// project read. The working copy still needs its own authorized read at its
// exact revision, a file hash and byte range. Settlement then replays both
// complete results against their respective immutable receipts.
export function projectReadbacks(
  input: unknown[],
  rows: readonly Row[],
  restore: boolean,
  keepLiteral?: (i: number) => boolean,
) {
  const refs = new Set<number>();
  if (
    !rows.some((row) => row.name === 'project.read') ||
    !rows.some((row) => row.name === 'workspace.read')
  )
    return { items: input, refs };
  const items = input.slice();
  const sources = new Map<string, Snapshot>();
  const changed = new Set<string>();
  let index = 0;
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (!record(item) || item.type !== 'function_call_output') continue;
    // A simple prefix has one ordered receipt per call. Stop on a failed,
    // unexecuted or grouped transaction rather than guessing the next index.
    const row = rows[index];
    if (!row || row.status !== 'OK' || typeof item.output !== 'string') break;
    let data: unknown;
    try {
      data = JSON.parse(item.output);
    } catch {
      break;
    }
    if (!record(data) || data.status !== 'OK' || 'sameTransactionAs' in data || data.atomicEdit)
      break;
    const n = index++;
    if (row.name === 'workspace.edit') {
      if (!Array.isArray(data.updated) || !data.updated.every((p) => typeof p === 'string')) break;
      for (const path of data.updated) changed.add(path);
      continue;
    }
    if (row.name === 'project.read') {
      const prior = snapshot(data, n);
      if (prior && !sources.has(prior.path) && !hasDuplicateJsonKeys(item.output))
        sources.set(prior.path, prior);
      continue;
    }
    if (
      row.name !== 'workspace.read' ||
      !record(data.payload) ||
      data.truncated !== false ||
      ('headFrom' in data
        ? 'manifestHashAndRevisionHashFrom' in data ||
          typeof data.headFrom !== 'number' ||
          !Number.isSafeInteger(data.headFrom) ||
          data.headFrom < 0 ||
          data.headFrom >= n
        : typeof data.manifestHashAndRevisionHashFrom !== 'string')
    )
      continue;
    const p = data.payload;
    const source = typeof p.path === 'string' && sources.get(p.path);
    if (
      !source ||
      changed.has(source.path) ||
      p.kind !== 'read' ||
      p.offsetBytes !== 0 ||
      p.bytesRead !== Buffer.byteLength(source.text) ||
      JSON.stringify(data.sourceRefs) !== JSON.stringify([{ artifactHash: source.hash }])
    )
      continue;
    if (!permitsReference(input, i)) continue;
    const header = { bytesRead: p.bytesRead, kind: 'read', offsetBytes: 0, path: source.path };
    const plain = JSON.stringify({ ...data, payload: { ...header, text: source.text } });
    const compact = JSON.stringify({
      ...data,
      payload: {
        ...header,
        textMatchesProjectRead: 'projectToolObservations[' + source.index + '].payload.text',
      },
    });
    if (item.output !== (restore ? compact : plain) || keepLiteral?.(n)) continue;
    items[i] = { ...item, output: restore ? plain : compact };
    refs.add(n);
  }
  return { items, refs };
}
