import { expandedChatEdit } from './coding-chat-edit-tool.js';
import { observedTargets } from './coding-chat-siblings.js';
import { createHash } from 'node:crypto';
import { WorkspaceEditSchema, WORKSPACE_LIMITS } from '../../contracts/src/workspace.js';
import type { ContextSourceRef } from '../../contracts/src/context-runtime.js';
import type { NativeToolDeclaration } from '../../providers/src/native-conversation.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import {
  chatFormat,
  issuedPacket,
  record,
  type ChatPacket,
  type Row,
} from './coding-chat-packets.js';
import { identicalReads } from './coding-chat-reads.js';
import { validRecoveryFacts } from './coding-chat-recovery.js';
import { chatFileEvidence } from './coding-chat-files.js';
import { snapshotSequence } from './coding-chat-content.js';
import { restoredReadbacks } from './coding-chat-readback.js';
import { appendChatBatch, restoredCall, type ChatPair } from './coding-chat-batch.js';

const digest = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const hashPattern = '^[a-f0-9]{64}$';
const pinPattern = '^(?:[a-f0-9]{64}|@(?:0|[1-9][0-9]{0,5}))$';
const pin = (i: number) => '@' + i;
const isPin = (s: unknown): s is string =>
  typeof s === 'string' && /^@(?:0|[1-9][0-9]{0,5})$/.test(s);

export { chatFormat };

// Check all locations that may contain a pin, both before projection and
// again when accepting the frozen wire schema. Never extend a partial grant.
function hashFields(parameters: unknown, revisionPattern: string, filePattern: string) {
  if (!record(parameters) || !record(parameters.properties)) return;
  const { expectedRevisionHash, edits } = parameters.properties;
  if (
    !record(expectedRevisionHash) ||
    expectedRevisionHash.type !== 'string' ||
    expectedRevisionHash.pattern !== revisionPattern ||
    !record(edits) ||
    !record(edits.items) ||
    !Array.isArray(edits.items.oneOf) ||
    !edits.items.oneOf.length
  )
    return;
  const files = [];
  for (const variant of edits.items.oneOf) {
    if (!record(variant) || !record(variant.properties)) return;
    const field = variant.properties.expectedHash;
    if (!record(field)) return;
    if (field.type === 'null') continue;
    if (field.type !== 'string' || field.pattern !== filePattern) return;
    files.push({ properties: variant.properties, field });
  }
  return { properties: parameters.properties, expectedRevisionHash, files };
}

// The transport alone can use a receipt number. All kernel schemas, call
// hashes, conflict checks and approval previews still require full hashes.
export function receiptTools(tools: readonly NativeToolDeclaration[]) {
  const edit = tools.filter((tool) => tool.name === 'workspace.edit');
  if (edit.length !== 1 || !tools.some((tool) => tool.name === 'workspace.read')) return;
  const parameters = structuredClone(edit[0]!.parameters);
  const fields = hashFields(parameters, hashPattern, hashPattern);
  if (!fields) return;
  // Schema builders can reuse the same hash node for unrelated fields.
  // Replace the specific properties instead of mutating a shared node.
  if (!tools.some((tool) => tool.name === 'workspace.run'))
    fields.properties.expectedRevisionHash = {
      ...fields.expectedRevisionHash,
      pattern: pinPattern,
    };
  for (const { properties, field } of fields.files)
    properties.expectedHash = { ...field, pattern: pinPattern };
  return tools.map((tool) => (tool === edit[0] ? { ...tool, parameters } : tool));
}

// Disclosure in the local ledger must never claim the original observation
// was on the wire when only a short receipt (or generated activity) was sent.
export function chatReference(refs: ReadonlySet<string> | undefined, source: ContextSourceRef) {
  return (
    source.contentHash === source.artifactHash &&
    refs?.has(JSON.stringify([chatFormat, source.kind, source.id, source.artifactHash]))
  );
}

export function observationBody(row: Row) {
  if (
    typeof row.content !== 'string' ||
    !digest(row.resultArtifactHash) ||
    !digest(row.receiptArtifactHash) ||
    sha(row.content) !== row.resultArtifactHash ||
    row.authority !== 'untrusted-source-evidence' ||
    row.recalled !== false ||
    'contentReference' in row
  )
    return;
  try {
    const body: unknown = JSON.parse(row.content);
    if (
      record(body) &&
      record(body.payload) &&
      body.status === row.status &&
      body.workspaceId === row.workspaceId &&
      body.revisionHash === row.revisionHash &&
      body.snapshotId === row.snapshotId &&
      body.manifestHash === row.manifestHash
    )
      return { body, payload: body.payload };
  } catch {
    // An unrecognized result cannot serve as a revision or file pin.
  }
}

