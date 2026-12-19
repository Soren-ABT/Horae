import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { HoraeError } from '../../contracts/src/index.js';

let pack: { hash: string; bytes: Buffer; files: Map<string, string> } | undefined;
function resources() {
  if (!pack) {
    const bytes = readFileSync(new URL('../resources/ieee-skills.json', import.meta.url));
    pack = {
      bytes,
      hash: createHash('sha256').update(bytes).digest('hex'),
      files: new Map(Object.entries(JSON.parse(bytes.toString('utf8')) as Record<string, string>)),
    };
  }
  return pack;
}
const archived = new WeakSet<object>();
export function archiveIeeePack(
  store: Pick<import('../../storage/src/index.js').ArtifactStore, 'put'>,
) {
  if (!archived.has(store)) {
    store.put(resources().bytes);
    archived.add(store);
  }
}
export function ieeeSkillSources() {
  const { files, hash } = resources();
  return [...files]
    .filter(([path]) => /^ieee-[a-z-]+\/SKILL\.md$/.test(path))
    .map(([path, content]) => ({ path, content, hash }));
}
export function readIeeeResources(skill: string, paths: string[]) {
  const { files } = resources();
  if (!files.has(skill + '/SKILL.md')) throw new HoraeError('SKILL_INVALID', 'Unknown IEEE skill');
  return paths.map((path) => {
    const key = posix.normalize(posix.join(skill, path));
    const content = files.get(key);
    if (!content || !(key.startsWith(skill + '/') || key.startsWith('_shared/references/')))
      throw new HoraeError('SKILL_RESOURCE_UNAVAILABLE', 'Unknown resource in the selected skill');
    return { path, content };
  });
}
