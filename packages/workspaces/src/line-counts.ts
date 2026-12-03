/**
 * Count-only line diff for the change card.
 *
 * The renderer has a richer LCS that returns rows with text and line numbers
 * (`apps/desktop/src/renderer/document-diff.ts`). The kernel only needs two
 * integers, and importing renderer code into the kernel would invert the layer
 * order, so the shared algorithm appears twice. That duplication is deliberate and
 * bounded: both are exact, both refuse above a budget, and neither invents a
 * count it cannot prove.
 */

export interface LineCounts {
  added: number;
  removed: number;
  /** false when either side exceeded the budget, in which case the counts are 0. */
  exact: boolean;
}

export const LINE_COUNT_LIMITS = Object.freeze({
  bytes: 262_144,
  lines: 4_000,
  /** LCS table cells; above this the answer would cost more than the summary is worth. */
  cells: 1_000_000,
});

const UNKNOWN: LineCounts = { added: 0, removed: 0, exact: false };

function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/**
 * Exact added/removed line counts, or `exact: false`.
 *
 * Returning "not exact" rather than a rough number is the point: a wrong `+N` is
 * worse than no `+N`, because the card is what a person scans to decide whether to
 * look at the diff.
 */
export function countLineChanges(before: string, after: string): LineCounts {
  const encoder = new TextEncoder();
  if (encoder.encode(before).length > LINE_COUNT_LIMITS.bytes) return UNKNOWN;
  if (encoder.encode(after).length > LINE_COUNT_LIMITS.bytes) return UNKNOWN;
  const a = splitLines(before),
    b = splitLines(after);
  if (a.length > LINE_COUNT_LIMITS.lines || b.length > LINE_COUNT_LIMITS.lines) return UNKNOWN;

  let prefix = 0,
    suffix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - suffix - 1] === b[b.length - suffix - 1]
  )
    suffix++;

  const m = a.length - prefix - suffix,
    n = b.length - prefix - suffix;
  if (m === 0 && n === 0) return { added: 0, removed: 0, exact: true };
  if (m === 0) return { added: n, removed: 0, exact: true };
  if (n === 0) return { added: 0, removed: m, exact: true };
  if ((m + 1) * (n + 1) > LINE_COUNT_LIMITS.cells) return UNKNOWN;

  const width = n + 1,
    table = new Uint16Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i--)
    for (let j = n - 1; j >= 0; j--)
      table[i * width + j] =
        a[prefix + i] === b[prefix + j]
          ? 1 + table[(i + 1) * width + j + 1]!
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);

  // Longest common subsequence of the changed middle decides both counts.
  const common = table[0]!;
  return { added: n - common, removed: m - common, exact: true };
}
