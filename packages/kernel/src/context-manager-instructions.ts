import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';

const names = [
  'AGENTS.md',
  'context-selection.md',
  'retrieval.md',
  'memory.md',
  'compaction.md',
] as const;
export function contextManagerInstructions() {
  const files = names.map((name) => ({
    name,
    content: readFileSync(new URL(`../context-manager/${name}`, import.meta.url), 'utf8'),
  }));
  return {
    files,
    hash: createHash('sha256').update(canonicalJson(files)).digest('hex'),
    text: files.map((file) => `# ${file.name}\n${file.content}`).join('\n\n'),
  };
}
