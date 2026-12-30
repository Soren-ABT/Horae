import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import { hasDuplicateJsonKeys } from '../../contracts/src/json-member-keys.js';
import { WorkspaceToolCallSchema, WORKSPACE_LIMITS } from '../../contracts/src/workspace.js';
import { record, type Row } from './coding-chat-packets.js';

export function rejectedBatchMessage(rejections: readonly string[]) {
  return (
    'Native tool batch rejected: ' +
    rejections.join('; ') +
    '. Only the advertised tools exist; tools.discover expands the grant but never invents a tool.'
  );
}

const status = 'INVALID_ARGUMENTS';
const tool = 'workspace_edit';
const ops = 'create|write|replace|delete|append|patch';
const invalid = (reason: string, detail: Row) => ({
  reason,
  raw: canonicalJson({ reason, status, tool, version: 1 }),
  projected: JSON.stringify({ status, executed: false, ...detail }),
});

// Re-run only the argument validator. No guesses about a filename, contents,
// operation, advertised grant, or file version. Keep both the original list
// of parser choices and the missing fields of the actual rejected item.
function diagnostics(args: unknown) {
  if (
    !record(args) ||
    Object.keys(args).length !== 2 ||
    typeof args.expectedRevisionHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(args.expectedRevisionHash) ||
    !Array.isArray(args.edits) ||
    args.edits.length > WORKSPACE_LIMITS.edits ||
    !args.edits.every(
      (e) => record(e) && !(typeof e.expectedHash === 'string' && e.expectedHash.startsWith('@')),
    )
  )
    return [];
  const result = WorkspaceToolCallSchema.safeParse({ name: 'workspace.edit', arguments: args });
  if (result.success) return [];
  const issue = result.error.issues[0];
  if (!issue) return [];
  const [root, field, n, key] = issue.path;
  if (root !== 'arguments' || field !== 'edits' || typeof n !== 'number' || issue.path.length !== 4)
    return [];
  const row = args.edits[n]!;
  const actual = issue.path.join('.') + ': ' + issue.message;
  if (key === 'op' && issue.code === 'invalid_union' && !Object.hasOwn(row, 'op')) {
    const missing = ['op', 'path', 'expectedHash'].filter((k) => !Object.hasOwn(row, k));
    const reason = 'edits[' + n + '] missing ' + missing.join(', ') + '. Use advertised ops only.';
    const choices = [ops + '|copy', ops].map((parserOps) =>
      invalid(
        'arguments.edits.' +
          n +
          ".op: Invalid discriminator value. Expected '" +
          parserOps.replaceAll('|', "' | '") +
          "'",
        { reason, parserOps },
      ),
    );
    return choices[0]!.reason === actual ? choices : [];
  }
  if (key !== 'path' || issue.code !== 'custom' || typeof row.path !== 'string') return [];
  const path = row.path.toLowerCase();
  const first = args.edits.findIndex(
    (e) => typeof e.path === 'string' && e.path.toLowerCase() === path,
  );
  if (first < 0 || first >= n) return [];
  const samePath = [first, n];
  const now = invalid(
    'arguments.edits.' +
      n +
      '.path: Same file as edits[' +
      first +
      ']. Use one edit per path. Combine non-overlapping hunks in one patch if offered.',
    {
      reason: 'One edit per path. Combine disjoint hunks in one patch if offered.',
      samePath,
    },
  );
  if (now.reason !== actual) return [];
  const old = invalid(
    'arguments.edits: Use one edit per path per batch. Combine changes to the same file in one patch with non-overlapping hunks.',
    {
      reason: 'One edit per path per batch. Combine disjoint hunks in one patch if offered.',
      samePath,
    },
  );
  return [now, old];
}

// Restrict this projection to a single, already verified host rejection.
// Extra diagnostic fields, noncanonical JSON and unknown validators stay literal.
export function editRejection(text: string, args: unknown) {
  return diagnostics(args).find((item) => item.raw === text)?.projected ?? text;
}

export function validEditRejection(
  facts: readonly unknown[],
  calls: readonly Row[],
  outputs: readonly string[],
  messages: readonly Row[],
) {
  if (
    !facts.some(
      (v) =>
        record(v) &&
        !('payload' in v) &&
        ('parserOps' in v ||
          'samePath' in v ||
          (v.status === status && v.executed === false && !('tool' in v))),
    )
  )
    return true;
  const call = calls[0];
  if (
    calls.length !== 1 ||
    outputs.length !== 1 ||
    call?.name !== tool ||
    typeof call.arguments !== 'string' ||
    hasDuplicateJsonKeys(call.arguments)
  )
    return false;
  const match = diagnostics(JSON.parse(call.arguments)).find(
    (item) => item.projected === outputs[0],
  );
  if (!match) return false;
  const text = rejectedBatchMessage(['INVALID_ARGUMENTS workspace.edit: ' + match.reason]);
  const hash = createHash('sha256').update(text).digest('hex');
  return messages.some(
    (m) =>
      m.role === 'assistant' &&
      m.authority === 'untrusted-assistant-work' &&
      m.currentVersion === true &&
      m.text === text &&
      m.artifactHash === hash,
  );
}
