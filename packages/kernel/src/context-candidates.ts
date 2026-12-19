import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type {
  ContextBlock,
  ContextJob,
  ManagerReply,
} from '../../contracts/src/context-management.js';
import type { ArtifactStore } from '../../storage/src/index.js';

export const contextDigest = (value: unknown) =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');
type Obj = Record<string, any>;
export interface CompiledContext {
  prompt: string;
  manifest?: Obj;
  packet?: Obj;
}
export function contextParts(context: CompiledContext) {
  const match = context.prompt.match(
    /BEGIN_(TASK|CLUSTER|SCOPED_REASONING|CONTEXT)_PACKET\n([\s\S]*?)\nEND_\1_PACKET/,
  );
  if (!match) throw new HoraeError('CONTEXT_PACKET_MISSING', 'Compiled context has no work packet');
  return {
    packet: (context.packet ?? JSON.parse(match[2]!)) as Obj,
    manifest: context.manifest ?? {},
    marker: match[1]!,
    prefix: context.prompt.slice(0, match.index),
    suffix: context.prompt.slice(match.index! + match[0].length),
  };
}
export function contextCandidates(
  context: CompiledContext,
  artifacts: ArtifactStore,
): ContextBlock[] {
  const { packet: p, manifest: m } = contextParts(context);
  const blocks = new Map<string, ContextBlock>();
  const add = (
    kind: string,
    id: string,
    artifactHash: string,
    required = false,
    range?: { offsetBytes: number; lengthBytes: number },
    objectId?: string,
  ) => {
    if (!artifactHash || !/^[a-f0-9]{64}$/.test(artifactHash)) return;
    const blockId = `${kind}:${id}`;
    if (blocks.has(blockId)) return;
    const bytes = artifacts.read(artifactHash);
    blocks.set(blockId, {
      blockId,
      kind,
      label: id,
      artifactHash,
      required,
      offsetBytes: range?.offsetBytes ?? 0,
      lengthBytes: range?.lengthBytes ?? bytes.length,
      ...(objectId ? { objectId } : {}),
    });
  };
  for (const ref of m.sourceRefs ?? [])
    add(
      'message',
      ref.id,
      ref.artifactHash,
      (p.messages ?? []).some((x: Obj) => x.id === ref.id && x.role === 'user') ||
        (m.recalledMessageIds ?? []).includes(ref.id),
    );
  for (const row of p.messages ?? [])
    if (row.artifactHash) add('message', row.id, row.artifactHash, true);
  for (const ref of m.userSupplementSourceRefs ?? [])
    add('message', ref.id, ref.artifactHash, true);
  for (const ref of m.toolSourceRefs ?? [])
    add(
      'tool',
      ref.requestId,
      ref.resultArtifactHash,
      (p.projectToolObservations ?? []).some(
        (x: Obj) => x.requestId === ref.requestId && (x.required || x.recalled),
      ),
    );
  for (const row of p.toolResults ?? [])
    add('tool', row.requestId ?? row.artifactHash, row.artifactHash);
  for (const row of p.artifacts ?? []) add('artifact', row.hash, row.hash, true);
  for (const row of p.dependencies ?? []) {
    const version = row.selectedObject?.artifactHash ?? row.candidate?.artifactHash;
    if (version) add('candidate', row.id, version, true);
  }
  for (const row of p.objects?.refs ?? [])
    add('object', row.id, row.version, false, undefined, row.id);
  for (const row of p.procedures?.cards ?? []) add('procedure', row.version, row.version);
  for (const row of p.procedures?.receipts ?? []) add('procedure', row.version, row.version);
  for (const row of p.taskMemory?.entries ?? []) add('memory', row.id, row.version);
  for (const row of p.projectMemory?.entries ?? []) add('project-memory', row.id, row.version);
  for (const row of p.projectMemory?.personal?.entries ?? [])
    add('personal-memory', row.id, row.version);
  for (const row of p.stageHistory ?? [])
    if (row.recallEligibility === 'AUTHORIZED' && row.artifactHash)
      add('stage', row.id ?? row.stageId, row.artifactHash);
  for (const row of p.documentReadings ?? []) add('document-report', row.id, row.artifactHash);
  for (const kind of ['messages', 'tools', 'stages'])
    for (const row of p.localHistory?.[kind]?.entries ?? [])
      add(
        kind === 'messages' ? 'message' : kind === 'tools' ? 'tool' : 'stage',
        row.id ?? row.stageId,
        row.artifactHash,
      );
  return [...blocks.values()];
}

