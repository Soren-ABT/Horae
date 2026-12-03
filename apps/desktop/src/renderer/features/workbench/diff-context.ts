import type { DiffRow } from '../../document-diff.js';

type DiffPiece = { kind: 'lines' | 'fold'; start: number; end: number };

/** Keep three lines beside each change. Every range indexes the original diff. */
export function diffContextPieces(rows: DiffRow[]): DiffPiece[] {
  const pieces: DiffPiece[] = [];
  let visibleStart = 0;
  for (let start = 0; start < rows.length;) {
    if (rows[start]!.kind !== 'context') {
      start++;
      continue;
    }
    let end = start + 1;
    while (end < rows.length && rows[end]!.kind === 'context') end++;
    const from = start === 0 ? start : start + 3;
    const to = end === rows.length ? end : end - 3;
    if (to - from >= 3) {
      if (from > visibleStart) pieces.push({ kind: 'lines', start: visibleStart, end: from });
      pieces.push({ kind: 'fold', start: from, end: to });
      visibleStart = to;
    }
    start = end;
  }
  if (visibleStart < rows.length)
    pieces.push({ kind: 'lines', start: visibleStart, end: rows.length });
  return pieces;
}