/** A pin means that particular successful edit in this exact issued transcript.
 * It never means the live head, and it cannot designate a different file. */
export function editReceipt(row: Row, index: number, fullRevision: boolean) {
  const observed = observationBody(row);
  if (!observed || row.name !== 'workspace.edit') return;
  const { body, payload } = observed;
  if (
    body.truncated !== false ||
    body.nextCursor !== null ||
    body.nextOffsetBytes !== null ||
    row.status !== 'OK' ||
    payload.kind !== 'edit' ||
    !digest(row.revisionHash) ||
    !digest(payload.nextRevisionHash) ||
    payload.nextRevisionHash !== row.resultRevisionHash ||
    !Array.isArray(payload.changes) ||
    !payload.changes.length
  )
    return;
  const files = new Map<string, string | null>();
  const prior = new Map<string, string | null>();
  const changes = [];
  for (const change of payload.changes) {
    if (
      !record(change) ||
      typeof change.path !== 'string' ||
      !change.path ||
      files.has(change.path) ||
      (change.beforeHash !== null && !digest(change.beforeHash)) ||
      (change.afterHash === null && !digest(change.beforeHash)) ||
      (change.afterHash !== null && !digest(change.afterHash))
    )
      return;
    files.set(change.path, change.afterHash);
    prior.set(change.path, change.beforeHash);
    changes.push({ path: change.path, afterHash: change.afterHash === null ? null : pin(index) });
  }
  const revision = payload.nextRevisionHash;
  const nextRevisionHash = fullRevision ? revision : pin(index);
  const detailed = JSON.stringify({ status: 'OK', nextRevisionHash, changes });
  // A successful non-deleting edit gives every changed path the same
  // *reference*, never the same actual hash. Keep paths in receipt order.
  // Preserve explicit nulls and the raw revision for execution-enabled tasks.
  const output =
    !fullRevision && changes.every((c) => c.afterHash === nextRevisionHash)
      ? JSON.stringify({ status: 'OK', nextRevisionHash, updated: changes.map((c) => c.path) })
      : detailed;
  return {
    revision,
    files,
    prior,
    detailed,
    output,
  };
}

function startPacket(input: unknown[]) {
  const first = input[0];
  if (!record(first) || first.role !== 'user' || typeof first.content !== 'string') return;
  try {
    const packet: unknown = JSON.parse(first.content);
    if (record(packet) && packet.codingTranscript === chatFormat) return packet;
  } catch {
    // Legacy and text protocols cannot offer receipt pins.
  }
}

// Calls rejected before dispatch still have an ordered native response but
// no receipt or corresponding projectToolObservations entry.
function refusal(text: string) {
  try {
    const raw: unknown = JSON.parse(text);
    if (
      record(raw) &&
      !('payload' in raw) &&
      typeof raw.reason === 'string' &&
      [
        'INVALID_ARGUMENTS',
        'INVALID_REQUEST',
        'BATCH_ABORTED',
        'STALE',
        'CANCELLED',
        'FAILED',
      ].includes(String(raw.status))
    )
      return raw;
  } catch {
    // Unknown output must be reconciled with the original observation.
  }
}

// Pin expansion is all-or-nothing. A missing path can leave even a valid
// revision pin unresolved. Point at the blocking field before suggesting
// another read. No supplied path, content or hash goes into this hint.
function pinShapeIssue(revision: unknown, edits: readonly unknown[]) {
  if (!isPin(revision) && !digest(revision))
    return 'Supply expectedRevisionHash for the current workspace.';
  if (!edits.length || edits.length > WORKSPACE_LIMITS.edits)
    return 'Supply 1 to ' + WORKSPACE_LIMITS.edits + ' edits for distinct paths.';
  const seen = new Map<string, number>();
  for (const [i, edit] of edits.entries()) {
    if (!record(edit)) return 'Supply an edit object at edits[' + i + '].';
    if (typeof edit.path !== 'string' || !edit.path.trim())
      return 'Supply edits[' + i + '].path for the intended file. Do not guess the target.';
    const path = edit.path.toLowerCase();
    const previous = seen.get(path);
    if (previous !== undefined)
      return (
        'edits[' +
        i +
        '].path duplicates edits[' +
        previous +
        '].path. Use one edit per path. Combine disjoint hunks in one patch if offered.'
      );
    seen.set(path, i);
    if (!WorkspaceEditSchema.options.some((choice) => choice.shape.op.value === edit.op))
      return (
        'Specify edits[' + i + '].op using a declared operation. Do not infer it from content.'
      );
    if (!('expectedHash' in edit))
      return 'Supply edits[' + i + '].expectedHash for the intended operation.';
    if (edit.expectedHash === null && (edit.op === 'create' || edit.op === 'copy')) continue;
    if (edit.op === 'copy')
      return (
        'Only if offered, submit copy alone for a new destination with edits[' +
        i +
        '].expectedHash set to null.'
      );
    if (edit.op === 'create')
      return (
        'For a new file set edits[' + i + '].expectedHash to null. Verify the intended path is new.'
      );
    if (!isPin(edit.expectedHash) && !digest(edit.expectedHash))
      return (
        'For an existing file supply edits[' +
        i +
        '].expectedHash from the latest matching receipt or current file hash.'
      );
    const problem = editMemberIssue(edit, i);
    if (problem) return problem;
  }
}

