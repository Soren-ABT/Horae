import { WORKSPACE_LIMITS, type WorkspaceEdit } from '../../contracts/src/workspace.js';

/** Legacy ledgers have no prefix credit. Keep the physical count and all
 * pending reservations intact, including unreconciled and recovered writes. */
export type WriteBudget = {
  writtenBytesUsed: number;
  writtenBytesReserved: number;
  reusedPrefixBytes?: number;
};

const MiB = 1024 * 1024;
export function writeFits(budget: WriteBudget, reserve = WORKSPACE_LIMITS.writtenBytes) {
  const reused = budget.reusedPrefixBytes ?? 0;
  const physical = budget.writtenBytesUsed + budget.writtenBytesReserved + reserve;
  return (
    Number.isSafeInteger(reused) &&
    reused >= 0 &&
    reused <= budget.writtenBytesUsed &&
    physical <= 512 * MiB &&
    physical - reused <= 32 * MiB
  );
}

/** Only the authenticated final receipt proves that an append reused bytes.
 * Mixed replaces/deletes and incomplete results keep the conservative charge.
 * A create in the same batch contributes its entire body and no prefix. */
export function reusedPrefix(
  edits: readonly WorkspaceEdit[],
  written: number,
  scanned: number,
): number {
  if (
    !Number.isSafeInteger(written) ||
    !Number.isSafeInteger(scanned) ||
    scanned <= 0 ||
    written < scanned ||
    written > WORKSPACE_LIMITS.writtenBytes
  )
    return 0;
  let minimum = 0;
  let maximum = 0;
  let appended = false;
  for (const edit of edits) {
    if (edit.op === 'create') {
      const bytes = Buffer.byteLength(edit.content);
      minimum += bytes;
      maximum += bytes;
      continue;
    }
    if (edit.op !== 'append') return 0;
    appended = true;
    // styledText removes a leading BOM and preserves the destination's EOL.
    // Count only the scanned original, even if normalization grew the suffix.
    const lf = edit.content.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
    minimum += Buffer.byteLength(lf);
    maximum += Buffer.byteLength(lf.replaceAll('\n', '\r\n'));
  }
  const supplied = written - scanned;
  return appended && supplied >= minimum && supplied <= maximum ? scanned : 0;
}
