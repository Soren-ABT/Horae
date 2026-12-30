import { completeFilePayload, verifiedPayload, verifiedWholeFiles } from './coding-checkpoint.js';
import { replayObservations } from './native-agent-md-history.js';
import type { ContextSourceRef } from '../../contracts/src/context-runtime.js';
type Row = Record<string, unknown>;
const record = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);

// Apply only to the parsed transport copy. Never share identities, text,
// receipts, current/stale flags of observations, or permissions across turns.
export function codingTail(current: Row, prior: readonly { packet: Row }[]) {
  const messages = current.messages;
  const defaults = {
    role: 'assistant',
    authority: 'untrusted-assistant-work',
    contractVersion: current.contractVersion,
    inputVersion: current.inputVersion,
    currentVersion: true,
  };
  if (
    !('messageDefaults' in current) &&
    Array.isArray(messages) &&
    messages.length > 1 &&
    messages.every(
      (m) =>
        record(m) &&
        typeof m.id === 'string' &&
        typeof m.text === 'string' &&
        Object.entries(defaults).every(([k, v]) => m[k] === v),
    )
  ) {
    current.messageDefaults = defaults;
    for (const m of messages) for (const k of Object.keys(defaults)) delete m[k];
  }

  // In an early unshortened exchange the next replay still shares the
  // object list. Wait until the observations already diverge before it.
  if (!prior.length || prior.some(({ packet }) => hasReference(packet)))
    objectDefaults(current.objects);
}

function hasReference(packet: Row) {
  return (
    Array.isArray(packet.projectToolObservations) &&
    packet.projectToolObservations.some((r) => record(r) && r.contentReference)
  );
}
function objectDefaults(objects: unknown) {
  if (
    !record(objects) ||
    'refDefaults' in objects ||
    !Array.isArray(objects.refs) ||
    objects.refs.length < 2
  )
    return;
  const refs = objects.refs;
  if (
    !refs.every(
      (r) =>
        record(r) &&
        r.kind === 'tool-result' &&
        r.mediaType === 'application/json' &&
        !('versionFrom' in r),
    )
  )
    return;

  // An objects.read call needs both id and version verbatim at point of use.
  objects.refDefaults = {
    kind: 'tool-result',
    mediaType: 'application/json',
  };
  for (const ref of refs) {
    delete ref.kind;
    delete ref.mediaType;
  }
}

// Keep the identity first in both an inline row and its historical reference.
// Current-only windows keep their original order across adjacent capacity cuts.
export function orderObservationIds(packet: Row) {
  if (Array.isArray(packet.projectToolObservations))
    packet.projectToolObservations = packet.projectToolObservations.map((r) =>
      record(r) && typeof r.requestId === 'string' ? { requestId: r.requestId, ...r } : r,
    );
}

const reference = 'currentPacket.projectToolObservations by requestId';
const digest = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);

// The OpenAI replay emits calls followed by their ordered results in each
// user exchange. Record the position of the next packet, where a required
// edit observation belongs. A bare or unrelated output is never sufficient.
function editOutputs(history: readonly unknown[]) {
  const seen = new Set<string>(),
    ids = new Set<string>(),
    calls: Row[] = [];
  const outputs = new Map<unknown, number>();
  let next = 0,
    turn = 0;
  for (const item of history) {
    if (!record(item)) return;
    if (item.role === 'user') {
      if (next !== calls.length) return;
      next = 0;
      calls.length = 0;
      turn++;
    } else if (item.type === 'function_call') {
      if (
        !turn ||
        next ||
        typeof item.call_id !== 'string' ||
        !item.call_id ||
        ids.has(item.call_id)
      )
        return;
      ids.add(item.call_id);
      calls.push(item);
    } else if (item.type === 'function_call_output') {
      const call = calls[next++];
      if (!call || call.call_id !== item.call_id || typeof item.output !== 'string') return;
      if (seen.has(item.output)) outputs.delete(item.output);
      else if (
        call.name === 'workspace_edit' &&
        !item.failed &&
        !call.failed &&
        (call.status === undefined || call.status === 'completed') &&
        (item.status === undefined || item.status === 'completed')
      )
        outputs.set(item.output, turn);
      seen.add(item.output);
    } else if (item.role === 'assistant' && calls.length) return;
  }
  if (next === calls.length) return outputs;
}

