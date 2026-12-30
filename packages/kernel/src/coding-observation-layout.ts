import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/canonical-json.js';

type Row = Record<string, unknown>;
const record = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const digest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const fields = ['snapshotId', 'manifestHash', 'workspaceId', 'revisionHash'] as const;

// Only canonical, complete, optional evidence can lose a JSON quoting layer.
// The body itself stays inline at the original index and as untrusted data.
function eligible(row: Row, body: Row, packet: Row, ws: Row) {
  if (
    row.status !== 'OK' ||
    row.required !== false ||
    row.recalled !== false ||
    row.authority !== 'untrusted-source-evidence' ||
    'contentReference' in row ||
    row.authorizationVersion !== ws.authorizationVersion ||
    row.inputVersion !== packet.inputVersion ||
    row.contractVersion !== packet.contractVersion ||
    !digest(row.resultArtifactHash) ||
    !digest(row.receiptArtifactHash) ||
    !digest(row.manifestHash) ||
    typeof row.snapshotId !== 'string' ||
    !row.snapshotId ||
    !record(body.payload) ||
    body.truncated !== false ||
    body.status !== 'OK' ||
    body.nextCursor !== null ||
    body.nextOffsetBytes !== null ||
    fields.some((k) => row[k] !== body[k])
  )
    return false;
  const page = body.payload;
  if (row.name === 'project.read' || row.name === 'project.list') {
    const s = packet.projectSnapshotAccess;
    if (
      !record(s) ||
      s.state !== 'ACTIVE' ||
      s.authorizationVersion !== ws.authorizationVersion ||
      !Array.isArray(s.allowedTools) ||
      !s.allowedTools.includes(row.name) ||
      s.snapshotId !== row.snapshotId ||
      s.manifestHash !== row.manifestHash ||
      row.currentVersion !== true ||
      'workspaceId' in row ||
      'revisionHash' in row ||
      'resultRevisionHash' in row
    )
      return false;
    if (row.name === 'project.list') return page.kind === 'list';
  } else {
    if (
      !digest(row.revisionHash) ||
      !digest(row.resultRevisionHash) ||
      row.workspaceId !== ws.id ||
      row.snapshotId !== ws.snapshotId ||
      row.currentVersion !== (row.resultRevisionHash === ws.revisionHash)
    )
      return false;
    if (row.name === 'workspace.edit')
      return (
        page.kind === 'edit' &&
        page.nextRevisionHash === row.resultRevisionHash &&
        Array.isArray(page.changes) &&
        page.changes.length > 0
      );
    // The read-loop gate always sees active workspace reads as original strings.
    if (
      row.name !== 'workspace.read' ||
      row.currentVersion ||
      row.resultRevisionHash !== row.revisionHash
    )
      return false;
  }
  return (
    page.kind === 'read' &&
    page.offsetBytes === 0 &&
    typeof page.path === 'string' &&
    typeof page.text === 'string' &&
    Buffer.byteLength(page.text) === page.bytesRead
  );
}

function evidence(packet: Row) {
  const ws = packet.workspaceAccess,
    rows = packet.projectToolObservations;
  if (
    packet.mode !== 'coding' ||
    packet.version !== 1 ||
    packet.scopeId ||
    !record(ws) ||
    ws.state !== 'ACTIVE' ||
    !digest(ws.revisionHash) ||
    !Array.isArray(rows) ||
    !Array.isArray(packet.recalledToolRequestIds)
  )
    return;
  const ids = new Set<string>();
  for (const row of rows) {
    if (
      !record(row) ||
      typeof row.requestId !== 'string' ||
      !row.requestId ||
      ids.has(row.requestId)
    )
      return;
    ids.add(row.requestId);
  }
  return { ws, rows: rows as Row[], recalled: new Set(packet.recalledToolRequestIds) };
}

function unquote(row: Row, packet: Row, ws: Row) {
  if (typeof row.content !== 'string' || row.required !== false || row.recalled !== false)
    return row;
  try {
    const value: unknown = JSON.parse(row.content);
    if (
      !record(value) ||
      !eligible(row, value, packet, ws) ||
      canonicalJson(value) !== row.content ||
      sha(row.content) !== row.resultArtifactHash
    )
      return row;
    const next: Row = { ...row, content: value };
    for (const k of fields) delete next[k];
    return next;
  } catch {
    return row;
  }
}