// Check literal siblings too. A validly spelled receipt is the only hash
// error deferred here. This is advice on a rejected call, never admission.
// Only known schema names and numeric positions may enter the message.
function editMemberIssue(edit: Row, i: number) {
  const prefix = 'edits[' + i + ']';
  if (
    edit.op === 'patch' &&
    Array.isArray(edit.hunks) &&
    edit.hunks.length > WORKSPACE_LIMITS.hunks
  )
    return 'Limit ' + prefix + '.hunks to ' + WORKSPACE_LIMITS.hunks + ' disjoint replacements.';
  const result = WorkspaceEditSchema.safeParse(edit);
  if (result.success) return;
  for (const issue of result.error.issues) {
    const [key, index, part] = issue.path;
    if (key === 'expectedHash' && isPin(edit.expectedHash)) continue;
    if (key === 'path') return 'Check ' + prefix + '.path against the allowed path format.';
    if (key === 'hunks') {
      const hunk = typeof index === 'number' ? '[' + index + ']' : '';
      const field = part === 'oldText' || part === 'newText' ? '.' + part : '';
      return (
        'Check ' +
        prefix +
        '.hunks' +
        hunk +
        field +
        '. Each hunk needs unique nonempty oldText and a newText string.'
      );
    }
    if (key === 'oldText' || key === 'newText' || key === 'content') {
      const nonempty = key === 'oldText' || edit.op === 'append';
      return (
        'Supply ' +
        prefix +
        '.' +
        key +
        ' as a valid' +
        (nonempty ? ' nonempty' : '') +
        ' string within the limit.'
      );
    }
    if (issue.code === 'unrecognized_keys')
      return 'Use only the fields declared for the operation in ' + prefix + '.';
  }
}

// Resolved receipts are already full digests in the decoded call. Offer
// advice only for a rejected edit with an unresolved receipt. Keep the
// recorded diagnostic and never guess a newer revision or echo arguments.
export function refusalOutput(text: string, tool: string, args: unknown) {
  const data = refusal(text);
  if (!data) return;
  if (
    tool !== 'workspace_edit' ||
    !record(args) ||
    !Array.isArray(args.edits) ||
    (!isPin(args.expectedRevisionHash) &&
      !args.edits.some((e) => record(e) && isPin(e.expectedHash))) ||
    data.version !== 1 ||
    data.tool !== tool ||
    data.status !== 'INVALID_ARGUMENTS' ||
    data.executed === true ||
    'retry' in data
  )
    return text;
  const issue = pinShapeIssue(args.expectedRevisionHash, args.edits);
  if (issue) return JSON.stringify({ ...data, retry: 'This edit did not run. ' + issue });
  if (args.edits.some((e) => record(e) && (e.op === 'copy' || e.op === 'create')))
    return JSON.stringify({
      ...data,
      retry:
        'This edit did not run. Verify the current revisionHash. New destinations require expectedHash null. Submit copy alone only if offered. Use file hashes only for existing targets.',
    });
  return JSON.stringify({
    ...data,
    retry:
      'Unresolved @n. Use workspace_read and reconcile changes. Follow sameAs, headFrom or manifestHashAndRevisionHashFrom to the result or workspaceAccess. Use current revisionHash and the matching file’s sourceRefs[0].artifactHash.',
  });
}

