import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson } from '../../contracts/src/canonical-json.js';

type Row = Record<string, unknown>;
const record = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const defaults = 'omittedToolObservationDefaults';
const shared = [
  'authorizationVersion',
  'contractVersion',
  'inputVersion',
  'manifestHash',
  'revisionHash',
  'resultRevisionHash',
  'workspaceId',
  'snapshotId',
];
const workspace = ['workspace.read', 'workspace.list', 'workspace.edit'];
const project = ['project.list', 'project.read'];
const unchanged = (r: Row) => r.name === 'workspace.read' || r.name === 'workspace.list';

function eligible(row: Row, packet: Row) {
  const tool = row.name;
  if (typeof tool !== 'string' || (!project.includes(tool) && !workspace.includes(tool)))
    return false;
  const working = workspace.includes(tool);
  const grant = working ? packet.workspaceAccess : packet.projectSnapshotAccess;
  if (
    !record(grant) ||
    grant.state !== 'ACTIVE' ||
    !Array.isArray(grant.allowedTools) ||
    !grant.allowedTools.includes(tool) ||
    !digest(row.receiptArtifactHash) ||
    !digest(row.artifactHash) ||
    !digest(row.manifestHash) ||
    typeof row.requestId !== 'string' ||
    !row.requestId ||
    row.requestId.length > 160 ||
    row.status !== 'OK' ||
    typeof row.snapshotId !== 'string' ||
    !row.snapshotId ||
    row.snapshotId !== grant.snapshotId ||
    row.authorizationVersion !== grant.authorizationVersion ||
    row.contractVersion !== packet.contractVersion ||
    row.inputVersion !== packet.inputVersion ||
    Object.keys(row).some(
      (k) =>
        !shared.includes(k) &&
        ![
          'requestId',
          'name',
          'status',
          'artifactHash',
          'receiptArtifactHash',
          'navigation',
        ].includes(k),
    )
  )
    return false;
  if (working) {
    if (
      row.workspaceId !== grant.id ||
      !digest(row.revisionHash) ||
      !digest(row.resultRevisionHash) ||
      (unchanged(row) && row.revisionHash !== row.resultRevisionHash)
    )
      return false;
  } else if (
    row.manifestHash !== grant.manifestHash ||
    'workspaceId' in row ||
    'revisionHash' in row ||
    'resultRevisionHash' in row
  )
    return false;
  if (!('navigation' in row)) return true;
  const n = row.navigation;
  return (
    record(n) &&
    Object.keys(n).length === 9 &&
    n.strategy === 'literal-prefix-v1' &&
    n.authority === 'untrusted-source-evidence' &&
    n.complete === false &&
    typeof n.preview === 'string' &&
    // A zero-byte preview can still have a recall target with nonempty bytes.
    !/[\p{Surrogate}]/u.test(n.preview) &&
    n.previewHash === sha(n.preview) &&
    n.previewBytes === Buffer.byteLength(n.preview) &&
    typeof n.sourceBytes === 'number' &&
    Number.isSafeInteger(n.sourceBytes) &&
    n.sourceBytes > n.previewBytes &&
    n.sourceArtifactHash === row.artifactHash &&
    n.sourceTextHash === row.artifactHash
  );
}

export function markedOmissions(packet: Row) {
  const rows = packet.omittedToolObservations;
  return (
    defaults in packet ||
    (Array.isArray(rows) &&
      rows.some(
        (r) =>
          record(r) &&
          ('resultRevisionHashFrom' in r ||
            (record(r.navigation) && 'sourceHashesFrom' in r.navigation)),
      ))
  );
}

