/**
 * Call only after JSON.parse succeeds, while the original wire text is still
 * available. JSON.parse replaces repeated members with their last value.
 * Scan strings iteratively so long escaped file bodies do not grow the stack.
 */
export function hasDuplicateJsonKeys(text: string): boolean {
  const objects: Set<string>[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') objects.push(new Set());
    else if (text[i] === '}') objects.pop();
    else if (text[i] === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
      const end = i + 1;
      let next = end;
      while (next < text.length && text.charCodeAt(next) <= 32) next++;
      if (text[next] !== ':') continue;
      const keys = objects.at(-1)!;
      const key: string = JSON.parse(text.slice(start, end));
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}
