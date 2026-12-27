import { createHash } from 'node:crypto';
import type { Task } from '../../contracts/src/index.js';

// Previously issued prompts stay intact in artifact storage. Only the provider replay view drops
// the old editable instructions. User messages and tool observations keep their original contents.
function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    /* Historical sessions may contain ordinary text. */
  }
  return undefined;
}

function withoutPacketAgentMd(text: string, taskId: string): string {
  const packet = jsonObject(text);
  if (
    !packet ||
    packet.taskId !== taskId ||
    !('rootAuthority' in packet || packet.readOnly === true)
  )
    return text;
  const layerData = packet.agentMd;
  if (
    !layerData ||
    typeof layerData !== 'object' ||
    !('layers' in layerData) ||
    !Array.isArray(layerData.layers)
  )
    return text;
  delete packet.agentMd;
  return JSON.stringify(packet);
}
function previousPacket(text: string, taskId: string): string {
  const begin = '\nBEGIN_SCOPED_REASONING_PACKET\n',
    end = '\nEND_SCOPED_REASONING_PACKET';
  if (!text.trimEnd().endsWith(end.trimStart())) return withoutPacketAgentMd(text, taskId);
  const start = text.indexOf(begin),
    finish = text.lastIndexOf(end);
  if (start < 0 || finish <= start) return text;
  const body = text.slice(start + begin.length, finish);
  const projected = withoutPacketAgentMd(body, taskId);
  return projected === body
    ? text
    : text.slice(0, start + begin.length) + projected + text.slice(finish);
}
export function historicalAgentMdPrompt(text: string, taskId: string): string {
  if (!text.includes('agentMd')) return text;
  // A retired-history envelope holds one serialized current request and a separate audit trail.
  const outer =
    text.startsWith('{') && text.includes('retiredHistory') ? jsonObject(text) : undefined;
  if (
    outer &&
    typeof outer.currentPacket === 'string' &&
    outer.retiredHistory &&
    typeof outer.retiredHistory === 'object' &&
    'authority' in outer.retiredHistory &&
    outer.retiredHistory.authority === 'public-history-extract-not-new-evidence'
  ) {
    const projected = previousPacket(outer.currentPacket, taskId);
    return projected === outer.currentPacket
      ? text
      : JSON.stringify({ ...outer, currentPacket: projected });
  }
  return previousPacket(text, taskId);
}

const replayProtocols = [
  'availableExperienceActionSchema',
  'availableMemoryUpdateSchema',
  'availableMemoryApplicationSchema',
  'availableMemoryFeedbackSchema',
  'availableProcedureProposalSchema',
  'memoryPolicy',
  'procedureProtocol',
] as const;

type RootBinding = Pick<Task, 'id' | 'inputVersion' | 'contractVersion' | 'authorizationVersion'>;
const hash = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
type Row = Record<string, unknown>;
const record = (r: unknown): r is Row => !!r && typeof r === 'object' && !Array.isArray(r);

// An ID is ambiguous even if just one occurrence has usable bytes. Count
// malformed siblings and earlier references before selecting an inline row.
export function replayObservations(packet: Row) {
  const rows = new Map<string, Row>();
  const recalled = packet.recalledToolRequestIds;
  if (
    !Array.isArray(packet.projectToolObservations) ||
    (recalled !== undefined && !Array.isArray(recalled))
  )
    return rows;
  const seen = new Set(recalled);
  for (const r of packet.projectToolObservations) {
    if (!record(r) || typeof r.requestId !== 'string' || !r.requestId) continue;
    if (seen.has(r.requestId)) rows.delete(r.requestId);
    else if (
      (r.recalled === false || r.recalled === undefined) &&
      typeof r.content === 'string' &&
      !('contentReference' in r)
    )
      rows.set(r.requestId, r);
    seen.add(r.requestId);
  }
  return rows;
}

function readGrant(packet: Row, row: Row, current = packet) {
  const workspace = typeof row.name === 'string' && row.name.startsWith('workspace.');
  const key = workspace ? 'workspaceAccess' : 'projectSnapshotAccess';
  const grant = packet[key];
  // Some older packets only encode the grant version on the observation.
  if (grant === undefined || current[key] === undefined) return grant === current[key];
  return (
    record(grant) &&
    grant.state === 'ACTIVE' &&
    grant.authorizationVersion === row.authorizationVersion &&
    grant.snapshotId === row.snapshotId &&
    grant.manifestHash === row.manifestHash &&
    (!('allowedTools' in grant) ||
      (Array.isArray(grant.allowedTools) && grant.allowedTools.includes(row.name))) &&
    (workspace
      ? typeof row.workspaceId === 'string' &&
        grant.id === row.workspaceId &&
        hash(row.revisionHash) &&
        grant.revisionHash === row.revisionHash &&
        row.resultRevisionHash === row.revisionHash
      : row.workspaceId === undefined && row.revisionHash === undefined)
  );
}