// Keep the actual cause, exact diagnostic and retry advice. The transaction
// did not advance a revision. Never give a failed attempt a usable pin.
export function conflictSummary(row: Row) {
  if (
    row.name !== 'workspace.edit' ||
    row.status !== 'CONFLICT' ||
    row.revisionHash !== row.resultRevisionHash
  )
    return;
  const value = observationBody(row);
  if (
    !value ||
    value.body.truncated !== false ||
    value.payload.kind !== 'error' ||
    typeof value.payload.code !== 'string' ||
    typeof value.payload.message !== 'string' ||
    Object.keys(value.payload).some((k) => !['kind', 'code', 'message'].includes(k))
  )
    return;
  const { code, message } = value.payload;
  return JSON.stringify({ status: 'CONFLICT', code, message });
}

function pairedOutputs(input: unknown[], rows: readonly Row[], messages: readonly Row[]) {
  const ids = new Set<string>();
  const pairs: ChatPair[] = [];
  const calls: Row[] = [],
    outputs: string[] = [];
  let pending = false;
  for (const item of input) {
    if (!record(item)) return;
    if (item.type === 'function_call') {
      if (
        pending ||
        typeof item.call_id !== 'string' ||
        !item.call_id ||
        ids.has(item.call_id) ||
        typeof item.arguments !== 'string' ||
        typeof item.name !== 'string' ||
        (item.status !== undefined && item.status !== 'completed')
      )
        return;
      ids.add(item.call_id);
      calls.push(item);
    } else if (item.type === 'function_call_output') {
      if (
        typeof item.output !== 'string' ||
        !calls[outputs.length] ||
        calls[outputs.length]!.call_id !== item.call_id
      )
        return;
      outputs.push(item.output);
      pending = outputs.length < calls.length;
      if (!pending) {
        if (!validRecoveryFacts(pairs, rows, calls, outputs, messages)) return;
        if (!appendChatBatch(pairs, calls, outputs, (s) => !!refusal(s))) return;
        calls.length = outputs.length = 0;
      }
    } else if (
      calls.length !== outputs.length ||
      (item.role !== 'user' && item.role !== 'assistant')
    )
      return;
  }
  if (!calls.length) return pairs;
}

type Receipt = NonNullable<ReturnType<typeof editReceipt>>;
type Pins = Map<string, Receipt>;

// A previous pin may survive changes to other files. A second write or
// deletion of that very path invalidates it, including a later recreation.
export function filePin(pins: ReadonlyMap<string, Receipt>, key: string, path: string) {
  const hash = pins.get(key)?.files.get(path);
  if (!hash) return;
  for (const [id, receipt] of pins) {
    if (Number(id.slice(1)) > Number(key.slice(1)) && receipt.files.has(path)) return;
  }
  return hash;
}

function inScope(row: Row, { p, ws, project }: ChatPacket) {
  if (
    typeof row.name !== 'string' ||
    !/^((project|workspace)\.(read|list|search)|workspace\.edit)$/.test(row.name) ||
    row.inputVersion !== p.inputVersion ||
    row.contractVersion !== p.contractVersion ||
    row.authorizationVersion !== ws.authorizationVersion ||
    !digest(row.manifestHash)
  )
    return false;
  const workspace = row.name.startsWith('workspace.');
  const grant = workspace ? ws : project;
  if (
    !record(grant) ||
    !Array.isArray(grant.allowedTools) ||
    !grant.allowedTools.includes(row.name) ||
    row.snapshotId !== grant.snapshotId ||
    !observationBody(row)
  )
    return false;
  return workspace
    ? row.workspaceId === ws.id &&
        digest(row.revisionHash) &&
        row.currentVersion === (row.resultRevisionHash === ws.revisionHash)
    : row.workspaceId === undefined &&
        row.revisionHash === undefined &&
        row.resultRevisionHash === undefined &&
        row.currentVersion === true &&
        row.manifestHash === grant.manifestHash;
}

