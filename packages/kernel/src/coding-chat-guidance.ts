import { isDeepStrictEqual } from 'node:util';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { factoryDocument, readAgentMd } from './agent-md-documents.js';
import type { AgentMdRef } from '../../contracts/src/agent-md.js';
import { record, type ChatPacket, type Row } from './coding-chat-packets.js';

type Section = { title: string; id: string; content: string };
export type EditGuide = (layer: Row, id?: 'check-blocked' | 'edit') => Section | undefined;

// The tool grant can already rule out execution at the start of an edit.
// Only the standard public rule from the pinned run is eligible. The hash in
// the prompt must never become a general artifact lookup.
export function editGuide(
  store: Pick<Store, 'getRecord'>,
  artifacts: Pick<ArtifactStore, 'read'>,
  taskId: string,
  runId: string | null | undefined,
): EditGuide {
  return (layer, id = 'check-blocked') => {
    if (!runId || layer.origin !== 'builtin') return;
    try {
      const run = store.getRecord<{ taskId: string; sources: AgentMdRef[] }>('agentmd-run', runId);
      const ref = run?.sources[0];
      if (
        run?.taskId !== taskId ||
        run.sources.length !== 1 ||
        !ref ||
        ref.origin !== 'builtin' ||
        ref.hash !== layer.hash ||
        ref.name !== layer.name ||
        ref.format === 'transcript' ||
        ref.preferenceBytes
      )
        return;
      if (id === 'edit' && ref.hash !== factoryDocument().hash) return;
      const doc = readAgentMd(artifacts, ref);
      const entry = doc.sections.get(id);
      const standard = factoryDocument().sections.get(id);
      if (
        !entry ||
        !standard ||
        entry.hash !== standard.hash ||
        entry.title !== standard.title ||
        !isDeepStrictEqual(entry.rule, standard.rule) ||
        entry.rule.load !== 'when' ||
        !entry.rule.signals?.includes(id === 'edit' ? 'edit-requested' : id)
      )
        return;
      return {
        id,
        title: entry.title,
        content: doc.bytes.subarray(entry.start, entry.end).toString('utf8'),
      };
    } catch {
      // Optional reuse must not prevent the normal per-turn instructions.
      return;
    }
  };
}

// Put this advice under the same user-level layer, conditioned on a successful
// edit without a runtime. It conveys neither a grant nor evidence of a test.
export function limitedExecution(start: ChatPacket, lookup?: EditGuide) {
  const { p, ws } = start;
  const md = p.agentMd;
  if (
    !lookup ||
    p.executionAccess ||
    !Array.isArray(ws.allowedTools) ||
    ws.allowedTools.includes('workspace.run') ||
    !record(md) ||
    !Array.isArray(md.layers) ||
    md.layers.length !== 1
  )
    return;
  const layer = md.layers[0];
  if (
    !record(layer) ||
    !Array.isArray(layer.sections) ||
    layer.origin !== 'builtin' ||
    'afterEditWithoutExecution' in layer ||
    !layer.sections.some((s) => record(s) && s.id === 'edit') ||
    layer.sections.some((s) => !record(s) || s.id === 'check-blocked')
  )
    return;
  const section = lookup(layer);
  if (!section) return;
  return {
    agentMd: { ...md, layers: [{ ...layer, afterEditWithoutExecution: section }] },
    consume(delta: Row, old: ChatPacket, next: ChatPacket) {
      if (
        next.ws.revisionHash === old.ws.revisionHash ||
        next.p.executionAccess ||
        !next.observations
          .slice(old.observations.length)
          .some(
            (r) =>
              r.name === 'workspace.edit' &&
              r.status === 'OK' &&
              r.resultRevisionHash === next.ws.revisionHash,
          )
      )
        return;
      if (isDeepStrictEqual(delta.agentMdAppend, [{ layer: 0, sections: [section] }]))
        delete delta.agentMdAppend;
    },
  };
}

// A first edit can briefly select the stock edit rule for one turn. Project
// that exact rule beside the active turn, never as a persistent append. Keep
// the original selections and every other layer under the usual delta checks.
export function transientEditScope(first: ChatPacket, lookup?: EditGuide) {
  const initial = first.p.agentMd;
  if (
    !lookup ||
    first.p.executionAccess ||
    !Array.isArray(first.ws.allowedTools) ||
    first.ws.allowedTools.includes('workspace.run') ||
    !record(initial) ||
    !Array.isArray(initial.layers) ||
    initial.layers.length !== 1
  )
    return;
  const base = initial.layers[0];
  if (
    !record(base) ||
    base.origin !== 'builtin' ||
    !Array.isArray(base.sections) ||
    !base.sections.length ||
    base.sections.some((s) => !record(s) || s.id === 'edit' || s.id === 'check-blocked') ||
    'afterEditWithoutExecution' in base
  )
    return;
  const position = base.sections.length;
  const standard = lookup(base, 'edit');
  if (standard?.id !== 'edit') return;
  return (packet: ChatPacket) => {
    const md = packet.p.agentMd;
    const last = packet.observations.at(-1);
    if (
      packet.p.executionAccess ||
      last?.name !== 'workspace.edit' ||
      (last.status !== 'OK' && last.status !== 'CONFLICT') ||
      last.workspaceId !== packet.ws.id ||
      last.resultRevisionHash !== packet.ws.revisionHash ||
      !record(md) ||
      !Array.isArray(md.layers) ||
      md.layers.length !== 1
    )
      return;
    const layer = md.layers[0];
    if (
      !record(layer) ||
      !Array.isArray(layer.sections) ||
      !isDeepStrictEqual({ ...layer, sections: base.sections }, base) ||
      !isDeepStrictEqual(layer.sections.slice(0, position), base.sections) ||
      !isDeepStrictEqual(layer.sections[position], standard) ||
      layer.sections.slice(position + 1).some((s) => !record(s) || s.id === 'edit')
    )
      return;
    const sections = layer.sections.slice();
    sections.splice(position, 1);
    const agentMd = { ...md, layers: [{ ...layer, sections }] };
    return {
      packet: { ...packet, p: { ...packet.p, agentMd } },
      notice: { layer: 0, index: position, section: standard },
    };
  };
}
