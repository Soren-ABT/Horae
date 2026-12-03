import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { EvaluationTreatment } from '../../contracts/src/evaluation-research.js';
import { createHash } from 'node:crypto';

interface Intervention {
  treatment?: EvaluationTreatment;
  treatmentHash?: string;
  disabledMemoryIds: string[];
  prefix?: { operationIds: string[]; toolIds?: string[]; eventCutoff?: number };
}
export function scopeTreatment(
  store: Store,
  taskId: string,
  scopeId: string | null,
): Intervention | null {
  const clone = store.getRecord<Intervention>('memory-evaluation-clone', taskId);
  if (!clone) return null;
  const s = clone.treatment?.scope;
  if (
    s &&
    !(
      s.kind === 'ALL' ||
      (s.kind === 'ROOT' && scopeId === null) ||
      ((s.kind === 'WORKER' || s.kind === 'HANDOFF') && s.scopeId === scopeId)
    )
  )
    return null;
  return clone;
}
export function evaluationMemoryDisabled(
  store: Store,
  taskId: string,
  scopeId: string | null,
  id: string,
  version?: string,
) {
  const state = scopeTreatment(store, taskId, scopeId);
  if (!state) return false;
  return state.treatment
    ? state.treatment.targets.some(
        (t) =>
          ['MEMORY', 'EXPERIENCE'].includes(t.kind) &&
          t.id === id &&
          (!version || t.version === version) &&
          !t.replacementHash,
      )
    : state.disabledMemoryIds.includes(id);
}
export function treatmentBlock(
  store: Store,
  taskId: string,
  scopeId: string | null,
  id: string,
  version: string,
) {
  const state = scopeTreatment(store, taskId, scopeId),
    t = state?.treatment;
  if (!t) return evaluationMemoryDisabled(store, taskId, scopeId, id, version);
  if (
    t.reread === 'BLOCK_ORIGINAL' &&
    t.targets.some((target) => {
      const entry =
        store.getRecord<{
          sources?: Array<{ artifactHash: string }>;
          sourceRefs?: Array<{ artifactHash: string }>;
        }>('task-memory', target.id) ??
        store.getRecord<{
          sourceRefs?: Array<{ artifactHash: string }>;
          sources?: Array<{ artifactHash: string }>;
        }>('project-memory', target.id) ??
        store.getRecord<{
          sourceRefs?: Array<{ artifactHash: string }>;
          sources?: Array<{ artifactHash: string }>;
        }>('personal-memory', target.id);
      return (entry?.sources ?? entry?.sourceRefs ?? []).some((s) => s.artifactHash === version);
    })
  )
    return true;
  return t.targets.some(
    (x) =>
      x.kind !== 'HANDOFF' &&
      (x.id === id || x.version === version) &&
      !x.replacementHash &&
      (x.kind !== 'SOURCE' || t.reread === 'BLOCK_ORIGINAL'),
  );
}
export function treatmentReplacement(
  store: Store,
  artifacts: ArtifactStore,
  taskId: string,
  scopeId: string | null,
  id: string,
  version: string,
) {
  const target = scopeTreatment(store, taskId, scopeId)?.treatment?.targets.find(
    (t) => t.id === id && t.version === version && t.replacementHash,
  );
  return target?.replacementHash
    ? {
        version: target.replacementHash,
        content: artifacts.read(target.replacementHash).toString('utf8'),
      }
    : null;
}
/** Remove derived prefix material as well as the original memory; user instructions stay intact. */
export function interveneContext<T extends { prompt: string; manifest?: unknown }>(
  store: Store,
  artifacts: ArtifactStore,
  taskId: string,
  scopeId: string | null,
  context: T,
): T {
  const state = scopeTreatment(store, taskId, scopeId),
    t = state?.treatment;
  if (!t?.targets.length) return context;
  const marker = scopeId ? 'CLUSTER' : 'TASK',
    start = context.prompt.indexOf('BEGIN_' + marker + '_PACKET\n'),
    end = context.prompt.indexOf('\nEND_' + marker + '_PACKET', start);
  if (start < 0 || end < 0)
    throw new HoraeError(
      'EVAL_CONTEXT_BOUNDARY',
      'Treatment requires a structured consumer packet',
    );
  const blocked = new Set<string>(),
    cacheSources = new Set<string>(),
    replacements = new Map<string, { hash: string; text: string }>();
  for (const target of t.targets) {
    // Message identity matters: another delivery may legitimately contain identical bytes.
    if (target.kind === 'HANDOFF') {
      if (target.replacementHash)
        replacements.set(target.id, {
          hash: target.replacementHash,
          text: artifacts.read(target.replacementHash).toString('utf8'),
        });
      else blocked.add(target.id);
      continue;
    }
    cacheSources.add(target.version);
    if (target.kind === 'MEMORY' || target.kind === 'EXPERIENCE') {
      const entry =
        store.getRecord<{
          sources?: Array<{ artifactHash: string }>;
          sourceRefs?: Array<{ artifactHash: string }>;
        }>('task-memory', target.id) ??
        store.getRecord<{
          sourceRefs?: Array<{ artifactHash: string }>;
          sources?: Array<{ artifactHash: string }>;
        }>('project-memory', target.id) ??
        store.getRecord<{
          sourceRefs?: Array<{ artifactHash: string }>;
          sources?: Array<{ artifactHash: string }>;
        }>('personal-memory', target.id);
      for (const source of entry?.sources ?? entry?.sourceRefs ?? []) {
        cacheSources.add(source.artifactHash);
        if (t.reread === 'BLOCK_ORIGINAL') blocked.add(source.artifactHash);
      }
    }
    if (target.kind === 'SOURCE' && t.reread === 'ALLOW_ORIGINAL') continue;
    if (target.replacementHash)
      replacements.set(target.version, {
        hash: target.replacementHash,
        text: artifacts.read(target.replacementHash).toString('utf8'),
      });
    else {
      blocked.add(target.id);
      blocked.add(target.version);
    }
  }
  // Prefix responses can quote a removed memory even if their own output hash is different.
  for (const view of store.listRecords<{
    taskId: string;
    scopeId: string | null;
    operationId: string;
    turnId: string;
    sources: Array<{ id: string; artifactHash: string }>;
  }>('runtime-context-view'))
    if (
      view.taskId === taskId &&
      view.scopeId === scopeId &&
      state!.prefix?.operationIds.includes(view.operationId) &&
      view.sources.some(
        (s) =>
          blocked.has(s.id) ||
          replacements.has(s.id) ||
          cacheSources.has(s.artifactHash) ||
          replacements.has(s.artifactHash),
      )
    ) {
      blocked.add(view.operationId);
      blocked.add(view.turnId);
      const op = store.getRecord<{ artifactHash?: string }>('operation', view.operationId);
      if (op?.artifactHash) blocked.add(op.artifactHash);
    }
  for (const tool of store.listRecords<{
    id: string;
    taskId: string;
    call: { arguments: Record<string, unknown> };
    resultArtifactHash: string | null;
    receiptArtifactHash: string | null;
  }>('user-tool-request'))
    if (
      tool.taskId === taskId &&
      state!.prefix?.toolIds?.includes(tool.id) &&
      Object.values(tool.call.arguments).some(
        (v) => typeof v === 'string' && (blocked.has(v) || cacheSources.has(v)),
      )
    )
      for (const id of [tool.id, tool.resultArtifactHash, tool.receiptArtifactHash])
        if (id) blocked.add(id);
  const clean = (value: unknown, key = ''): unknown => {
    if (Array.isArray(value)) return value.map((v) => clean(v, key)).filter((v) => v !== undefined);
    if (typeof value === 'string') {
      if (blocked.has(value)) return undefined;
      if (value.startsWith('{') || value.startsWith('[')) {
        try {
          const parsed = JSON.parse(value),
            changed = clean(parsed, key);
          return changed === undefined
            ? undefined
            : canonicalJson(changed) === canonicalJson(parsed)
              ? value
              : canonicalJson(changed);
        } catch {}
      }
      return value;
    }
    if (!value || typeof value !== 'object') return value;
    const v = value as Record<string, unknown>;
    if (key === 'artifacts' && typeof v.hash === 'string' && cacheSources.has(v.hash))
      return undefined;
    if (v.role === 'user' || v.authority === 'active-user-instruction' || key === 'rootAuthority')
      return v;
    const ids = [
      'id',
      'memoryId',
      'sourceId',
      'operationId',
      'turnId',
      'hash',
      'artifactHash',
      'version',
      'sourceArtifactHash',
      'reportArtifactHash',
    ];
    if (
      v.ref &&
      typeof v.ref === 'object' &&
      blocked.has(String((v.ref as { version?: string }).version))
    )
      return undefined;
    if (ids.some((k) => typeof v[k] === 'string' && blocked.has(v[k] as string))) return undefined;
    const replace = ids.map((k) => replacements.get(String(v[k]))).find(Boolean);
    if (replace)
      return {
        ...v,
        content: replace.text,
        ...('text' in v ? { text: replace.text } : {}),
        ...('message' in v ? { message: replace.text } : {}),
        ...('version' in v ? { version: replace.hash } : {}),
        ...('artifactHash' in v ? { artifactHash: replace.hash } : {}),
        sources: [],
        sourceBindings: [],
      };
    return Object.fromEntries(
      Object.entries(v)
        .map(([k, val]) => [k, clean(val, k)])
        .filter(([, val]) => val !== undefined),
    );
  };
  const packet = clean(
    JSON.parse(context.prompt.slice(start + ('BEGIN_' + marker + '_PACKET\n').length, end)),
  );
  const prompt =
    context.prompt.slice(0, start) +
    'BEGIN_' +
    marker +
    '_PACKET\n' +
    canonicalJson(packet) +
    context.prompt.slice(end);
  const manifest = {
    ...(context.manifest as object),
    evaluationTreatmentHash: state!.treatmentHash,
    promptHash: createHash('sha256').update(prompt).digest('hex'),
    byteLength: Buffer.byteLength(prompt),
  };
  return { ...context, prompt, manifest, ...('packet' in context ? { packet } : {}) };
}
