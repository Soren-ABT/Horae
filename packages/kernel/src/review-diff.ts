/** A complete unified change with common leading and trailing context collapsed. */
export function reviewDiff(previous: string, proposed: string, name: string): string {
  if (previous === proposed) return '';
  const left = previous.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const right = proposed.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  let end = 0;
  while (
    end < left.length - start &&
    end < right.length - start &&
    left.at(-1 - end) === right.at(-1 - end)
  )
    end++;
  const from = Math.max(0, start - 3);
  const removed = left.slice(start, left.length - end);
  const added = right.slice(start, right.length - end);
  const before = left.slice(from, start);
  const after = left.slice(left.length - end, left.length - end + Math.min(end, 3));
  const lines = (prefix: string, source: string[]) =>
    source
      .map(
        (line) => prefix + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n'),
      )
      .join('');
  const leftCount = before.length + removed.length + after.length;
  const rightCount = before.length + added.length + after.length;
  return (
    '--- previous/' +
    name +
    '\n+++ proposed/' +
    name +
    '\n@@ -' +
    (leftCount ? from + 1 : from) +
    ',' +
    leftCount +
    ' +' +
    (rightCount ? from + 1 : from) +
    ',' +
    rightCount +
    ' @@\n' +
    lines(' ', before) +
    lines('-', removed) +
    lines('+', added) +
    lines(' ', after)
  );
}
