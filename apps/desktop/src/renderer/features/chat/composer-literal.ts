/** A completion inside a Markdown example should stay part of the example. */
export function insideComposerCode(draft: string): boolean {
  if (!draft.includes('\x60') && !draft.includes('~~~')) return false;
  let fence = '';
  for (const [, ticks, tail] of draft.matchAll(/^ {0,3}(\x60{3,}|~{3,})(.*)$/gm)) {
    if (fence) {
      if (ticks?.startsWith(fence) && !tail?.trim()) fence = '';
    } else if (ticks && !(ticks.startsWith('\x60') && tail?.includes('\x60'))) {
      fence = ticks;
    }
  }
  if (fence) return true;

  // Only consider inline backticks on the current line. A stray tick in
  // previous prose must not disable completion for the rest of the draft.
  let inline = '';
  const line = draft.slice(draft.lastIndexOf('\n') + 1);
  for (const [ticks] of line.matchAll(/\\.|\x60+/g)) {
    if (ticks[0] !== '\x60') continue;
    if (!inline) inline = ticks;
    else if (inline === ticks) inline = '';
  }
  return !!inline;
}
