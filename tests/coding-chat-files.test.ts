import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { chatFileEvidence } from '../packages/kernel/src/coding-chat-files.js';
import { identicalReads } from '../packages/kernel/src/coding-chat-reads.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const path = 'src/format.ts',
  revision = hash('head');
const text = '\uFEFFbefore\r\n';
const file = hash(text);
const size = Buffer.byteLength(text);
const source = { path, artifactHash: file, offsetBytes: 0, lengthBytes: size };
const identity = {
  workspaceId: 'w',
  snapshotId: 's',
  manifestHash: hash('manifest'),
  revisionHash: revision,
  status: 'OK',
};
const body = {
  ...identity,
  payload: { kind: 'read', path, text, offsetBytes: 0, bytesRead: size },
  sourceRefs: [source],
  scannedBytes: size,
  truncated: false,
  nextCursor: null,
  nextOffsetBytes: null,
};
function observe(
  files: ReturnType<typeof chatFileEvidence>,
  patch: object = {},
  args: object = {},
  meta: object = {},
) {
  const content = JSON.stringify({ ...body, ...patch });
  const row = {
    ...identity,
    requestId: 'r',
    name: 'workspace.read',
    authority: 'untrusted-source-evidence',
    recalled: false,
    resultRevisionHash: revision,
    resultArtifactHash: hash(content),
    content,
    ...meta,
  };
  identicalReads(undefined, files.read)(row, 0, { path, offsetBytes: 0, maxBytes: 4096, ...args });
}
const write = { op: 'write', path, expectedHash: file, content: 'after\n' };
const args = (...edits: unknown[]) => ({ expectedRevisionHash: revision, edits });
const receipt = (before: string | null, after: string | null, target = path) => ({
  prior: new Map([[target, before]]),
  files: new Map([[target, after]]),
});
const stored = hash('\uFEFFafter\r\n');
it('derives the same file bytes as workspace settlement across successive edits, deletion and recreation', () => {
  const files = chatFileEvidence();
  observe(files);
  expect(files.matches(args(write), receipt(file, stored), revision)).toBe(true);
  const appended = hash('\uFEFFafter\r\nnext\r\n');
  expect(
    files.matches(
      args({ op: 'append', path, expectedHash: stored, content: 'next\n' }),
      receipt(stored, appended),
      revision,
    ),
  ).toBe(true);
  expect(
    files.matches(
      args({ op: 'delete', path, expectedHash: appended }),
      receipt(appended, null),
      revision,
    ),
  ).toBe(true);
  expect(
    files.matches(
      args({ op: 'create', path, expectedHash: null, content: 'abc\n' }),
      receipt(null, hash('abc\n')),
      revision,
    ),
  ).toBe(true);
  expect(
    files.matches(
      args({ op: 'append', path, expectedHash: hash('abc\n'), content: 'd\n' }),
      receipt(hash('abc\n'), hash('abc\nd\n')),
      revision,
    ),
  ).toBe(true);
});
it.each([
  ['missing read', null],
  ['omitted source', { sourceRefs: [] }],
  ['ambiguous sources', { sourceRefs: [source, source] }],
  ['wrong path', { sourceRefs: [{ ...source, path: 'elsewhere' }] }],
  ['wrong hash', { sourceRefs: [{ ...source, artifactHash: hash('wrong') }] }],
  ['offset', { sourceRefs: [{ ...source, offsetBytes: 1 }] }],
  ['length', { sourceRefs: [{ ...source, lengthBytes: size - 1 }] }],
  ['truncated', { truncated: true }],
  ['cursor', { nextCursor: 1 }],
  ['continuation', { nextOffsetBytes: size }],
  ['short read', { payload: { ...body.payload, text: 'short', bytesRead: 5 } }],
  ['different requested path', {}, { path: 'other.ts' }],
  ['wrong issue offset', {}, { offsetBytes: 1 }],
  ['recalled', {}, {}, { recalled: true }],
  ['reference', {}, {}, { contentReference: 'not a page' }],
  ['snapshot', {}, {}, { name: 'project.read' }],
  ['detached result', {}, {}, { resultArtifactHash: hash('other') }],
] as const)('does not infer file style from %s', (_kind, patch, input = {}, meta = {}) => {
  const files = chatFileEvidence();
  if (patch) observe(files, patch, input, meta);
  expect(files.matches(args(write), receipt(file, stored), revision)).toBe(false);
});
it('rejects a claimed change with unstylized bytes when the reviewed original requires CRLF', () => {
  const files = chatFileEvidence();
  observe(files);
  expect(files.matches(args(write), receipt(file, hash(write.content)), revision)).toBe(false);
});
it('does not permit a changed or unobserved sibling to disappear from the manifest diff', () => {
  const other = { op: 'create', path: 'other.ts', expectedHash: null, content: 'x' };
  const changed = receipt(null, hash('x'), 'other.ts');
  for (const withRead of [false, true]) {
    const files = chatFileEvidence();
    if (withRead) observe(files);
    expect(files.matches(args(write, other), changed, revision)).toBe(false);
    expect(files.matches(args({ ...write, content: 'before\n' }, other), changed, revision)).toBe(
      withRead,
    );
  }
});