// Re-join only literal native results and exact receipt projections to the
// frozen, unabridged request. Nothing in a user, assistant or tool text block
// can supply a grant, a read proof or a version via a marker search.
export function issuedCodingChat(request: ProviderRequest) {
  const native = request.native;
  if (native?.provider !== 'openai') return;
  const { input, tools } = native.body;
  if (!Array.isArray(input) || !Array.isArray(tools)) return;
  const initial = startPacket(input);
  if (!initial) return;
  const content = request.prompt.match(/BEGIN_TASK_PACKET\n([\s\S]*?)\nEND_TASK_PACKET/)?.[1];
  if (!content) return;
  const validated = issuedPacket(content, initial);
  if (!validated) return;
  const { current, start } = validated;
  const { p: packet, ws, observations: rows } = current;
  let revision = start.revisionHash,
    manifest = start.manifestHash;
  const offered = tools.filter((t) => t?.name === 'workspace_edit' && t.type === 'function');
  const fullRevision = tools.some((t) => t?.name === 'workspace_run');
  if (
    offered.length !== 1 ||
    !hashFields(
      expandedChatEdit(offered[0].parameters),
      fullRevision ? hashPattern : pinPattern,
      pinPattern,
    ) ||
    !tools.some((t) => t?.type === 'function' && t.name === 'workspace_read')
  )
    return;
  const readbacks = restoredReadbacks(input, rows);
  const paired = pairedOutputs(readbacks.items, rows, current.messages);
  if (!paired || rows.length !== paired.length) return;
  const pins: Pins = new Map();
  const files = chatFileEvidence();
  const repeat = identicalReads(undefined, files.read);
  const snapshots = snapshotSequence(start, packet, fullRevision);
  const summarized = new Set<number>();
  const payloads = new Set<number>();
  const ids = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const pair = paired[index]!;
    const { output } = pair;
    const call = restoredCall(pair, (args) => expandPins(args, pins, fullRevision, revision));
    if (
      !call ||
      ((pair.atomicEdit?.startsWith('v3.') || pair.atomicEdit?.startsWith('v4.')) &&
        !observedTargets(call.arguments, files.atHead, revision)) ||
      !inScope(row, current) ||
      typeof row.name !== 'string' ||
      typeof row.requestId !== 'string' ||
      !row.requestId ||
      ids.has(row.requestId) ||
      call.name !== row.name.replace('.', '_')
    )
      return;
    ids.add(row.requestId);
    if (row.workspaceId !== undefined) {
      if (
        row.revisionHash !== revision ||
        (manifest !== undefined && row.manifestHash !== manifest)
      )
        return;
      manifest = row.manifestHash;
    }
    if (row.name === 'workspace.edit' && row.status === 'OK') {
      const receipt = editReceipt(row, index, fullRevision);
      if (
        !receipt ||
        (receipt.output !== output && receipt.detailed !== output) ||
        !files.matches(call.arguments, receipt, revision)
      )
        return;
      pins.set(pin(index), receipt);
      summarized.add(index);
      revision = receipt.revision;
      snapshots.advance();
      manifest = undefined;
    } else {
      if (row.resultRevisionHash !== row.revisionHash) return;
      let reference: string | undefined;
      if (row.name === 'workspace.read' && row.status === 'OK') {
        reference = repeat(row, index, call.arguments);
        if (!files.consistent) return;
      }
      if (output === row.content) continue;
      if (snapshots.render(row, call.arguments, index, output) === output) {
        if (readbacks.refs.has(index)) summarized.add(index);
        else payloads.add(index);
        continue;
      }
      if (reference !== output && conflictSummary(row) !== output) return;
      summarized.add(index);
    }
  }
  if (
    revision !== ws.revisionHash ||
    Number(start.sequence) + pins.size !== ws.sequence ||
    (manifest !== undefined && manifest !== ws.manifestHash)
  )
    return;
  return { packet, pins, fullRevision, summarized, payloads, atHead: files.atHead };
}

export function resolveReceiptPins(args: unknown, issued: ReturnType<typeof issuedCodingChat>) {
  if (!issued || !record(issued.packet.workspaceAccess)) return args;
  return expandPins(
    args,
    issued.pins,
    issued.fullRevision,
    issued.packet.workspaceAccess.revisionHash,
  );
}

// Historical calls must resolve against their own pre-edit head. A new call
// can only use the head of the frozen request in which it was issued.
function expandPins(args: unknown, pins: Pins, full: boolean, head: unknown) {
  if (!record(args) || !Array.isArray(args.edits) || typeof args.expectedRevisionHash !== 'string')
    return args;
  let revision = args.expectedRevisionHash;
  if (isPin(revision)) {
    const receipt = pins.get(revision);
    if (full || !receipt || receipt.revision !== head) return args;
    revision = receipt.revision;
  }
  const edits = [];
  for (const edit of args.edits) {
    if (!record(edit) || !isPin(edit.expectedHash)) {
      edits.push(edit);
      continue;
    }
    if (typeof edit.path !== 'string' || edit.op === 'create' || edit.op === 'copy') return args;
    const hash = filePin(pins, edit.expectedHash, edit.path);
    if (!hash) return args;
    edits.push({ ...edit, expectedHash: hash });
  }
  return { ...args, expectedRevisionHash: revision, edits };
}
