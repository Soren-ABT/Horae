import { createHash } from 'node:crypto';
import { PROJECT_LIMITS } from '../../contracts/src/project.js';
import { WORKSPACE_LIMITS, WorkspaceToolCallSchema } from '../../contracts/src/workspace.js';
import { editedContent } from '../../workspaces/src/edit-content.js';
import { record, type Row } from './coding-chat-packets.js';

type Receipt = {
  files: ReadonlyMap<string, string | null>;
  prior: ReadonlyMap<string, string | null>;
};
type Known = { hash: string; bytes?: Buffer } | null;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// Local to one verified transcript. Do not open a live file or fetch a blob
// to guess line endings. Only complete, literal workspace reads and previously
// confirmed outputs can supply file bytes. A pin by itself carries no bytes.
export function chatFileEvidence() {
  const known = new Map<string, Known>();
  const atHead = new Map<string, string>();
  let consistent = true;
  function read(row: Row, file: { path: string; text: string }) {
    if (
      typeof row.content !== 'string' ||
      /[\0\p{Surrogate}]/u.test(file.text) ||
      Buffer.byteLength(file.text) > PROJECT_LIMITS.readBytes
    )
      return;
    let body: unknown;
    try {
      body = JSON.parse(row.content);
    } catch {
      return;
    }
    if (!record(body)) return;
    const { sourceRefs } = body;
    const ref = Array.isArray(sourceRefs) && sourceRefs.length === 1 ? sourceRefs[0] : null;
    const bytes = Buffer.from(file.text);
    if (
      !record(ref) ||
      ref.path !== file.path ||
      ref.offsetBytes !== 0 ||
      ref.lengthBytes !== bytes.length ||
      ref.artifactHash !== hash(bytes)
    )
      return;
    const prior = known.get(file.path);
    if (prior !== undefined && prior?.hash !== ref.artifactHash) {
      // Only the verified edit sequence can replace or resurrect a file.
      consistent = false;
      return;
    }
    known.set(file.path, { hash: ref.artifactHash, bytes });
    atHead.set(file.path, ref.artifactHash);
  }

  function matches(args: unknown, receipt: Receipt, revision: unknown) {
    if (!consistent) return false;
    const parsed = WorkspaceToolCallSchema.safeParse({ name: 'workspace.edit', arguments: args });
    if (!parsed.success || parsed.data.name !== 'workspace.edit') return false;
    const { edits, expectedRevisionHash } = parsed.data.arguments;
    if (
      expectedRevisionHash !== revision ||
      !receipt.files.size ||
      edits.length < receipt.files.size
    )
      return false;
    const staged = new Map<string, Known>();
    for (const edit of edits) {
      const prior = known.get(edit.path);
      if (prior !== undefined && (prior?.hash ?? null) !== edit.expectedHash) return false;
      const after = receipt.files.get(edit.path);
      if (after !== undefined) {
        if (
          edit.expectedHash !== receipt.prior.get(edit.path) ||
          after === edit.expectedHash ||
          (edit.op === 'delete') !== (after === null)
        )
          return false;
      }
      if (edit.op === 'delete') {
        if (after !== null) return false;
        staged.set(edit.path, null);
        continue;
      }
      let bytes: Buffer;
      if (prior?.bytes || edit.op === 'create') {
        const candidate = editedContent(edit, prior?.bytes);
        if (!candidate.matched || !candidate.bytes) return false;
        bytes = candidate.bytes;
      } else if (edit.op === 'write' && after !== undefined) {
        // Without old bytes accept only a byte-for-byte write.
        bytes = Buffer.from(edit.content);
      } else {
        // Retain the historical receipt check for a traced replacement or
        // append. An unobserved source can never prove an omitted no-op.
        if (after == null) return false;
        staged.set(edit.path, { hash: after });
        continue;
      }
      const actual = hash(bytes);
      if (after === undefined) {
        // The workspace diff excludes files whose bytes did not change.
        if (!prior || actual !== prior.hash) return false;
      } else {
        if (actual !== after) return false;
        staged.set(
          edit.path,
          bytes.length <= WORKSPACE_LIMITS.callBytes ? { hash: actual, bytes } : { hash: actual },
        );
      }
    }
    if (staged.size !== receipt.files.size) return false;
    for (const [path, evidence] of staged) known.set(path, evidence);
    atHead.clear();
    return true;
  }
  return {
    read,
    matches,
    atHead: atHead as ReadonlyMap<string, string>,
    get consistent() {
      return consistent;
    },
  };
}