/** One decision identity for discovery, queued jobs and published selections. */
export function contextQuestion(context: CompiledContext) {
  const { packet: p } = contextParts(context);
  const frontier = p.untrustedFrontierProposal ?? p.frontier;
  const question = [
    frontier?.nextSteps?.[0],
    p.local?.goal,
    p.scope?.goal,
    p.coordination?.nextAction?.reason,
    p.rootAuthority?.goal,
    frontier?.summary,
  ].find((value) => typeof value === 'string' && value.trim());
  return {
    query: (question ?? '').trim().replace(/\s+/g, ' '),
    workId: p.local?.workId ?? null,
    planVersion: p.local?.planVersion ?? p.coordination?.plan?.version ?? null,
    localGoal: p.local?.goal ?? null,
    deliverable: p.local?.deliverable ?? null,
    obligations: p.local?.obligations ?? [],
    acceptance: p.local?.acceptance ?? [],
  };
}

export function contextTrigger(context: CompiledContext, selected: ContextBlock[] = []) {
  const { packet: p, manifest: m } = contextParts(context);
  return {
    inputVersion: p.inputVersion ?? null,
    contractVersion: p.contractVersion ?? null,
    root: p.rootAuthority ?? null,
    question: contextQuestion(context),
    scope: p.scope ? { id: p.scope.id ?? null, epoch: p.scope.epoch ?? null } : null,
    userMessages: (p.messages ?? [])
      .filter((x: Obj) => x.role === 'user' || x.from !== undefined)
      .map((x: Obj) => [x.id ?? null, x.artifactHash ?? x.text ?? null]),
    supplements: p.userSupplements ?? null,
    workspace: m.workspaceRevisionHash ?? p.workspaceRevisionHash ?? null,
    knowledge: m.knowledgeGenerationHash ?? p.knowledgeBindings ?? null,
    dependencies: (p.dependencies ?? []).map((x: Obj) => [
      x.id,
      x.selectedObject ?? x.candidate ?? null,
    ]),
    workPlanVersion: p.coordination?.plan?.version ?? p.local?.planVersion ?? null,
    currentObligations: p.coordination?.coverage ?? [],
    nextDecision: p.coordination?.nextAction ?? null,
    gaps: (p.untrustedFrontierProposal ?? p.frontier)?.unresolved ?? [],
    stage: p.collaboration
      ? [p.collaboration.phase, p.collaboration.round, p.collaboration.generation]
      : null,
    capacity:
      m.omittedMessageIds?.length || m.omittedToolRequestIds?.length
        ? [m.omittedMessageIds ?? [], m.omittedToolRequestIds ?? []]
        : null,
    selected: selected.map((x) => [x.blockId, x.artifactHash]),
  };
}

export function readContextRange(
  artifacts: ArtifactStore,
  block: ContextBlock,
  offset: number,
  length: number,
) {
  const bytes = artifacts.read(block.artifactHash),
    limit = block.offsetBytes + block.lengthBytes;
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < block.offsetBytes ||
    offset > limit ||
    limit > bytes.length ||
    length < 1
  )
    throw new HoraeError('CONTEXT_SOURCE_RANGE', 'Read is outside the authorized source range');
  if (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80)
    throw new HoraeError('CONTEXT_SOURCE_RANGE', 'Offset splits a UTF-8 character');
  let end = Math.min(limit, offset + length);
  while (end > offset && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  if (end === offset && offset < limit)
    throw new HoraeError(
      'CONTEXT_SOURCE_RANGE',
      'Read size cannot contain the next UTF-8 character',
    );
  // This is an authenticated byte range, not the beginning of a new file.
  // U+FEFF must survive even when it happens to start the selected range.
  const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    bytes.subarray(offset, end),
  );
  return {
    content,
    offsetBytes: offset,
    lengthBytes: end - offset,
    nextOffsetBytes: end < limit ? end : null,
    contentHash: createHash('sha256').update(content).digest('hex'),
  };
}