// A retained edit already carries its *result* in the signed payload. A
// historical read carries the revision it inspected. Never use today's head
// for either field. Keep every byte of the canonical result directly visible.
export function recallRevision(row: Row, packet: Row, ws: Row, restore: boolean): Row | undefined {
  if ('resultRevisionHashFrom' in row !== restore) return restore ? row : undefined;
  const fallback = restore ? undefined : row;
  const body = row.content;
  const edit = row.name === 'workspace.edit';
  if (
    (!edit && (row.name !== 'workspace.read' || row.currentVersion !== false)) ||
    !record(body) ||
    !record(body.payload) ||
    fields.some((k) => k in row) ||
    JSON.stringify(packet.observationFieldsFromContent) !== JSON.stringify(fields)
  )
    return fallback;
  const source = edit ? 'content.payload.nextRevisionHash' : 'content.revisionHash';
  const resultRevisionHash = edit ? body.payload.nextRevisionHash : body.revisionHash;
  if (
    restore
      ? row.resultRevisionHashFrom !== source || 'resultRevisionHash' in row
      : row.resultRevisionHash !== resultRevisionHash
  )
    return fallback;
  const expanded: Row = { ...row, resultRevisionHash };
  for (const k of fields) expanded[k] = body[k];
  if (!eligible(expanded, body, packet, ws)) return fallback;
  try {
    const text = canonicalJson(body);
    if (text !== JSON.stringify(body) || sha(text) !== row.resultArtifactHash) return fallback;
  } catch {
    return fallback;
  }
  if (restore) {
    const { resultRevisionHashFrom: _, ...rest } = row;
    return { ...rest, resultRevisionHash };
  }
  const { resultRevisionHash: _, ...rest } = row;
  return { ...rest, resultRevisionHashFrom: source };
}

// Group an unusually long, already completed assistant message with its
// predecessors. In a one-packet window it can survive another write unchanged.
function earlier(packet: Row) {
  const messages = packet.messages,
    defaults = packet.messageDefaults;
  if (
    !Array.isArray(messages) ||
    !record(defaults) ||
    defaults.role !== 'assistant' ||
    defaults.authority !== 'untrusted-assistant-work' ||
    defaults.currentVersion !== true ||
    defaults.inputVersion !== packet.inputVersion ||
    defaults.contractVersion !== packet.contractVersion
  )
    return;
  // Freeze a bounded prefix of completed assistant records. Appending
  // another long response must not move an existing prefix to a new cut.
  const batch = 7;
  const long = messages
    .slice(0, batch)
    .findIndex(
      (m) => record(m) && typeof m.text === 'string' && Buffer.byteLength(m.text) >= 6 * 1024,
    );
  if (long < 0 && messages.length < batch) return;
  const n = long < 0 ? batch - 1 : long;
  const seen = new Set<string>();
  let last = -1;
  for (const m of messages) {
    if (
      !record(m) ||
      typeof m.id !== 'string' ||
      !m.id ||
      seen.has(m.id) ||
      typeof m.text !== 'string' ||
      !Number.isSafeInteger(m.sequence) ||
      Number(m.sequence) <= last ||
      sha(m.text) !== m.artifactHash ||
      Object.keys(defaults).some((k) => k in m)
    )
      return;
    seen.add(m.id);
    last = Number(m.sequence);
  }
  return {
    first: messages.slice(0, n + 1),
    tail: messages.slice(n + 1),
    large: Buffer.byteLength(messages[n]!.text) >= 12 * 1024,
    short: long < 0,
  };
}

// A paged window already changed its replay surface. An older duplicated
// read that survived two successful edits also has no stable active bytes.
// Check only rows which passed the original, canonical inlining checks.
function denseCut(packet: Row, rows: Row[], compact: Row[]) {
  const pages = packet.historyPages;
  if (
    record(pages) &&
    record(pages.tools) &&
    Number.isSafeInteger(pages.tools.offset) &&
    Number(pages.tools.offset) > 0
  )
    return true;
  const edit = rows.findLastIndex(
    (r, i) => r !== compact[i] && r.name === 'workspace.edit' && r.currentVersion === true,
  );
  if (edit < 0) return false;
  const prior = rows.findLastIndex(
    (r, i) =>
      i < edit &&
      r !== compact[i] &&
      r.name === 'workspace.edit' &&
      r.resultRevisionHash === rows[edit]!.revisionHash,
  );
  if (prior < 0) return false;
  const seen = new Set<string>();
  for (let i = 0; i < prior; i++) {
    const row = rows[i]!;
    if (
      row === compact[i] ||
      row.name !== 'workspace.read' ||
      row.revisionHash !== rows[prior]!.revisionHash ||
      typeof row.content !== 'string'
    )
      continue;
    if (seen.has(row.content)) return true;
    seen.add(row.content);
  }
  return false;
}

