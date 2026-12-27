import { isDeepStrictEqual } from 'node:util';
import { canonicalJson } from '../../contracts/src/canonical-json.js';
import { completeFilePayload, observationBound } from './coding-checkpoint.js';
import { layoutObservations } from './coding-observation-layout.js';
import { recallSchemas, restoreRecallSchemas } from './coding-chat-schemas.js';

type Row = Record<string, unknown>;
const record = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const active = (r: Row) => r.name === 'workspace.read' && r.currentVersion === true;

// A single-packet Chat window can contain many distinct reads at the same
// workspace head. Keep the identity, receipt, status, currency, authority
// and all literal file bytes on each row. Never borrow a field from history.
function checked(packet: Row, restore: boolean) {
  const ws = packet.workspaceAccess;
  const rows = packet.projectToolObservations;
  const omitted = packet.omittedToolObservations;
  if (
    packet.mode !== 'coding' ||
    packet.version !== 1 ||
    packet.scopeId ||
    !record(packet.rootAuthority) ||
    !record(ws) ||
    ws.state !== 'ACTIVE' ||
    !Array.isArray(ws.allowedTools) ||
    !ws.allowedTools.includes('workspace.read') ||
    !ws.allowedTools.includes('workspace.edit') ||
    typeof ws.id !== 'string' ||
    !ws.id ||
    typeof ws.snapshotId !== 'string' ||
    !ws.snapshotId ||
    !digest(ws.manifestHash) ||
    !digest(ws.revisionHash) ||
    ![ws.authorizationVersion, packet.contractVersion, packet.inputVersion].every(
      Number.isSafeInteger,
    ) ||
    !Array.isArray(rows) ||
    !rows.every(record) ||
    !Array.isArray(omitted) ||
    !Array.isArray(packet.recalledToolRequestIds) ||
    packet.recalledToolRequestIds.length ||
    'sourceRecallPages' in packet
  )
    return;

  const defaults: Row = {
    manifestHash: ws.manifestHash,
    revisionHash: ws.revisionHash,
    resultRevisionHash: ws.revisionHash,
    snapshotId: ws.snapshotId,
    workspaceId: ws.id,
    authorizationVersion: ws.authorizationVersion,
    inputVersion: packet.inputVersion,
    contractVersion: packet.contractVersion,
  };
  if (
    restore
      ? !isDeepStrictEqual(packet.currentWorkspaceReadDefaults, defaults)
      : 'currentWorkspaceReadDefaults' in packet
  )
    return;
  const ids = new Set<string>();
  for (const r of [...rows, ...omitted]) {
    if (!record(r) || typeof r.requestId !== 'string' || !r.requestId || ids.has(r.requestId))
      return;
    ids.add(r.requestId);
  }
  const next = rows.slice();
  const literal = new Set<number>();
  const links = new Map<number, number>();
  for (const [i, r] of rows.entries()) {
    if (!active(r)) {
      // A row stripped of version metadata cannot shed its read type or
      // currency and thereby escape restoration.
      if (
        !['authorizationVersion', 'contractVersion', 'inputVersion'].every((k) =>
          Object.hasOwn(r, k),
        )
      )
        return;
      continue;
    }
    const copy: Row = { ...r };
    for (const [name, value] of Object.entries(defaults)) {
      if (restore ? name in r : r[name] !== value) return;
      if (restore) copy[name] = value;
      else delete copy[name];
    }
    const original = restore ? copy : r;
    if (
      !observationBound(original, packet, ws) ||
      r.recalled !== false ||
      typeof r.required !== 'boolean'
    )
      return;
    if ('contentReference' in r) {
      const ref =
        typeof r.contentReference === 'string' &&
        /^projectToolObservations\[(0|[1-9][0-9]*)\]\.content$/.exec(r.contentReference);
      if (!ref || 'content' in r || r.required) return;
      links.set(i, Number(ref[1]));
    } else {
      // A canonical result may appear literally in the Chat message. Validate
      // the exact byte representation before the local read-loop sees it.
      if (restore && record(copy.content)) {
        try {
          const text = JSON.stringify(copy.content);
          if (canonicalJson(copy.content) !== text) return;
          copy.content = text;
        } catch {
          return;
        }
      }
      if (!completeFilePayload(original)) return;
      if (!restore && typeof r.content === 'string') {
        try {
          const body: unknown = JSON.parse(r.content);
          if (record(body) && JSON.stringify(body) === r.content && canonicalJson(body) === r.content)
            copy.content = body;
        } catch {
          // Preserve the original string if canonicalization is unavailable.
        }
      }
      literal.add(i);
    }
    next[i] = copy;
  }
  if (links.size + literal.size < 2) return;
  for (const [i, j] of links)
    if (j<=i || !literal.has(j) || rows[i]!.resultArtifactHash !== rows[j]!.resultArtifactHash) return;
  return { defaults, next };
}