// The current wire packet must contain the entire, unmodified successful read.
// A directory preview, a page with a continuation or an equal body returned
// under a different request cannot substitute for this observation.
function completeReads(packet: Record<string, unknown>, task: RootBinding) {
  const copies = new Map<string, string>();
  if (packet.mode !== 'coding' || packet.dialogueReports) return copies;
  for (const [id, row] of replayObservations(packet)) {
    if (
      typeof row.name !== 'string' ||
      !/^(project|workspace)\.(read|list|search)$/.test(row.name) ||
      typeof row.snapshotId !== 'string' ||
      !row.snapshotId ||
      !hash(row.manifestHash) ||
      (row.required !== false && row.required !== undefined) ||
      !readGrant(packet, row) ||
      row.status !== 'OK' ||
      row.currentVersion !== true ||
      row.authority !== 'untrusted-source-evidence' ||
      row.inputVersion !== task.inputVersion ||
      row.contractVersion !== task.contractVersion ||
      row.authorizationVersion !== task.authorizationVersion ||
      !hash(row.receiptArtifactHash) ||
      !hash(row.resultArtifactHash) ||
      typeof row.content !== 'string' ||
      createHash('sha256').update(row.content).digest('hex') !== row.resultArtifactHash
    )
      continue;
    const result = jsonObject(row.content);
    if (
      result?.status === 'OK' &&
      result.truncated === false &&
      result.nextCursor === null &&
      result.nextOffsetBytes === null &&
      result.snapshotId === row.snapshotId &&
      result.manifestHash === row.manifestHash &&
      result.workspaceId === row.workspaceId &&
      result.revisionHash === row.revisionHash
    )
      copies.set(id, JSON.stringify(row));
  }
  return copies;
}

/** Only compare with the current *wire* packet. In particular, a read-only
 * transport may have already narrowed its experience-action alternatives.
 * The native session boundary binds the task's authorization version even
 * for packets that only encode authorization on individual grants. */
export function historicalProtocolProjection(current: string, task: RootBinding) {
  function root(text: string) {
    const packet = jsonObject(text);
    if (
      !packet ||
      packet.version !== 1 ||
      packet.taskId !== task.id ||
      packet.inputVersion !== task.inputVersion ||
      packet.contractVersion !== task.contractVersion ||
      !packet.rootAuthority ||
      typeof packet.rootAuthority !== 'object' ||
      Array.isArray(packet.rootAuthority) ||
      packet.scopeId ||
      packet.reasoning ||
      packet.readOnly ||
      packet.ongoingDiscussion
    )
      return;
    for (const grant of [packet, packet.workspaceAccess, packet.projectSnapshotAccess]) {
      if (
        grant &&
        typeof grant === 'object' &&
        'authorizationVersion' in grant &&
        grant.authorizationVersion !== task.authorizationVersion
      )
        return;
    }
    return packet;
  }
  const active = root(current);
  if (!active) return;
  const unchanged = replayProtocols.flatMap((key) => {
    const value = active[key];
    return value && (typeof value === 'string' || typeof value === 'object')
      ? [[key, JSON.stringify(value)] as const]
      : [];
  });
  const copies = completeReads(active, task);
  if (!unchanged.length && !copies.size && active.mode !== 'coding') return;
  return (text: string, reference?: (id: string, hash: string) => void) => {
    const prior = root(text);
    if (!prior || prior.mode !== active.mode) return text;
    let changed = false;
    // This was a one-turn recovery instruction. The original call and its
    // refusal stay in the transcript, even after a later edit changes the head.
    const recovery = prior.readRecovery;
    if (
      active.mode === 'coding' &&
      recovery &&
      typeof recovery === 'object' &&
      'reason' in recovery &&
      recovery.reason === 'READ_ALREADY_VISIBLE' &&
      'executed' in recovery &&
      recovery.executed === false
    ) {
      delete prior.readRecovery;
      changed = true;
    }
    const checkpoint = prior.codingCheckpoint;
    if (
      active.mode === 'coding' &&
      checkpoint &&
      typeof checkpoint === 'object' &&
      'format' in checkpoint &&
      checkpoint.format === 'workspace-progress-v1'
    ) {
      delete prior.codingCheckpoint;
      changed = true;
    }
    for (const [key, exact] of unchanged) {
      if (JSON.stringify(prior[key]) !== exact) continue;
      delete prior[key];
      changed = true;
    }
    if (
      reference &&
      copies.size &&
      !prior.dialogueReports &&
      (record(prior.workspaceAccess) ? prior.workspaceAccess.id : undefined) ===
        (record(active.workspaceAccess) ? active.workspaceAccess.id : undefined)
    ) {
      for (const [id, row] of replayObservations(prior)) {
        const copy = copies.get(id);
        if (
          !copy ||
          !hash(row.resultArtifactHash) ||
          !readGrant(prior, row, active) ||
          copy !== JSON.stringify(row)
        )
          continue;
        reference(id, row.resultArtifactHash);
        delete row.content;
        row.contentReference = 'currentPacket.projectToolObservations by requestId';
        changed = true;
      }
    }
    return changed ? JSON.stringify(prior) : text;
  };
}
