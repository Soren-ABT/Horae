import { copyFileSync, mkdirSync } from 'node:fs';
const source = new URL('../packages/kernel/context-manager/', import.meta.url);
const destination = new URL('../dist/packages/kernel/context-manager/', import.meta.url);
mkdirSync(destination, { recursive: true });
for (const name of [
  'AGENTS.md',
  'context-selection.md',
  'retrieval.md',
  'memory.md',
  'compaction.md',
])
  copyFileSync(new URL(name, source), new URL(name, destination));
