import { createHash } from 'node:crypto';
import { hasDuplicateJsonKeys } from '../../contracts/src/json-member-keys.js';
import { WORKSPACE_LIMITS, WorkspaceToolCallSchema } from '../../contracts/src/workspace.js';
import { projectReadbacks } from './coding-chat-project-read.js';
import { projectListDigests } from './coding-chat-project-digests.js';
import { record, type Row } from './coding-chat-packets.js';

type Written = { index: number; slot: number; path: string; text: string };

function object(text: unknown) {
  if (typeof text !== 'string') return;
  try {
    const value: unknown = JSON.parse(text);
    if (record(value) && !hasDuplicateJsonKeys(text)) return value;
  } catch {
    return;
  }
}

// A single successful call may have written several files. The receipt is
// path-sorted. Only the original edits array determines argument positions.
// Do not accept merged calls, omitted no-ops or a mixture of operations.
function written(call: Row, result: Row): Written[] | undefined {
  if (call.name !== 'workspace_edit') return;
  const args = object(call.arguments);
  const receipt = object(result.output);
  if (
    !Array.isArray(args?.edits) ||
    !args.edits.length ||
    args.edits.length > WORKSPACE_LIMITS.edits ||
    typeof receipt?.nextRevisionHash !== 'string' ||
    !/^@(?:0|[1-9]\d{0,5})$/.test(receipt.nextRevisionHash)
  )
    return;
  const { nextRevisionHash } = receipt;
  const index = Number(nextRevisionHash.slice(1));
  const writes: Written[] = [];
  for (const [slot, edit] of args.edits.entries()) {
    if (
      !record(edit) ||
      edit.op !== 'write' ||
      typeof edit.path !== 'string' ||
      typeof edit.content !== 'string' ||
      /[\0\p{Surrogate}]/u.test(edit.content)
    )
      return;
    writes.push({ index, slot, path: edit.path, text: edit.content });
  }
  const updated = writes.map((w) => w.path).sort();
  if (result.output === JSON.stringify({ status: 'OK', nextRevisionHash, updated })) return writes;
}

const target = (w: Written) => '@' + w.index + ' workspace_edit.edits[' + w.slot + '].content';

function substitute(calls: Row[], outputs: Row[], writes: Written[], restore: boolean) {
  if (writes.length !== calls.length || writes.length < 2) return;
  const byPath = new Map(writes.map((w) => [w.path, w]));
  if (byPath.size !== calls.length) return;
  const replacements = [];
  for (const [i, call] of calls.entries()) {
    if (call.name !== 'workspace_read') return;
    const read = WorkspaceToolCallSchema.safeParse({
      name: 'workspace.read',
      arguments: object(call.arguments),
    });
    if (!read.success || read.data.name !== 'workspace.read') return;
    const { path, offsetBytes, maxBytes } = read.data.arguments;
    const w = byPath.get(path);
    if (!w || offsetBytes !== 0) return;
    byPath.delete(path);
    const source = outputs[i]!;
    const data = object(source.output);
    const bytesRead = Buffer.byteLength(w.text);
    if (
      !data ||
      data.status !== 'OK' ||
      data.truncated !== false ||
      bytesRead < 256 ||
      bytesRead > maxBytes ||
      JSON.stringify(data.sourceRefs) !==
        JSON.stringify([{ artifactHash: createHash('sha256').update(w.text).digest('hex') }])
    )
      return;
    const header = { bytesRead, kind: 'read', offsetBytes, path };
    const full = { ...header, text: w.text };
    const shared = { ...header, textMatchesWrite: target(w) };
    // The full decoded payload must be byte-identical to the projection
    // verified against the frozen input by issuedCodingChat.
    const a = JSON.stringify({ ...data, payload: full });
    const b = JSON.stringify({ ...data, payload: shared });
    if (source.output !== (restore ? b : a)) return;
    replacements.push({
      item: { ...source, output: restore ? a : b },
      textMatchesWrite: shared.textMatchesWrite,
    });
  }
  return replacements;
}