// A repeated receipt may occur on several turns, but a single native result
// cannot establish two different edit identities. Include malformed siblings.
function uniqueEditBodies(current: Row, prior: readonly { packet: Row }[]) {
  const owners = new Map<unknown, unknown>();
  for (const { packet } of [...prior, { packet: current }]) {
    if (!Array.isArray(packet.projectToolObservations)) continue;
    for (const r of packet.projectToolObservations) {
      if (!record(r) || r.name !== 'workspace.edit') continue;
      for (const value of [
        r.resultArtifactHash,
        typeof r.content === 'string' ? r.content : undefined,
      ]) {
        if (!value) continue;
        owners.set(
          value,
          !owners.has(value) || owners.get(value) === r.requestId ? r.requestId : null,
        );
      }
    }
  }
  return (row: Row) =>
    owners.get(row.resultArtifactHash) === row.requestId &&
    owners.get(row.content) === row.requestId;
}

function staleWorkspaceCopy(row: Row, ws: Row, outputs: ReadonlyMap<unknown, number> | undefined) {
  if (
    row.currentVersion !== false ||
    row.workspaceId !== ws.id ||
    !digest(row.revisionHash) ||
    !digest(ws.revisionHash) ||
    !digest(row.resultRevisionHash) ||
    row.resultRevisionHash === ws.revisionHash ||
    typeof row.snapshotId !== 'string' ||
    !row.snapshotId ||
    ('snapshotId' in ws && ws.snapshotId !== row.snapshotId) ||
    !digest(row.manifestHash)
  )
    return false;
  if (row.name === 'workspace.read')
    return row.revisionHash === row.resultRevisionHash && !!completeFilePayload(row);
  // Leave both the native result and the latest packet's full copy intact.
  // An evicted, truncated, failed or ambiguous native result disqualifies
  // the historical edit, even when the latest packet contains its bytes.
  if (row.name !== 'workspace.edit' || !outputs?.has(row.content)) return false;
  const change = verifiedPayload(row);
  return (
    change?.kind === 'edit' &&
    change.nextRevisionHash === row.resultRevisionHash &&
    row.revisionHash !== row.resultRevisionHash &&
    Array.isArray(change.changes) &&
    change.changes.length > 0 &&
    change.changes.every(
      (v) =>
        record(v) &&
        typeof v.path === 'string' &&
        (digest(v.afterHash) || (v.afterHash === null && digest(v.beforeHash))),
    )
  );
}