// Keep the outer quoting level when a small batch alone would not offset
// flattening the replay prefix. Never spend more bytes than the stable batch.
function limitShortCut(head: unknown[], rows: Row[], compact: Row[]) {
  const size = (v: unknown) => Buffer.byteLength(JSON.stringify(JSON.stringify(JSON.stringify(v))));
  let remaining = size(head);
  for (const [i, r] of rows.entries()) {
    const change = compact[i]!;
    if (change === r) continue;
    const saved = size(r) - size(change);
    if (r.currentVersion !== false || saved <= 0 || saved > remaining) compact[i] = r;
    else remaining -= saved;
  }
}

export function layoutObservations(packet: Row, single: boolean) {
  let head = single ? earlier(packet) : undefined;
  const group = evidence(packet);
  if (!group) return;
  const { ws, rows, recalled } = group;
  if (rows.some((r) => 'content' in r && typeof r.content !== 'string')) return;
  const compact =
    single && head && !head.large && !head.short
      ? rows
      : rows.map((r) => (recalled.has(r.requestId) ? r : unquote(r, packet, ws)));
  if (single && (!head || head.short)) {
    if (denseCut(packet, rows, compact)) {
      head = undefined;
      for (const [i, r] of rows.entries()) if (r.currentVersion === true) compact[i] = r;
    } else if (head) limitShortCut(head.first, rows, compact);
    else return;
  }
  const changed = compact.some((r, i) => r !== rows[i]);
  if ((!head || head.short) && !changed) return;
  const next: Row = Object.create(null);
  for (const [k, v] of Object.entries(packet)) {
    if (k === 'projectToolObservations') {
      if (head) {
        next.messageDefaults = packet.messageDefaults;
        next.earlierMessages = head.first;
      }
      if (changed) next.observationFieldsFromContent = fields;
      next[k] = compact;
    } else if (head && k === 'messages') next[k] = head.tail;
    else if (!head || k !== 'messageDefaults') next[k] = v;
  }
  return { packet: next, inline: !head?.short };
}

// Decode only the explicit layout, rebuilding a fixed set of scalar fields.
// A mismatched hash, conflicting field or malformed sentinel cannot supply
// a new observation to the local read-loop checker.
export function restoreObservations(packet: Row) {
  if (!('observationFieldsFromContent' in packet) && !('earlierMessages' in packet)) return packet;
  const group = evidence(packet);
  if (!group) return;
  const { rows, ws, recalled } = group;
  const { earlierMessages, observationFieldsFromContent, ...copy } = packet;
  if ('earlierMessages' in packet) {
    if (!Array.isArray(earlierMessages) || !Array.isArray(packet.messages)) return;
    copy.messages = [...earlierMessages, ...packet.messages];
    if (earlier(copy)?.first.length !== earlierMessages.length) return;
  }
  if (!('observationFieldsFromContent' in packet)) return copy;
  if (JSON.stringify(observationFieldsFromContent) !== JSON.stringify(fields)) return;
  const next = [];
  for (const r of rows) {
    if (typeof r.content === 'string' || !('content' in r)) {
      next.push(r);
      continue;
    }
    const body = r.content;
    if (!record(body) || fields.some((k) => k in r) || recalled.has(r.requestId)) return;
    const row: Row = { ...r };
    for (const k of fields) if (Object.hasOwn(body, k)) row[k] = body[k];
    if (!eligible(row, body, packet, ws)) return;
    try {
      const text = canonicalJson(body);
      if (sha(text) !== row.resultArtifactHash) return;
      row.content = text;
    } catch {
      return;
    }
    next.push(row);
  }
  return { ...copy, projectToolObservations: next };
}
