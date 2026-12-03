export type DiffRow = {
  kind: 'context' | 'add' | 'remove';
  /** Original line including its line ending, so both inputs can be reconstructed exactly. */
  text: string;
  oldLine: number | null;
  newLine: number | null;
};
export type LineDiff = { status: 'ready'; rows: DiffRow[] } | { status: 'limit' };

/** Bounded exact LCS; a limit returns no approximate or invented changes. */
export function diffLines(before: string, after: string): LineDiff {
  if (
    new TextEncoder().encode(before).length > 262144 ||
    new TextEncoder().encode(after).length > 262144
  )
    return { status: 'limit' };
  const a = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const b = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  if (a.length > 4000 || b.length > 4000) return { status: 'limit' };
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
  if ((m + 1) * (n + 1) > 1000000) return { status: 'limit' };
  const width = n + 1,
    table = new Uint16Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i--)
    for (let j = n - 1; j >= 0; j--)
      table[i * width + j] =
        a[prefix + i] === b[prefix + j]
          ? 1 + table[(i + 1) * width + j + 1]!
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
  const rows: DiffRow[] = [];
  let oldLine = 1,
    newLine = 1;
  const emit = (kind: DiffRow['kind'], text: string) =>
    rows.push({
      kind,
      text,
      oldLine: kind === 'add' ? null : oldLine++,
      newLine: kind === 'remove' ? null : newLine++,
    });
  for (let i = 0; i < prefix; i++) emit('context', a[i]!);
  let i = 0,
    j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && a[prefix + i] === b[prefix + j]) {
      emit('context', a[prefix + i++]!);
      j++;
    } else if (i < m && (j === n || table[(i + 1) * width + j]! >= table[i * width + j + 1]!))
      emit('remove', a[prefix + i++]!);
    else emit('add', b[prefix + j++]!);
  }
  for (let k = suffix; k > 0; k--) emit('context', a[a.length - k]!);
  return { status: 'ready', rows };
}