// Two active grants for the same snapshot can carry one turn-specific
// capability digest. Keep the stable grant fields ahead of assistant history.
const capability = 'sharedCapabilityManifestHash';
const shared = '@shared';
function marked(packet: Row) {
  return capability in packet || [packet.workspaceAccess, packet.projectSnapshotAccess].some(
    (grant) => record(grant) && grant.capabilityManifestHash === shared,
  );
}
function matchingGrants(packet: Row) {
  const ws = packet.workspaceAccess, project = packet.projectSnapshotAccess;
  if (!record(ws) || !record(project) || project.state !== 'ACTIVE' ||
      project.authorizationVersion !== ws.authorizationVersion ||
      !digest(project.manifestHash) || project.manifestHash !== ws.baseManifestHash ||
      typeof project.snapshotId !== 'string' || !project.snapshotId ||
      project.snapshotId !== ws.baseSnapshotId) return;
  return { ws, project };
}

export function codingRecallLayout(packet: Row) {
  if (marked(packet)||'optionalProposalItemTypes' in packet) return;
  packet = layoutObservations(packet, false)?.packet ?? packet;
  const group = checked(packet, false);
  if (!group) return;
  const grants = matchingGrants(packet);
  const share = grants && digest(grants.ws.capabilityManifestHash) &&
    grants.ws.capabilityManifestHash === grants.project.capabilityManifestHash;
  const ordered: Row = Object.create(null);
  for (const [key, value] of Object.entries(recallSchemas(packet))) {
    if (key === 'observationFieldsFromContent' || key === 'projectToolObservations') {
      ordered.currentWorkspaceReadDefaults = group.defaults;
      if (share) {
        ordered.projectSnapshotAccess = { ...grants.project, capabilityManifestHash: shared };
        ordered.workspaceAccess = { ...grants.ws, capabilityManifestHash: shared };
      }
      if ('messageDefaults' in packet && !('earlierMessages' in packet)) {
        ordered.messageDefaults = packet.messageDefaults;
        ordered.messages = packet.messages;
      }
    }
    if (share && (key === 'projectSnapshotAccess' || key === 'workspaceAccess')) continue;
    ordered[key] = key === 'projectToolObservations' ? group.next : value;
  }
  if (share) ordered[capability] = grants.ws.capabilityManifestHash;
  return ordered;
}

export function restoreRecallLayout(packet: Row) {
  if (!('currentWorkspaceReadDefaults' in packet)) return marked(packet) ? undefined : packet;
  const group = checked(packet, true);
  if (!group) return;
  const { currentWorkspaceReadDefaults: _, ...copy } = packet;
  if (marked(packet)) {
    const capabilityManifestHash = packet[capability];
    const grants = matchingGrants(packet);
    if (!grants || !digest(capabilityManifestHash) || grants.ws.capabilityManifestHash !== shared ||
        grants.project.capabilityManifestHash !== shared) return;
    copy.projectSnapshotAccess = { ...grants.project, capabilityManifestHash };
    copy.workspaceAccess = { ...grants.ws, capabilityManifestHash };
    delete copy[capability];
  }
  return restoreRecallSchemas({ ...copy, projectToolObservations: group.next });
}
