import {
  ProjectSkillCatalogSchema,
  type ProjectSkillCatalog,
} from '../../contracts/src/project-skills.js';
import type { ProjectEntry } from '../../contracts/src/project.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import { SKILL_BYTES } from '../../contracts/src/skills.js';

export function skillMetadata(
  content: string,
): { name: string; description: string; version?: string } | null {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content.slice(0, 4_096))?.[1];
  if (!header) return null;
  const field = (name: string): string | undefined => {
    const match = new RegExp(`^${name}:[ \\t]*([^\\r\\n]*)`, 'm').exec(header);
    const raw = match?.[1]?.trim();
    if (!raw) return undefined;
    if (/^[>|][-+\d]*$/.test(raw) && match) {
      const lines = header
        .slice(match.index + match[0].length)
        .match(/^(?:\r?\n[ \t]+[^\r\n]*)+/)?.[0];
      return lines?.trim().replace(/\s+/g, ' ') || undefined;
    }
    return raw.replace(/^(?:"(.*)"|'(.*)')$/, '$1$2').trim();
  };
  const name = field('name');
  const description = field('description');
  if (!name || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name) || !description) return null;
  const version = field('version');
  return {
    name,
    description: description.slice(0, 256),
    ...(version ? { version: version.slice(0, 48) } : {}),
  };
}

/** Reads metadata from already-captured SKILL.md files. The body remains behind the scoped reader. */
export function loadProjectSkillCatalog(
  artifacts: Pick<ArtifactStore, 'read'>,
  entries: readonly ProjectEntry[],
  source: Omit<ProjectSkillCatalog, 'version' | 'owner' | 'items'>,
): ProjectSkillCatalog | undefined {
  const files = entries.filter(
    (entry) =>
      (entry.path === 'SKILL.md' ||
        /^skills\/[a-z0-9][a-z0-9-]{0,63}\/SKILL\.md$/.test(entry.path)) &&
      entry.size > 0 &&
      entry.size <= SKILL_BYTES,
  );
  const items: ProjectSkillCatalog['items'] = [];
  const names = new Set<string>();
  for (const file of files.slice(0, 32)) {
    try {
      const original = artifacts.read(file.artifactHash);
      if (original.length !== file.size) continue;
      const card = skillMetadata(new TextDecoder('utf-8', { fatal: true }).decode(original));
      if (!card || names.has(card.name)) continue;
      names.add(card.name);
      items.push({
        ...card,
        version: card.version ?? file.artifactHash.slice(0, 12),
        path: file.path,
        artifactHash: file.artifactHash,
      });
      if (items.length === 12) break;
    } catch {
      // A missing or malformed optional skill cannot replace a known original.
    }
  }
  return items.length
    ? ProjectSkillCatalogSchema.parse({ version: 1, owner: 'PROJECT', ...source, items })
    : undefined;
}
