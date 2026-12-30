import type { AgentMdSettings } from '../../../../../../packages/contracts/src/agent-md.js';
import type { Mode } from '../../../shared/types.js';
import { insideComposerCode } from './composer-literal.js';

export type ReferenceSource = 'library' | 'instructions';
export type ReferenceMatch = { source: ReferenceSource; draft: string; query: string };

/** A reference is completed at the caret, never in the middle of pasted text or an address. */
export function composerReference(
  value: string,
  start: number,
  end: number,
): ReferenceMatch | null {
  if (start !== value.length || start !== end) return null;
  const at = Math.max(value.lastIndexOf('@'), value.lastIndexOf('＠'));
  if (at < 0 || end - at > 98 || (at && !/[\s，。！？；：、]/u.test(value[at - 1]!))) return null;
  const instructions = value[at + 1] === '#' || value[at + 1] === '＃';
  const query = value.slice(at + (instructions ? 2 : 1)).normalize('NFKC');
  if (!/^[\p{L}\p{N}\p{M}_\-.]*$/u.test(query)) return null;
  const draft = value.slice(0, at);
  if (insideComposerCode(draft)) return null;
  return { source: instructions ? 'instructions' : 'library', draft, query };
}

export interface ReferenceRule {
  origin: 'personal' | 'builtin';
  id: string;
  title: string;
  modes?: Mode[];
  scoped: boolean;
}

/** Keep only directory fields. Do not retain an editor body, sample or simulation result. */
export function referenceDirectory(settings: AgentMdSettings) {
  const entries: ReferenceRule[] = [];
  for (const origin of ['personal', 'builtin'] as const) {
    const source =
      origin === 'builtin'
        ? settings.builtin
        : settings.enabled && (settings.effectivePersonal ?? settings.personal);
    if (!source) continue;
    for (const section of source.sections) {
      if (section.load !== 'reference' || !/^[a-z][a-z0-9-]{0,63}$/.test(section.id)) continue;
      entries.push({
        id: section.id,
        title: section.title,
        origin,
        ...(section.modes ? { modes: section.modes } : {}),
        scoped: !!(section.roles || section.tools || section.paths || section.signals),
      });
    }
  }
  return entries;
}

export function findReferences(entries: ReferenceRule[], query: string, mode: Mode) {
  const needle = query.normalize('NFKC').toLowerCase();
  const exact: ReferenceRule[] = [],
    other: ReferenceRule[] = [];
  for (const entry of entries) {
    if (entry.modes && !entry.modes.includes(mode)) continue;
    if (entry.id === needle) exact.push(entry);
    else if (
      entry.id.includes(needle) ||
      entry.title.normalize('NFKC').toLowerCase().includes(needle)
    )
      other.push(entry);
  }
  return [...exact, ...other];
}
