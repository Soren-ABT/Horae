import type { IconName } from './icons.js';

/** Commands are supplied by existing UI navigation callbacks, never model/tool execution. */
export interface SearchCommand {
  id: string;
  label: string;
  keywords?: string[];
  enabled?: boolean;
  reason?: string;
  /** Short secondary copy, distinct from an unavailable action's reason. */
  detail?: string;
  /** Keyboard shortcut shown on the command's row, e.g. the palette's quick actions. */
  shortcut?: string;
  icon?: IconName;
  invoke: () => void;
}

export function createCommandRegistry(commands: readonly SearchCommand[]): SearchCommand[] {
  const ids = new Set<string>();
  return commands.map((command) => {
    if (!command.id.trim() || !command.label.trim() || ids.has(command.id))
      throw new Error('Search commands require distinct IDs and nonempty labels.');
    ids.add(command.id);
    return { ...command, ...(command.keywords ? { keywords: [...command.keywords] } : {}) };
  });
}

function normalized(input: string) {
  return input.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
}

/** Prefer a direct action to an incidental word in a long settings description.
 * Ties and the empty query keep the order supplied by the current workspace. */
export function filterCommands(commands: readonly SearchCommand[], query: string): SearchCommand[] {
  const text = normalized(query);
  if (!text) return [...commands];
  const words = text.split(' ');
  const matches: { command: SearchCommand; rank: number }[] = [];
  for (const command of commands) {
    const label = normalized(command.label);
    const shortcut = normalized(command.shortcut ?? '');
    const aliases = [command.id, ...(command.keywords ?? [])].map(normalized);
    const searchable = [label, shortcut, ...aliases].join(' ');
    if (!words.every((word) => searchable.includes(word))) continue;
    const rank =
      label === text || shortcut === text
        ? 0
        : label.startsWith(text)
          ? 1
          : label.endsWith('· ' + text)
            ? 2
            : label.includes(text)
              ? 3
              : aliases.includes(text)
                ? 4
                : words.every((word) => label.includes(word))
                  ? 5
                  : 6;
    matches.push({ command, rank });
  }
  return matches.sort((a, b) => a.rank - b.rank).map((match) => match.command);
}