it.each(['write', 'delete'] as const)(
  'publishes no byte evidence from a rejected transaction (%s)',
  (mode) => {
    const files = chatFileEvidence();
    observe(files);
    const sibling = { op: 'create', path: 'new.ts', expectedHash: null, content: 'other' };
    const first = mode === 'delete' ? { op: 'delete', path, expectedHash: file } : write;
    const malformed = receipt(file, mode === 'delete' ? null : stored);
    expect(files.matches(args(first, sibling), malformed, revision)).toBe(false);
    expect(files.matches(args(write), receipt(file, stored), revision)).toBe(true);
  },
);
it('discards staged changes when a receipt mentions an unrelated file', () => {
  const files = chatFileEvidence();
  observe(files);
  const create = { ...write, op: 'create', expectedHash: null, path: 'new.ts' };
  const unchanged = { ...write, content: 'before\n' };
  const clean = () => receipt(null, hash(create.content), create.path);
  const malformed = clean();
  malformed.files.set('unknown.ts', hash('other'));
  malformed.prior.set('unknown.ts', null);
  expect(files.matches(args(create, unchanged), malformed, revision)).toBe(false);
  expect(files.matches(args(create, unchanged), clean(), revision)).toBe(true);
});
it.each(['not-json', 'null', '[]', '{"payload":null}'])(
  'ignores an invalid literal read body (%s)',
  (content) => {
    const files = chatFileEvidence();
    files.read({ content }, { path, text });
    expect(files.matches(args(write), receipt(file, stored), revision)).toBe(false);
  },
);
it.each(['\0bad', '\ud800bad', '\udc00bad'])(
  'does not turn malformed workspace text into byte evidence (%j)',
  (value) => {
    const files = chatFileEvidence();
    const bytesRead = Buffer.byteLength(value);
    const expectedHash = hash(value);
    observe(files, {
      payload: { ...body.payload, text: value, bytesRead },
      sourceRefs: [{ ...source, artifactHash: expectedHash, lengthBytes: bytesRead }],
    });
    const next = { ...write, expectedHash, content: '\uFEFFchanged\n' };
    expect(files.matches(args(next), receipt(expectedHash, hash('changed\n')), revision)).toBe(
      false,
    );
  },
);
it.each(['create', 'append', 'delete', 'patch'] as const)(
  'rejects a later literal read contradicting a successful %s even if the original was unknown',
  (op) => {
    const files = chatFileEvidence();
    const expectedHash = op === 'create' ? null : hash('prior');
    const next = op === 'delete' ? null : hash('new');
    const edit =
      op === 'delete'
        ? { op, expectedHash, path }
        : op === 'patch'
          ? { op, expectedHash, path, hunks: [{ oldText: 'prior', newText: 'new' }] }
          : { op, expectedHash, path, content: 'new' };
    expect(files.matches(args(edit), receipt(expectedHash, next), revision)).toBe(true);
    observe(files);
    expect(files.matches(args(write), receipt(file, stored), revision)).toBe(false);
  },
);