// Resolve stale reads only after all forward references have been chosen.
// candidates contains the already validated, complete and unambiguous results.
function reuseStaleReads(
  prior: readonly { packet: Row }[],
  candidates: ReadonlyMap<string, Row>,
  refs: Set<string>,
) {
  const targets = new Map<string, number | null>();
  for (const { packet } of prior) {
    if (!Array.isArray(packet.projectToolObservations)) return;
    const reads = replayObservations(packet),
      grant = packet.workspaceAccess;
    for (const row of packet.projectToolObservations) {
      if (!record(row) || typeof row.requestId !== 'string') continue;
      const id = row.requestId,
        full = candidates.get(id);
      if (!full || full.name !== 'workspace.read' || targets.get(id) === null) continue;
      // Any earlier indirection, recall, duplicate ID or contradictory binding
      // precludes a reverse reference. Preserve temporal flags at both ends.
      if (
        reads.get(id) !== row ||
        typeof packet.turnOrdinal !== 'number' ||
        typeof row.required !== 'boolean' ||
        typeof row.currentVersion !== 'boolean' ||
        !record(grant) ||
        grant.id !== row.workspaceId ||
        !digest(grant.revisionHash) ||
        grant.snapshotId !== row.snapshotId ||
        !Array.isArray(grant.allowedTools) ||
        !grant.allowedTools.includes('workspace.read') ||
        grant.authorizationVersion !== row.authorizationVersion ||
        row.currentVersion !== (row.revisionHash === grant.revisionHash) ||
        (row.currentVersion &&
          (row.snapshotId !== grant.snapshotId ||
            row.manifestHash !== grant.manifestHash ||
            !verifiedWholeFiles(packet, [row], grant).length)) ||
        JSON.stringify({ ...row, required: false, currentVersion: false }) !== JSON.stringify(full)
      )
        targets.set(id, null);
      else if (!targets.has(id)) targets.set(id, packet.turnOrdinal);
    }
  }
  for (const [id, turn] of targets) {
    if (turn === null) continue;
    const row = candidates.get(id)!;
    delete row.content;
    row.contentReference = 'projectToolObservations in turnOrdinal=' + turn + ' by requestId';
    refs.add(JSON.stringify(['read', id, row.resultArtifactHash]));
  }
}

function factorHistoryRow(row: Row, offset: number, refs: Set<string>) {
  delete row.content;
  row.contentReference = reference;
  refs.add(JSON.stringify(['history-tool', offset, row.requestId, row.resultArtifactHash]));
}

function hasHistoryAnchor(packet: Row) {
  return (
    Array.isArray(packet.projectToolObservations) &&
    packet.projectToolObservations.some((row) => record(row) && row.contentReference === reference)
  );
}

