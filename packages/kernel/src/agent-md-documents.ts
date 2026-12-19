import { readFileSync } from 'node:fs';
import { HoraeError, type Mode } from '../../contracts/src/index.js';
import type { AgentMdRef } from '../../contracts/src/agent-md.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { factoryAgentMarkdown } from './agent-md-factory.js';
import { parseAgentMd, type AgentMdDocument } from './agent-md-parser.js';
import { combinedPersonal } from './agent-md-customization.js';

type ReadStore = Pick<Store, 'getRecord'>;
type ReadArtifacts = Pick<ArtifactStore, 'read'>;

let factory: AgentMdDocument | undefined;
export function factoryDocument() {
  if (factory) return factory;
  let bytes: Buffer | string;
  try {
    bytes = readFileSync(new URL('../agent-defaults/Horae-AgentMD.md', import.meta.url));
  } catch (error) {
    // Source checkouts generate the same manual from their local contracts.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    bytes = factoryAgentMarkdown();
  }
  return (factory = parseAgentMd(bytes));
}
export function factoryRef(): AgentMdRef {
  return { origin: 'builtin', name: 'Horae AGENTS.md', hash: factoryDocument().hash };
}
export function builtinModeGuide(mode: Mode) {
  const doc = factoryDocument(),
    section = doc.sections.get('mode-' + mode)!;
  return doc.bytes.subarray(section.start, section.end).toString('utf8').trim();
}
const documents = new WeakMap<object, Map<string, AgentMdDocument>>();
export function rememberDocument(artifacts: ReadArtifacts, doc: AgentMdDocument, key = doc.hash) {
  let cache = documents.get(artifacts);
  if (!cache) {
    cache = new Map();
    documents.set(artifacts, cache);
  }
  if (!cache.has(key) && cache.size >= 8) cache.delete(cache.keys().next().value!);
  cache.set(key, doc);
}
export function readAgentMd(artifacts: ReadArtifacts, ref: AgentMdRef) {
  if (ref.hash === factoryDocument().hash) return factoryDocument();
  const key = ref.preferenceBytes ? ref.hash + ':' + ref.preferenceBytes : ref.hash;
  const hit = documents.get(artifacts)?.get(key);
  if (hit) return hit;
  const raw = artifacts.read(ref.hash);
  const doc = ref.preferenceBytes
    ? combinedPersonal(
        parseAgentMd(raw.subarray(0, ref.preferenceBytes)),
        parseAgentMd(raw.subarray(ref.preferenceBytes)),
      )
    : parseAgentMd(raw);
  if (doc.hash !== ref.hash) throw new HoraeError('AGENT_MD_INVALID', '指令原件与保存的版本不符');
  rememberDocument(artifacts, doc, key);
  return doc;
}

export function runAgentMdSources(store: ReadStore, taskId: string, runId?: string): AgentMdRef[] {
  const current = runId ?? store.getRecord<{ runId: string | null }>('user-state', taskId)?.runId;
  const pinned =
    current && store.getRecord<{ taskId: string; sources: AgentMdRef[] }>('agentmd-run', current);
  return pinned && pinned.taskId === taskId ? pinned.sources : [factoryRef()];
}
