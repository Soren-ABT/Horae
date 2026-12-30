import { insideComposerCode } from './composer-literal.js';

/** Only an explicit delimiter starts skill discovery. A path, a slash alone
 * or a pasted example must never scan the current project. */
export function composerDirectory(value: string, start: number, end: number) {
  if (start !== value.length || start !== end) return null;
  const line = value.lastIndexOf('\n') + 1;
  if ((value[line] !== '/' && value[line] !== '／') || value.length - line > 132) return null;
  const match = /^\/(skills|技能|mcp) +([\p{L}\p{N}\p{M} ._-]*)$/iu.exec(
    value.slice(line).normalize('NFKC'),
  );
  if (!match) return null;
  const draft = value.slice(0, line);
  if (insideComposerCode(draft)) return null;
  const source: 'skills' | 'mcp' = match[1]!.toLowerCase() === 'mcp' ? 'mcp' : 'skills';
  return { source, draft, query: match[2]!.trim() };
}

export type DirectoryMatch = NonNullable<ReturnType<typeof composerDirectory>>;

/** Only the last line can be a command. Keep everything before the slash byte for byte. */
export function composerCommand(value: string, start: number, end: number) {
  if (start !== value.length || end !== start) return null;
  const line = value.lastIndexOf('\n') + 1;
  if ((value[line] !== '/' && value[line] !== '／') || value.length - line > 33) return null;
  const query = value.slice(line + 1).normalize('NFKC');
  if (!/^[\p{L}\p{M}\p{N}_-]*$/u.test(query)) return null;
  const draft = value.slice(0, line);
  if (insideComposerCode(draft)) return null;
  return { query: query.toLowerCase(), draft };
}

/** A command name outranks a translated label. Do not treat a path as a fuzzy command. */
export function matchingActions<T extends { command?: string; label: string }>(
  entries: readonly T[],
  query: string,
) {
  const exact: T[] = [],
    prefix: T[] = [],
    translated: T[] = [];
  for (const entry of entries) {
    if (!entry.command) continue;
    const label = entry.label.normalize('NFKC').toLowerCase();
    if (entry.command === query || label === query) exact.push(entry);
    else if (entry.command.startsWith(query)) prefix.push(entry);
    else if (label.includes(query)) translated.push(entry);
  }
  return [...exact, ...prefix, ...translated];
}

export function actionIndex(items: readonly { disabled?: boolean }[], index: number, step: -1 | 1) {
  if (index < 0 && step < 0) index = 0;
  for (let i = 0; i < items.length; i++) {
    index = (index + step + items.length) % items.length;
    if (!items[index]?.disabled) return index;
  }
  return -1;
}

/** Preserve the chosen action if fresh results insert, remove or disable a row. */
export function selectedAction(
  actions: readonly { command?: string; disabled?: boolean }[],
  command: string | undefined,
) {
  if (command !== undefined)
    return actions.findIndex((item) => item.command === command && !item.disabled);
  // Disabled notices and exact matches must not send Enter to a different action.
  return actions.length && !actions[0]?.disabled ? 0 : -1;
}