// Reuse bytes only. A now-stale workspace result must retain its old revision
// and its flags at each position. Its anchor is never evidence of a new edit.
export function factorHistoricalResults(
  current: Row,
  prior: readonly { packet: Row }[],
  refs: Set<string>,
  intactHistory: readonly unknown[],
  transcript?: { items: readonly unknown[]; credit: number },
) {
  // A sliding single-exchange window often shares the entire initial read
  // sequence. Leave it intact, and don't rewrite an unshortened prefix.
  if (!prior.length || (!transcript && prior.length < 2) || !record(current.workspaceAccess))
    return;
  const ws = current.workspaceAccess;
  const shifted = hasHistoryAnchor(prior[0]!.packet);
  const candidates = replayObservations(current);
  const last =
    Array.isArray(current.projectToolObservations) && current.projectToolObservations.at(-1);
  const afterEdit =
    transcript &&
    !intactHistory.length &&
    record(last) &&
    typeof last.requestId === 'string' &&
    candidates.get(last.requestId) === last &&
    last.name === 'workspace.edit' &&
    last.status === 'OK' &&
    last.required === true &&
    last.currentVersion === true &&
    last.workspaceId === ws.id &&
    last.resultRevisionHash === ws.revisionHash &&
    last.authorizationVersion === ws.authorizationVersion &&
    verifiedPayload(last)?.kind === 'edit';
  const outputs = editOutputs(afterEdit ? transcript.items : intactHistory);
  const uniqueEdit = uniqueEditBodies(current, prior);
  const paired = new Set<string>();
  let credit = transcript?.credit ?? 0;
  for (const [id, row] of candidates) {
    if (
      row.required !== false ||
      row.recalled !== false ||
      row.status !== 'OK' ||
      row.authority !== 'untrusted-source-evidence' ||
      row.authorizationVersion !== ws.authorizationVersion ||
      row.inputVersion !== current.inputVersion ||
      row.contractVersion !== current.contractVersion ||
      !digest(row.receiptArtifactHash) ||
      !digest(row.resultArtifactHash) ||
      (row.name === 'workspace.edit' && !uniqueEdit(row)) ||
      !(row.name === 'project.read'
        ? (shifted || credit > 0) && verifiedWholeFiles(current, [row], ws).length
        : staleWorkspaceCopy(row, ws, outputs))
    )
      candidates.delete(id);
  }
  if (!candidates.size) return;
  if (prior.length >= 2)
    prior.forEach(({ packet }, offset) => {
      if (
        (!hasHistoryAnchor(packet) && !(afterEdit && offset > 0)) ||
        !record(packet.workspaceAccess)
      )
        return;
      const eligible: { row: Row; saved: number }[] = [];
      for (const [id, row] of replayObservations(packet)) {
        const full = candidates.get(id);
        if (
          !full ||
          (row.name !== 'project.read' &&
            (('snapshotId' in packet.workspaceAccess &&
              row.snapshotId !== packet.workspaceAccess.snapshotId) ||
              (row.name === 'workspace.read' &&
                row.currentVersion &&
                'manifestHash' in packet.workspaceAccess &&
                row.manifestHash !== packet.workspaceAccess.manifestHash))) ||
          typeof row.required !== 'boolean' ||
          typeof row.currentVersion !== 'boolean' ||
          JSON.stringify({
            ...row,
            required: full.required,
            currentVersion: full.currentVersion,
          }) !== JSON.stringify(full)
        )
          continue;
        if (row.name === 'project.read') {
          if (
            !row.currentVersion ||
            !verifiedWholeFiles(packet, [row], packet.workspaceAccess).length
          )
            continue;
          if (!shifted) {
            // A later edit must not retroactively invalidate a prefix that
            // has already been replayed inline across several read turns.
            const next = prior[offset + 1]?.packet ?? current;
            if (
              row.required &&
              credit > 0 &&
              Array.isArray(next.projectToolObservations) &&
              next.projectToolObservations.some(
                (r) =>
                  record(r) &&
                  r.name === 'workspace.edit' &&
                  r.status === 'OK' &&
                  r.required === true &&
                  r.currentVersion === true,
              )
            ) {
              const { content, ...rest } = row;
              const bytes = (v: Row) => Buffer.byteLength(JSON.stringify(JSON.stringify(v)));
              const saved = bytes(row) - bytes({ ...rest, contentReference: reference });
              if (saved > 0 && saved <= credit) eligible.push({ row, saved });
            }
            continue;
          }
        } else if (row.name === 'workspace.edit') {
          if (
            !row.currentVersion ||
            (row.required ? outputs?.get(row.content) !== offset : !afterEdit || !paired.has(id)) ||
            row.resultRevisionHash !== packet.workspaceAccess.revisionHash
          )
            continue;
          paired.add(id);
        } else if (
          row.currentVersion !==
          (row.revisionHash === packet.workspaceAccess.revisionHash)
        )
          continue;
        factorHistoryRow(row, offset, refs);
      }
      // Bound any extra indirection in an intact transcript by the immutable
      // bytes promoted ahead of it. Always leave an exact current anchor.
      for (const { row, saved } of eligible.sort((a, b) => b.saved - a.saved)) {
        if (saved > credit) continue;
        credit = 0;
        factorHistoryRow(row, offset, refs);
      }
    });
  if (transcript && !intactHistory.length && (afterEdit || prior.length >= 2))
    reuseStaleReads(prior, candidates, refs);
  if (transcript && (intactHistory.length || afterEdit)) {
    // Reproduce the object layout the replayed packet had as a current
    // turn. The first packet with a read pointer still has a full list.
    let shortened = false;
    for (const { packet } of prior) {
      if (shortened) objectDefaults(packet.objects);
      shortened ||= hasReference(packet);
    }
  }
}

export function factoredSource(
  refs: ReadonlySet<string> | undefined,
  offset: number,
  source: ContextSourceRef,
) {
  if (!refs) return false;
  if (source.kind === 'message')
    return refs.has(JSON.stringify([offset, source.id, source.artifactHash]));
  return (
    source.kind === 'tool' &&
    source.contentHash === source.artifactHash &&
    refs.has(JSON.stringify(['history-tool', offset, source.id, source.artifactHash]))
  );
}
