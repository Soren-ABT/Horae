import { hasDuplicateJsonKeys } from '../../contracts/src/json-member-keys.js';
import type { ProjectToolResult } from '../../contracts/src/project.js';
import { snapshotContent } from './coding-chat-content.js';
import { record, type Row, visibleProjectHash } from './coding-chat-packets.js';

type Listing = Extract<ProjectToolResult['payload'], { kind: 'list' }>['entries'];
const hash = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

function parse(text: unknown) {
  if (typeof text !== 'string') return;
  try {
    const value: unknown = JSON.parse(text);
    if (record(value) && !hasDuplicateJsonKeys(text)) return value;
  } catch {
    return;
  }
}

function catalog(entries: Listing) {
  // Preserve the direct edit workflow for a single-file project.
  if (
    entries.length < 2 ||
    new Set(entries.map((e) => e.path.toLowerCase())).size !== entries.length ||
    entries.some((entry, k) => k && entries[k - 1]!.path >= entry.path)
  )
    return;
  return new Map(entries.map((file, entry) => [file.path, { file, entry }]));
}

// A complete, visible project listing can supply file digests for subsequent
// whole reads. Never use the immutable snapshot as a workspace revision or
// change disclosure of a read. Verify the exact same pair in both directions.
export function projectListDigests(input: unknown[], rows: readonly Row[], restore: boolean) {
  const first = input[0];
  if (
    rows[0]?.name !== 'project.list' ||
    rows[1]?.name !== 'project.read' ||
    !record(first) ||
    first.role !== 'user'
  )
    return input;
  const start = parse(first.content),
    grant = start?.projectSnapshotAccess,
    manifest = start && record(grant) ? visibleProjectHash(start, grant) : undefined;
  if (
    start?.mode !== 'coding' ||
    start.scopeId ||
    !record(start.rootAuthority) ||
    !record(grant) ||
    grant.state !== 'ACTIVE' ||
    !hash(manifest) ||
    typeof grant.snapshotId !== 'string' ||
    !grant.snapshotId ||
    !Array.isArray(grant.allowedTools) ||
    !grant.allowedTools.includes('project.list') ||
    !grant.allowedTools.includes('project.read')
  )
    return input;
  const items = input.slice(),
    ids = new Set<string>(),
    requests = new Set<string>(),
    pending: Row[] = [];
  let list: ReturnType<typeof catalog>,
    index = 0,
    returning = false;
  for (let i = 1; i < input.length; i++) {
    const item = input[i];
    if (!record(item)) break;
    if (item.type === 'function_call') {
      if (
        returning ||
        (!index && pending.length) ||
        typeof item.call_id !== 'string' ||
        !item.call_id ||
        ids.has(item.call_id) ||
        item.name !== (index ? 'project_read' : 'project_list') ||
        (item.status !== undefined && item.status !== 'completed')
      )
        break;
      ids.add(item.call_id);
      pending.push(item);
      continue;
    }
    if (item.type !== 'function_call_output') {
      if (pending.length || (item.role !== 'assistant' && item.role !== 'user')) break;
      continue;
    }
    const call = pending.shift();
    if (!call || item.call_id !== call.call_id || typeof item.output !== 'string') break;
    returning = pending.length > 0;
    const row = rows[index],
      args = parse(call.arguments);
    if (
      !row ||
      !args ||
      row.name !== (index ? 'project.read' : 'project.list') ||
      !hash(row.receiptArtifactHash) ||
      !hash(row.resultArtifactHash) ||
      typeof row.requestId !== 'string' ||
      !row.requestId ||
      requests.has(row.requestId) ||
      row.currentVersion !== true ||
      row.snapshotId !== grant.snapshotId ||
      row.manifestHash !== manifest ||
      row.inputVersion !== start.inputVersion ||
      row.contractVersion !== start.contractVersion ||
      row.authorizationVersion !== grant.authorizationVersion
    )
      break;
    requests.add(row.requestId);
    // snapshotContent verifies the receipt, decoded tool arguments, exact
    // original bytes, range, character encoding and digest of the full file.
    const literal = snapshotContent(row, args);
    if (!literal) break;
    const data = JSON.parse(literal) as Pick<
      ProjectToolResult,
      'status' | 'payload' | 'truncated' | 'sourceRefs'
    >;
    const p = data.payload;
    if (index++ === 0) {
      if (args.pathPrefix !== undefined || item.output !== literal || p.kind !== 'list') break;
      list = catalog(p.entries);
      if (!list) break;
      continue;
    }
    if (!list || p.kind !== 'read' || /[\0\p{Surrogate}]/u.test(p.text)) break;
    const match = list.get(p.path);
    if (
      !match ||
      match.file.size !== p.bytesRead ||
      match.file.artifactHash !== data.sourceRefs[0]?.artifactHash
    )
      break;
    const plain = JSON.stringify({
      ...data,
      sourceRefs: [{ artifactHash: match.file.artifactHash }],
    });
    // Derive the only admissible reference from the matched path. Do not
    // dereference a supplied index or read a digest from the user's text.
    // We only accept the leading, complete listing. Its number is
    // invariant, so the path's entry number alone identifies the digest.
    const base = {
      status: data.status,
      payload: p,
      truncated: data.truncated,
    };
    const compact = JSON.stringify({ ...base, artifactHashFrom: match.entry });
    const prior =
      restore && item.output !== compact && item.output !== plain
        ? JSON.stringify({ ...base, artifactHashFrom: { projectList: 0, entry: match.entry } })
        : undefined;
    if (
      (item.output === (restore ? compact : plain) || item.output === prior) &&
      compact.length < plain.length
    )
      items[i] = { ...item, output: restore ? plain : compact };
    else if (!restore || item.output !== plain) break;
  }
  return items;
}
