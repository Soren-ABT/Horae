import type { IconName } from './icons.js';

/** Commands are supplied by existing UI navigation callbacks, never model/tool execution. */
export interface SearchCommand {
  id: string;
  label: string;
  keywords?: string[];
  enabled?: boolean;
  reason?: string;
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

export function filterCommands(commands: readonly SearchCommand[], query: string): SearchCommand[] {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return commands.filter((command) => {
    const text = [command.label, ...(command.keywords ?? [])].join(' ').toLocaleLowerCase();
    return words.every((word) => text.includes(word));
  });
}