// An immediate batch of full read-backs over exactly the preceding series
// of writes can disclose exact equality with the already-visible arguments.
// A focused reread, a diagnostic, a missing file, a newline conversion or
// one cut-short result keeps the entire batch literal. Only the content
// field can vary. The path, hash, byte count and revision stay on the read.
export function writeReadbacks(
  input: unknown[],
  restore: boolean,
  keepLiteral?: (index: number) => boolean,
) {
  const items = input.slice();
  const refs = new Map<number, { textMatchesWrite: string; multi: boolean }>();
  let writes: Written[] = [];
  for (let i = 0; i < input.length;) {
    const calls: Row[] = [];
    while (i < input.length) {
      const item = input[i];
      if (!record(item) || item.type !== 'function_call') break;
      calls.push(item);
      i++;
    }
    if (!calls.length) {
      const previous = input[i],
        next = input[i + 1];
      if (
        !record(previous) ||
        previous.type !== 'message' ||
        previous.role !== 'assistant' ||
        !record(next) ||
        next.type !== 'function_call'
      )
        writes = [];
      i++;
      continue;
    }
    const outputs = input.slice(i, i + calls.length);
    if (
      outputs.length !== calls.length ||
      !outputs.every(record) ||
      !outputs.every(
        (item, k) => item.type === 'function_call_output' && item.call_id === calls[k]!.call_id,
      )
    )
      break;
    const edit = calls.length === 1 && written(calls[0]!, outputs[0]!);
    if (edit) {
      const prior = writes.at(-1);
      // Multi-file calls are their own group. Older transcripts started
      // a new run of single writes immediately after such a boundary.
      if (prior && (prior.slot > 0 || edit.length > 1 || prior.index + 1 !== edit[0]!.index))
        writes = [];
      writes.push(...edit);
    } else {
      const next = input[i + calls.length];
      const multi = writes.length > 1 && writes.at(-1)!.slot > 0;
      const checkpoint =
        writes.length >= 2 && calls.length === writes.length && record(next) && next.role === 'user'
          ? object(next.content)?.codingCheckpoint
          : undefined;
      if (
        record(checkpoint) &&
        checkpoint.authority === 'guidance-only' &&
        !('reviews' in checkpoint || 'diagnostics' in checkpoint) &&
        (!multi ||
          (checkpoint.format === 'workspace-progress-v1' &&
            checkpoint.changedFilesInLatestEdit === writes.length &&
            checkpoint.matchingWholeFiles === writes.length &&
            checkpoint.repeatedReads === 0))
      ) {
        const group = substitute(calls, outputs, writes, restore);
        if (group) {
          const start = writes.at(-1)!.index + 1;
          if (!keepLiteral || !group.some((_, k) => keepLiteral(start + k))) {
            for (const [k, v] of group.entries()) {
              items[i + k] = v.item;
              refs.set(start + k, { textMatchesWrite: v.textMatchesWrite, multi });
            }
          }
        }
      }
      writes = [];
    }
    // Preserve the historical single-write layout. For a multi-file call,
    // both sameAs and reuse already point to the original read with the
    // path, byte count and exact edits[k].content location.
    if (refs.size)
      for (const [k, source] of outputs.entries()) {
        if (
          calls[k]!.name !== 'workspace_read' ||
          typeof source.output !== 'string' ||
          (!source.output.startsWith(
            '{"status":"FAILED","reason":"READ_ALREADY_VISIBLE","reuse":',
          ) &&
            !source.output.startsWith('{"status":"OK","sameAs":"projectToolObservations['))
        )
          continue;
        const value = object(source.output);
        if (!value || 'payload' in value) continue;
        const { textMatchesWrite: _, ...plain } = value;
        const index =
          plain.reason === 'READ_ALREADY_VISIBLE'
            ? plain.reuse
            : typeof plain.sameAs === 'string'
              ? Number(/^projectToolObservations\[(\d+)\]$/.exec(plain.sameAs)?.[1])
              : undefined;
        const ref = typeof index === 'number' && refs.get(index);
        if (!ref) continue;
        const a = JSON.stringify(plain);
        const explicit = JSON.stringify({ ...plain, textMatchesWrite: ref.textMatchesWrite });
        const b = ref.multi ? a : explicit;
        // Older multi-file refusals repeated the pointer. Restore those
        // receipts only when the entire additional field matches exactly.
        const legacy =
          restore && ref.multi && plain.status === 'FAILED' && source.output === explicit;
        if (!legacy && source.output !== (restore ? b : a))
          return { items: input, refs: new Set<number>() };
        items[i + k] = { ...source, output: restore ? a : b };
      }
    i += calls.length;
  }
  return { items, refs: new Set(refs.keys()) };
}

export function restoredReadbacks(input: unknown[], rows: readonly Row[]) {
  const project = projectReadbacks(projectListDigests(input, rows, true), rows, true);
  const writes = writeReadbacks(project.items, true);
  for (const i of project.refs) writes.refs.add(i);
  return writes;
}

// A result identifier in a visible prompt, message or declaration may be
// used to cite the original tool evidence. Never demote its disclosure. The
// private packet always contains these IDs, so inspect only the outgoing body.
export function modelReadbacks(body: Row, rows: readonly Row[], enabled: boolean) {
  const input = body.input as unknown[];
  if (!enabled) return { items: input, refs: new Set<number>() };
  let visible: string | undefined;
  const keepLiteral = (i: number) => {
    const row = rows[i];
    if (
      row?.name !== 'workspace.read' ||
      typeof row.requestId !== 'string' ||
      typeof row.resultArtifactHash !== 'string'
    )
      return true;
    visible ??= JSON.stringify(body);
    return visible.includes(row.requestId) || visible.includes(row.resultArtifactHash);
  };
  const writes = writeReadbacks(input, false, keepLiteral);
  const project = projectReadbacks(writes.items, rows, false, keepLiteral);
  for (const i of writes.refs) project.refs.add(i);
  return { ...project, items: projectListDigests(project.items, rows, false) };
}
