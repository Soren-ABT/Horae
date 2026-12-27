import { canonicalJson } from '../../contracts/src/index.js';
import {
  WORKSPACE_LIMITS,
  WorkspaceEditSchema,
  WorkspaceToolCallSchema,
  type WorkspaceEdit,
} from '../../contracts/src/workspace.js';
import type { NativeCompletion } from '../../providers/src/native-conversation.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import { workspaceEditDeclaration } from './tool-registry.js';
import { ProjectPathSchema } from '../../contracts/src/project.js';

type EditCall = Extract<
  ReturnType<typeof WorkspaceToolCallSchema.parse>,
  { name: 'workspace.edit' }
>;
type Replacement = Extract<WorkspaceEdit, { op: 'replace' | 'patch' }>;
type Row = Record<string, unknown>;
const record = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);

// A separate path can still have a semantic prerequisite. Identify candidates
// for a fresh proposal without implicitly executing or rebasing any sibling.
export function retryDisposition(calls: NativeCompletion['calls'], index: number) {
  const own = calls[index]?.arguments;
  if (calls.length < 2 || calls[index]?.name !== 'workspace_edit' || !record(own)) return;
  const dependent = 'REVIEW_DEPENDENCIES';
  const seen = new Map<string, number>();
  for (const [i, c] of calls.entries()) {
    const args = c.arguments;
    if (
      c.notDeclared ||
      c.name !== 'workspace_edit' ||
      !record(args) ||
      Object.keys(args).length !== 2 ||
      args.expectedRevisionHash !== own.expectedRevisionHash ||
      !Array.isArray(args.edits) ||
      !args.edits.length ||
      args.edits.length > WORKSPACE_LIMITS.edits
    )
      return dependent;
    for (const edit of args.edits) {
      if (!record(edit) || !ProjectPathSchema.safeParse(edit.path).success) return dependent;
      const path = String(edit.path).toLowerCase(),
        prev = seen.get(path);
      if (prev !== undefined && prev !== i && (prev === index || i === index)) return dependent;
      seen.set(path, i);
    }
  }
  return 'REVIEW_SEPARATELY';
}

// Never infer the patch grant from a tool name, a model argument or an old
// user packet alone. Both the real declaration and the packet must offer it.
export function patchOnWire(native: ProviderRequest['native']) {
  if (!native) return false;
  const body = native.body;
  const tools =
    native.provider === 'google' && record(body.config) && Array.isArray(body.config.tools)
      ? body.config.tools.flatMap((g) =>
          record(g) && Array.isArray(g.functionDeclarations) ? g.functionDeclarations : [],
        )
      : body.tools;
  if (!Array.isArray(tools)) return false;
  const offered = tools.filter((t) => t?.name === 'workspace_edit');
  if (offered.length !== 1) return false;
  const parameters =
    native.provider === 'anthropic' ? offered[0].input_schema : offered[0].parameters;
  return (
    workspaceEditDeclaration(
      { oneOf: [{ properties: { name: { const: 'workspace.edit' }, arguments: parameters } }] },
      'patch',
    ) === 'offered'
  );
}

/** Lossless normalization of repeated exact replacements on one frozen base.
 * No writes, deletes, metadata, wrappers, case aliases, or dependency on a
 * previous edit's result. Normal patch preflight resolves all anchors against
 * original bytes and rejects overlap before any file is published. */
export function atomicReplacements(calls: NativeCompletion['calls']): EditCall | undefined {
  if (!calls.length || calls.length > WORKSPACE_LIMITS.edits) return;
  let expectedRevisionHash: string | undefined,
    count = 0,
    repeated = false;
  const groups = new Map<string, Replacement[]>();
  for (const c of calls) {
    const args = c.arguments;
    if (
      c.notDeclared ||
      c.name !== 'workspace_edit' ||
      !record(args) ||
      Object.keys(args).length !== 2 ||
      typeof args.expectedRevisionHash !== 'string' ||
      !Array.isArray(args.edits) ||
      !args.edits.length ||
      (count += args.edits.length) > WORKSPACE_LIMITS.edits
    )
      return;
    expectedRevisionHash ??= args.expectedRevisionHash;
    if (args.expectedRevisionHash !== expectedRevisionHash) return;
    for (const raw of args.edits) {
      const parsed = WorkspaceEditSchema.safeParse(raw);
      if (!parsed.success) return;
      const e = parsed.data;
      if (e.op !== 'replace' && e.op !== 'patch') return;
      const group = groups.get(e.path);
      if (!group) groups.set(e.path, [e]);
      else {
        if (group[0]!.expectedHash !== e.expectedHash) return;
        repeated = true;
        group.push(e);
      }
    }
    // A shorter patch must never launder a single oversized input call.
    if (
      Buffer.byteLength(canonicalJson({ name: 'workspace.edit', arguments: args })) >
      WORKSPACE_LIMITS.callBytes
    )
      return;
  }
  if (!repeated) return;
  const edits = [...groups.values()].map((group) => {
    const first = group[0]!;
    if (group.length === 1) return first;
    const hunks = group.flatMap((e) =>
      e.op === 'patch' ? e.hunks : [{ oldText: e.oldText, newText: e.newText }],
    );
    return { op: 'patch', path: first.path, expectedHash: first.expectedHash, hunks };
  });
  const call = WorkspaceToolCallSchema.safeParse({
    name: 'workspace.edit',
    arguments: { expectedRevisionHash, edits },
  });
  if (
    !call.success ||
    call.data.name !== 'workspace.edit' ||
    Buffer.byteLength(canonicalJson(call.data)) > WORKSPACE_LIMITS.callBytes
  )
    return;
  return call.data;
}
