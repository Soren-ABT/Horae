import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { factoryAgentMarkdown } from '../dist/packages/kernel/src/agent-md-factory.js';
const defaults = new URL('../dist/packages/kernel/agent-defaults/', import.meta.url);
mkdirSync(defaults, { recursive: true });
copyFileSync(
  new URL('../packages/kernel/agent-defaults/AGENTS.md', import.meta.url),
  new URL('AGENTS.md', defaults),
);
writeFileSync(new URL('Horae-AgentMD.md', defaults), factoryAgentMarkdown());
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
const skills = new URL('../dist/packages/knowledge/resources/', import.meta.url);
mkdirSync(skills, { recursive: true });
for (const name of ['ieee-skills.json', 'LICENSE.ieee-skills']) {
  copyFileSync(
    new URL('../packages/knowledge/resources/' + name, import.meta.url),
    new URL(name, skills),
  );
}
// Preserve the source notices alongside the staged runtime, including in desktop builds.
const notices = new URL('../dist/packages/notices/', import.meta.url);
mkdirSync(notices, { recursive: true });
for (const name of [
  'LICENSE',
  'NOTICE',
  'THIRD_PARTY_NOTICES.md',
  'packages/execution/src/vendor/LICENSE.moby-profiles',
]) {
  copyFileSync(new URL('../' + name, import.meta.url), new URL(name.split('/').pop(), notices));
}