// Only retired entries from one closed recall window participate. A previous
// workspace revision need not match the active head. Defaults are literal
// values shared by these entries, never inferred from another grant.
function compact(packet: Row, rows: Row[]) {
  const first = rows[0];
  if (!first || rows.length < 2 || !rows.every((r) => eligible(r, packet))) return;
  const fields: Row = {};
  for (const k of shared) {
    if (Object.hasOwn(first, k) && rows.every((r) => r[k] === first[k])) fields[k] = first[k];
  }
  if (!Object.keys(fields).length) return;
  const entries = rows.map((r) => {
    const copy = { ...r };
    for (const k of Object.keys(fields)) delete copy[k];
    if (unchanged(r) && 'resultRevisionHash' in copy) {
      delete copy.resultRevisionHash;
      copy.resultRevisionHashFrom = 'revisionHash';
    }
    if (record(r.navigation)) {
      const { sourceArtifactHash: _, sourceTextHash: __, ...navigation } = r.navigation;
      copy.navigation = { ...navigation, sourceHashesFrom: 'artifactHash' };
    }
    return copy;
  });
  if (
    'resultRevisionHash' in fields &&
    fields.revisionHash === fields.resultRevisionHash &&
    rows.every(unchanged)
  ) {
    delete fields.resultRevisionHash;
    fields.resultRevisionHashFrom = 'revisionHash';
  }
  // Detect shifted identities, previews and historical digests as a group.
  // This checksum does not confer authority on the untrusted navigation.
  fields.rowsHash = sha(canonicalJson(rows));
  const view = { omittedToolObservationDefaults: fields, omittedToolObservations: entries };
  if (
    Buffer.byteLength(JSON.stringify(view)) + 64 >=
    Buffer.byteLength(JSON.stringify({ omittedToolObservations: rows }))
  )
    return;
  return view;
}

export function compactOmissions(packet: Row) {
  const rows = packet.omittedToolObservations;
  if (Array.isArray(rows) && rows.every(record)) {
    try {
      return compact(packet, rows);
    } catch {
      return;
    }
  }
}

function expand(row: Row, fields: Row) {
  const restored = { ...row };
  for (const k of shared)
    if (k in fields) {
      if (k in row) return;
      restored[k] = fields[k];
    }
  if ('resultRevisionHashFrom' in row || 'resultRevisionHashFrom' in fields) {
    if (
      !unchanged(row) ||
      'resultRevisionHash' in restored ||
      ('resultRevisionHashFrom' in row && 'resultRevisionHashFrom' in fields) ||
      (row.resultRevisionHashFrom ?? fields.resultRevisionHashFrom) !== 'revisionHash'
    )
      return;
    delete restored.resultRevisionHashFrom;
    restored.resultRevisionHash = restored.revisionHash;
  }
  const n = row.navigation;
  if (record(n) && 'sourceHashesFrom' in n) {
    if (n.sourceHashesFrom !== 'artifactHash' || 'sourceArtifactHash' in n || 'sourceTextHash' in n)
      return;
    const { sourceHashesFrom: _, ...rest } = n;
    restored.navigation = {
      ...rest,
      sourceArtifactHash: row.artifactHash,
      sourceTextHash: row.artifactHash,
    };
  }
  return restored;
}

export function restoreOmissions(packet: Row) {
  const fields = packet[defaults],
    rows = packet.omittedToolObservations;
  if (!Array.isArray(rows) || !rows.every(record)) return;
  if (!markedOmissions(packet)) {
    // Without a marker, an ordinary legacy directory must remain complete.
    for (const r of rows)
      if (
        'artifactHash' in r &&
        typeof r.name === 'string' &&
        (project.includes(r.name) || workspace.includes(r.name)) &&
        (![
          'authorizationVersion',
          'inputVersion',
          'contractVersion',
          'snapshotId',
          'manifestHash',
        ].every((k) => k in r) ||
          (workspace.includes(r.name) &&
            (!('workspaceId' in r) || !('revisionHash' in r) || !('resultRevisionHash' in r))) ||
          (record(r.navigation) &&
            (!('sourceArtifactHash' in r.navigation) || !('sourceTextHash' in r.navigation))))
      )
        return;
    return packet;
  }
  if (!record(fields) || !digest(fields.rowsHash) || rows.length < 2) return;
  const result = rows.map((r) => expand(r, fields));
  if (!result.every(record)) return;
  const { omittedToolObservationDefaults: _, ...rest } = packet;
  const original = { ...rest, omittedToolObservations: result };
  const rebuilt = compactOmissions(original);
  if (
    !rebuilt ||
    !isDeepStrictEqual(fields, rebuilt.omittedToolObservationDefaults) ||
    !isDeepStrictEqual(rows, rebuilt.omittedToolObservations)
  )
    return;
  return original;
}