function distinctSelections(rows: Obj[], protectedIds: Set<string>) {
  const keyed = rows.map((row) => ({
    row,
    key: canonicalJson([
      row.kind,
      row.artifactHash,
      row.offsetBytes,
      row.lengthBytes ?? Buffer.byteLength(row.content ?? ''),
      row.representation,
      row.derivedFrom ?? null,
      row.document ?? null,
      row.visual ?? null,
      row.provenance ?? null,
    ]),
  }));
  const protectedKeys = new Set(
    keyed.filter(({ row }) => protectedIds.has(row.id)).map(({ key }) => key),
  );
  const seen = new Set<string>();
  return keyed.flatMap(({ row, key }) => {
    const required = protectedIds.has(row.id);
    if (!required && protectedKeys.has(key)) return [];
    const identity = required ? row.id + '\0' + key : key;
    if (seen.has(identity)) return [];
    seen.add(identity);
    return [row];
  });
}

/** Materialize selections; the model never supplies source text or replaces required obligations. */
export function compileManagedContext<T extends CompiledContext>(
  context: T,
  job: ContextJob,
  reply: Extract<ManagerReply, { action: 'PROPOSE' }>,
  artifacts: ArtifactStore,
  maxBytes: number,
): T {
  const parts = contextParts(context),
    p = structuredClone(parts.packet);
  const required = new Set(job.blocks.filter((b) => b.required).map((b) => b.blockId));
  if (parts.marker === 'TASK') {
    // The manager owns source selection, including CLEAR. Do not reinsert
    // excerpts derived from history it has intentionally removed.
    delete p.historyDigest;
    p.messages = (p.messages ?? []).filter(
      (x: Obj) => x.role === 'user' || required.has(`message:${x.id}`),
    );
    p.projectToolObservations = (p.projectToolObservations ?? []).filter(
      (x: Obj) => x.required || x.recalled,
    );
  }
  // Worker inbox, handoffs and dependencies remain intact. Only settled older observations are optional.
  if (parts.marker === 'CLUSTER') {
    const keep = p.localHistory?.requiredToolResults;
    p.toolResults = (p.toolResults ?? []).slice(
      -(Number.isSafeInteger(keep) && keep > 0 ? keep : 1),
    );
  }
  for (const field of ['taskMemory', 'projectMemory'] as const)
    if (p[field]?.entries) {
      p[field].notices = p[field].entries
        .filter((m: Obj) => m.state === 'INVALIDATED')
        .map((m: Obj) => ({ id: m.id, version: m.version, key: m.key, state: m.state }));
      // Selected content is materialized once, in managedContext, at the chosen range.
      p[field].entries = [];
    }
  if (p.projectMemory?.personal?.entries) p.projectMemory.personal.entries = [];
  const rows: Obj[] = [];
  for (const selection of reply.selection) {
    if (selection.kind === 'SUMMARY') {
      const summary = reply.summaries.find((s) => s.summaryId === selection.summaryId)!;
      const artifact = artifacts.put(summary.body);
      rows.push({
        id: summary.summaryId,
        artifactHash: artifact.hash,
        kind: 'summary',
        representation: 'SUMMARY',
        content: summary.body,
        offsetBytes: 0,
        derivedFrom: summary.sourceReads.map((id) => {
          const read = job.reads.find((r) => r.id === id)!;
          return {
            id: read.blockId,
            artifactHash: read.artifactHash,
            offsetBytes: read.offsetBytes,
            lengthBytes: read.lengthBytes,
          };
        }),
      });
    } else {
      const block = job.blocks.find((b) => b.blockId === selection.blockId);
      if (!block)
        throw new HoraeError('CONTEXT_SOURCE_UNKNOWN', 'Selection is outside the issued directory');
      if (selection.representation === 'REFERENCE')
        rows.push({
          id: block.blockId,
          kind: block.kind,
          artifactHash: block.artifactHash,
          representation: 'REFERENCE',
          offsetBytes: block.offsetBytes,
          lengthBytes: block.lengthBytes,
        });
      else {
        const range = selection.range ?? block;
        const page = readContextRange(artifacts, block, range.offsetBytes, range.lengthBytes);
        if (selection.range && page.lengthBytes !== selection.range.lengthBytes)
          throw new HoraeError(
            'CONTEXT_SOURCE_RANGE',
            'Excerpt must end on an exact UTF-8 boundary',
          );
        rows.push({
          id: block.blockId,
          kind: block.kind,
          artifactHash: block.artifactHash,
          representation: selection.representation,
          ...page,
          ...(block.derivedFrom ? { derivedFrom: block.derivedFrom } : {}),
          ...(block.document ? { document: block.document } : {}),
          ...(block.visual ? { visual: block.visual } : {}),
        });
        if (block.provenance) {
          const start = page.offsetBytes,
            end = start + page.lengthBytes;
          const spans = block.provenance.pdfSpans.flatMap((span) => {
            const left = Math.max(start, span.startBytes),
              right = Math.min(end, span.endBytes);
            return right <= left
              ? []
              : [
                  {
                    ...span,
                    startBytes: left,
                    endBytes: right,
                    pageStartBytes: span.pageStartBytes + left - span.startBytes,
                    pageEndBytes: span.pageStartBytes + right - span.startBytes,
                  },
                ];
          });
          rows.at(-1)!.provenance = {
            origin: block.provenance.origin,
            pdfSpans: spans,
            includesSyntheticSeparator:
              spans.reduce((n, s) => n + s.endBytes - s.startBytes, 0) < page.lengthBytes,
          };
        }
      }
    }
  }
  p.managedContext = {
    jobId: job.id,
    authority: 'derived-working-context-not-acceptance',
    blocks: rows,
    gaps: reply.gaps,
    recovery:
      reply.compaction.mode !== 'KEEP'
        ? [
            ...new Set([
              ...reply.compaction.restoreBlockIds,
              ...(reply.compaction.mode === 'CLEAR' ? reply.compaction.blockIds : []),
            ]),
          ].map((id) => {
            const b = job.blocks.find((b) => b.blockId === id)!;
            return {
              blockId: id,
              artifactHash: b.artifactHash,
              kind: b.kind,
              label: b.label,
              offsetBytes: b.offsetBytes,
              lengthBytes: b.lengthBytes,
              knowledge: b.knowledge ?? null,
            };
          })
        : [],
  };
  const render = () =>
    parts.prefix +
    `BEGIN_${parts.marker}_PACKET\n` +
    canonicalJson(p) +
    `\nEND_${parts.marker}_PACKET` +
    parts.suffix;
  const { managedContext: _managed, ...mandatoryPacket } = p;
  const requiredBytes = Buffer.byteLength(
    parts.prefix + canonicalJson(mandatoryPacket) + parts.suffix,
  );
  const protectedIds = new Set(reply.summaries.flatMap((s) => s.exactBlockIds));
  if (reply.compaction.mode === 'REBASE') protectedIds.add(reply.compaction.continuationSummaryId);
  p.managedContext.blocks = distinctSelections(rows, protectedIds);
  const omitted: string[] = [];
  let prompt = render();
  while (Buffer.byteLength(prompt) > maxBytes) {
    const index = p.managedContext.blocks.findLastIndex((row: Obj) => !protectedIds.has(row.id));
    if (index < 0) break;
    omitted.push(p.managedContext.blocks[index].id);
    p.managedContext.blocks.splice(index, 1);
    prompt = render();
  }
  // Exact sources and the continuation survive or the proposal is rejected atomically.
  if (Buffer.byteLength(prompt) > maxBytes)
    throw new HoraeError(
      'CONTEXT_SELECTION_CAPACITY',
      'Selected context exceeds the execution capacity',
    );
  return {
    ...context,
    ...(context.packet ? { packet: p } : {}),
    prompt,
    manifest: {
      ...parts.manifest,
      promptHash: createHash('sha256').update(prompt).digest('hex'),
      byteLength: Buffer.byteLength(prompt),
      contextJobId: job.id,
      omittedManagedBlockIds: omitted,
      contextBudget: {
        hardByteLimit: maxBytes,
        requiredBytes,
        finalPromptBytes: Buffer.byteLength(prompt),
        optionalBytes: Buffer.byteLength(canonicalJson(p.managedContext)),
      },
    },
  };
}
