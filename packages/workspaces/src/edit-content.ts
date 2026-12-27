import type { WorkspaceEdit } from '../../contracts/src/workspace.js';
import { preserveFileStyle, styledText, text } from './manifest.js';

/** Include overlaps ("aa" occurs twice in "aaa"). On repetitive input a prefix
 * table avoids comparing a long needle again at every byte of the file. */
function countMatches(source: string, needle: string, first: number): number {
  if (first < 0 || !needle.length) return 0;
  if (source.indexOf(needle, first + 1) < 0) return 1;
  const prefix = new Uint32Array(needle.length);
  function advance(length: number, char: string) {
    while (length && needle[length] !== char) length = prefix[length - 1]!;
    return needle[length] === char ? length + 1 : length;
  }
  for (let i = 1; i < needle.length; i++) prefix[i] = advance(prefix[i - 1]!, needle[i]!);
  let count = 1;
  let length = prefix[needle.length - 1]!;
  for (let i = first + needle.length; i < source.length; i++) {
    length = advance(length, source[i]!);
    if (length === needle.length) {
      count++;
      length = prefix[length - 1]!;
    }
  }
  return count;
}

type Conflict = {
  matched: false;
  count: number;
  hunk?: number;
  overlaps?: number;
  splitCRLF?: true;
};
type Candidate = { matched: true; bytes: Buffer | null } | Conflict;

export function replacementConflictMessage(editNumber: number, failure: Conflict): string {
  const { count, hunk, overlaps, splitCRLF } = failure;
  const subject = 'Edit ' + editNumber + ' in the batch' + (hunk ? ', hunk ' + hunk : '');
  if (overlaps)
    return (
      subject +
      ' overlaps hunk ' +
      overlaps +
      '. Combine the affected region into one hunk against the original file. Nothing was applied.'
    );
  if (splitCRLF)
    return (
      subject +
      ' splits a CRLF line ending. Include the full line ending in oldText. Nothing was applied.'
    );
  return count === 0
    ? subject +
        ' found no oldText (0 matches). Re-read the original file with workspace.read and copy the exact text, including whitespace. Use the original line endings for mixed files.'
    : subject +
        ' found ' +
        count +
        ' matches for oldText, counting overlaps. Include more surrounding lines in oldText to identify one occurrence and preserve that context in newText.';
}

function locate(source: string, pureCRLF: boolean, needle: string) {
  let at = source.indexOf(needle);
  // A leading LF in a pure CRLF file is only half a line break.
  if (
    pureCRLF &&
    !needle.includes('\r') &&
    needle.includes('\n') &&
    (at < 0 || needle.startsWith('\n'))
  ) {
    needle = needle.replaceAll('\n', '\r\n');
    at = source.indexOf(needle);
  }
  return { at, end: at + needle.length, count: countMatches(source, needle, at) };
}

function replacements(
  edit: Extract<WorkspaceEdit, { op: 'replace' | 'patch' }>,
  original: string,
  previous: Buffer,
): Candidate {
  const source = original.replace(/^\uFEFF/, '');
  const crlf = source.includes('\r\n');
  const mixed = crlf && /(?:^|[^\r])\n|\r(?!\n)/.test(source);
  const hunks = edit.op === 'patch' ? edit.hunks : [edit];
  const ranges: { at: number; end: number; newText: string; number: number }[] = [];
  // Resolve every hunk before assembling output. A replacement must never
  // introduce a match for a later hunk or change which occurrence it selects.
  for (const [index, hunk] of hunks.entries()) {
    const { at, end, count } = locate(source, crlf && !mixed, hunk.oldText);
    if (count !== 1)
      return edit.op === 'patch'
        ? { matched: false, count, hunk: index + 1 }
        : { matched: false, count };
    // Only a whole line ending can be removed. locate already expands LF
    // in pure CRLF files. Never infer an ending from a mixed source.
    if (source.slice(at - 1, at + 1) === '\r\n' || source.slice(end - 1, end + 1) === '\r\n')
      return edit.op === 'patch'
        ? { matched: false, count, hunk: index + 1, splitCRLF: true }
        : { matched: false, count, splitCRLF: true };
    const conflict = ranges.find((range) => at < range.end && end > range.at);
    if (conflict) return { matched: false, count, hunk: index + 1, overlaps: conflict.number };
    ranges.push({ at, end, newText: hunk.newText, number: index + 1 });
  }
  const parts = [];
  let from = 0;
  for (const { at, end, newText } of ranges.sort((a, b) => a.at - b.at)) {
    parts.push(source.slice(from, at), newText);
    from = end;
  }
  const content = parts.join('') + source.slice(from);
  // Do not strip a second leading U+FEFF from a verified no-op.
  if (content === source) return { matched: true, bytes: Buffer.from(previous) };
  if (!mixed) {
    // The full-file formatter consumes one BOM. Restore the header first
    // when the original body itself starts with U+FEFF.
    const whole = source.startsWith('\uFEFF') ? '\uFEFF' + content : content;
    return { matched: true, bytes: preserveFileStyle(Buffer.from(whole), previous) };
  }
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  return { matched: true, bytes: Buffer.from(bom + content) };
}

/** Materialize the exact candidate bytes without touching the project directory or storing blobs. */
// A copy always has an absent destination. Its bytes must be supplied
// separately, from the source entry in the pinned immutable manifest.
export function editedContent(edit: WorkspaceEdit, previous?: Buffer, source?: Buffer): Candidate {
  if (edit.op === 'copy') {
    if (previous !== undefined || !source) return { matched: false, count: 0 };
    text(source);
    return { matched: true, bytes: source };
  }
  const original = previous && text(previous);
  if (edit.op === 'delete') return { matched: true, bytes: null };
  if (edit.op === 'append') {
    if (previous === undefined || original === undefined) return { matched: false, count: 0 };
    let suffix = styledText(edit.content, original);
    // The previous chunk may end halfway through a CRLF pair.
    if (original.endsWith('\r') && edit.content.startsWith('\n') && suffix.startsWith('\r\n'))
      suffix = suffix.slice(1);
    return { matched: true, bytes: Buffer.concat([previous, Buffer.from(suffix, 'utf8')]) };
  }
  if (edit.op === 'replace' || edit.op === 'patch') {
    if (original === undefined || previous === undefined) return { matched: false, count: 0 };
    return replacements(edit, original, previous);
  }
  // A full write preserves the original leading BOM. If the body did not
  // change, keep mixed line endings instead of manufacturing a revision.
  if (
    edit.op === 'write' &&
    original !== undefined &&
    edit.content.replace(/^\uFEFF/, '') === original.replace(/^\uFEFF/, '')
  )
    return { matched: true, bytes: Buffer.from(original, 'utf8') };
  const bytes = Buffer.from(edit.content, 'utf8');
  return { matched: true, bytes: previous ? preserveFileStyle(bytes, previous) : bytes };
}
