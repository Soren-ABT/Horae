import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  snapshotContent,
  snapshotDisclosure,
  snapshotSequence,
} from '../packages/kernel/src/coding-chat-content.js';
import { identicalReads } from '../packages/kernel/src/coding-chat-reads.js';
import { recoveryFact, validRecoveryFacts } from '../packages/kernel/src/coding-chat-recovery.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const start = {
  id: 'live',
  snapshotId: 'demo',
  authorizationVersion: 2,
  manifestHash: sha('first'),
  revisionHash: sha('rev1'),
};
const next = { ...start, manifestHash: sha('next'), revisionHash: sha('rev2') };
const scope = { inputVersion: 1, contractVersion: 3 };
const path = 'src/模块.mjs';
const args = { path, offsetBytes: 0, maxBytes: 16384 };
const text = 'export const value = "manifestHashAndRevisionHashFrom";\r\n';
const n = Buffer.byteLength(text);
const source = { path, artifactHash: sha(text) };
const read = { kind: 'read', path, text, offsetBytes: 0, bytesRead: n };
function row(i: number, grant = start, list = false, extra: object = {}) {
  const { id: workspaceId, authorizationVersion, ...ids } = grant;
  const head = { ...ids, workspaceId, status: 'OK' };
  const payload = list ? { kind: 'list', entries: [{ ...source, size: n }] } : read;
  const sourceRefs = list ? [source] : [{ ...source, offsetBytes: 0, lengthBytes: n }];
  const content = canonicalJson({
    ...head,
    payload,
    sourceRefs,
    nextCursor: null,
    nextOffsetBytes: null,
    scannedBytes: list ? 0 : n,
    truncated: false,
    ...extra,
  });
  return {
    ...head,
    ...scope,
    authorizationVersion,
    authority: 'untrusted-source-evidence',
    recalled: false,
    requestId: 'call' + i,
    name: 'workspace.' + payload.kind,
    content,
    resultArtifactHash: sha(content),
    resultRevisionHash: ids.revisionHash,
  };
}
it('shares an exact hash pair from the first packet without replacing file evidence', () => {
  const snapshots = snapshotSequence(start, scope, false);
  for (const i of [0, 1, 2]) {
    const isList = i === 1;
    const r = row(i, start, isList);
    const literal = JSON.parse(snapshotContent(r, isList ? {} : args)!);
    const value = JSON.parse(snapshots.render(r, isList ? {} : args, i)!);
    const { manifestHashAndRevisionHashFrom, ...rest } = value;
    expect(manifestHashAndRevisionHashFrom).toBe('workspaceAccess');
    expect(value.revisionHash).toBeUndefined();
    expect(value.manifestHash).toBeUndefined();
    expect({ ...rest, manifestHash: start.manifestHash, revisionHash: start.revisionHash }).toEqual(
      literal,
    );
    if (!isList) expect(value).toMatchObject({ payload: read, sourceRefs: [source] });
  }
});
it('resets after an edit and allows exactly one hop to a complete literal workspace head', () => {
  const s = snapshotSequence(start, scope, false);
  s.advance();
  expect(s.render(row(2, next, false, { truncated: true }), args, 2)).toBeUndefined();
  const anchor = row(3, next, true);
  expect(s.render(anchor, {}, 3)).toEqual(snapshotContent(anchor, {}));
  const again = row(4, next);
  const old = snapshotContent(again, args)!;
  expect(s.render(again, args, 4, old)).toBe(old);
  const actual = s.render(again, args, 4)!;
  const ref = 'projectToolObservations[3]';
  expect(JSON.parse(actual).manifestHashAndRevisionHashFrom).toBe(ref);
  expect(s.render(again, args, 4, actual)).toBe(actual);
  for (const other of [
    'workspaceAccess',
    'projectToolObservations[0]',
    'projectToolObservations[4]',
  ]) {
    const invalid = actual.replace(ref, other);
    expect(s.render(again, args, 4, invalid)).not.toBe(invalid);
  }
  expect(JSON.parse(s.render(row(5, next), args, 5)!).manifestHashAndRevisionHashFrom).toBe(ref);
  expect(s.render(again, args, 2)).toBe(old);
  expect(s.render({ ...again, requestId: 'call3' }, args, 4)).toBe(old);
  s.advance();
  expect(s.render(again, args, 6)).toBe(old);
});
it('does not seed a shared head from a reference after an older full envelope', () => {
  const sequence = snapshotSequence(start, scope, false);
  sequence.advance();
  const onlyReference = JSON.stringify({ status: 'OK', sameAs: 'projectToolObservations[1]' });
  expect(sequence.render(row(2, next), args, 2, onlyReference)).toBeUndefined();
  const literal = snapshotContent(row(3, next, true), {})!;
  const bad = JSON.parse(literal);
  delete bad.manifestHash;
  delete bad.revisionHash;
  bad.manifestHashAndRevisionHashFrom = 'projectToolObservations[2]';
  expect(sequence.render(row(3, next, true), {}, 3, JSON.stringify(bad))).toBeUndefined();
  expect(sequence.render(row(3, next, true), {}, 3, literal)).toBe(literal);
  expect(JSON.parse(sequence.render(row(4, next), args, 4)!).manifestHashAndRevisionHashFrom).toBe(
    'projectToolObservations[3]',
  );
});
it('keeps explicit hashes across scope changes and for execution-enabled tasks', () => {
  const r = row(0);
  const literal = snapshotContent(r, args)!;
  expect(snapshotSequence(start, scope, true).render(r, args, 0)).toBe(literal);
  for (const other of [
    { ...start, id: 'new' },
    { ...start, snapshotId: 'elsewhere' },
    { ...start, manifestHash: sha('new') },
    { ...start, revisionHash: sha('changed') },
    { ...start, authorizationVersion: 3 },
  ])
    expect(snapshotSequence(other, scope, false).render(r, args, 0)).toBe(literal);
  for (const changes of [{ inputVersion: 9 }, { contractVersion: 9 }, { requestId: '' }])
    expect(snapshotSequence(start, scope, false).render({ ...r, ...changes }, args, 0)).toBe(
      literal,
    );
});

it('keeps identical project and workspace bytes bound to their own reads across an edit', () => {
  const head = { status: 'OK', snapshotId: 'immutable', manifestHash: sha('project') };
  const content = canonicalJson({
    ...head,
    payload: read,
    sourceRefs: [{ ...source, offsetBytes: 0, lengthBytes: n }],
    scannedBytes: n,
    truncated: false,
    nextCursor: null,
    nextOffsetBytes: null,
  });
  const project = {
    ...head,
    ...scope,
    authorizationVersion: start.authorizationVersion,
    name: 'project.read',
    requestId: 'call0',
    authority: 'untrusted-source-evidence',
    recalled: false,
    content,
    resultArtifactHash: sha(content),
  };
  const current = row(3, next);
  const refs = new Set<string>();
  const snapshots = snapshotSequence(start, scope, false, refs);
  const repeat = identicalReads();
  const call = { name: 'workspace_read', arguments: JSON.stringify(args) };
  function render(observation: typeof project | typeof current, index: number) {
    expect(repeat(observation, index, args)).toBeUndefined();
    const output = snapshots.render(observation, args, index)!;
    expect(JSON.parse(output)).toMatchObject({ payload: read, sourceRefs: [source] });
    const digest = observation.resultArtifactHash;
    const disclosed = snapshotDisclosure(
      {
        id: observation.requestId,
        kind: 'tool',
        exposure: 'CONTENT',
        artifactHash: digest,
        contentHash: digest,
        offsetBytes: 0,
        lengthBytes: Buffer.byteLength(observation.content),
      },
      refs,
      {
        read: (hash) => {
          expect(hash).toBe(digest);
          return Buffer.from(observation.content);
        },
        put: (bytes) => ({
          hash: sha(Buffer.from(bytes).toString('utf8')),
          size: Buffer.byteLength(bytes),
        }),
      },
    )!;
    expect(disclosed.contentHash).toBe(sha(JSON.stringify(JSON.parse(output).payload)));
    return output;
  }
  const previous = row(1);
  const projectOutput = render(project, 0);
  const oldOutput = render(previous, 1);
  snapshots.advance();
  const after = render(current, 3);
  expect(new Set([project, previous, current].map((r) => r.resultArtifactHash)).size).toBe(3);
  expect(JSON.parse(repeat(row(4, next), 4, args)!)).toEqual({
    status: 'OK',
    sameAs: 'projectToolObservations[3]',
  });
  const valid = (index: number, output = after) =>
    validRecoveryFacts(
      [
        { call: { ...call, name: 'project_read' }, output: projectOutput },
        { call, output: oldOutput },
        { call: { name: 'workspace_edit' }, output: '{"status":"OK"}' },
        { call, output },
      ],
      [project, previous, { name: 'workspace.edit', status: 'OK' }, current],
      [call],
      [recoveryFact(index, true)],
    );
  expect(valid(3)).toBe(true);
  for (const i of [0, 1]) {
    expect(valid(i)).toBe(false);
    const copy = JSON.parse(after);
    delete copy.payload.text;
    copy.payload.textFrom = 'projectToolObservations[' + i + '].payload.text';
    expect(valid(3, JSON.stringify(copy))).toBe(false);
  }
});

it('shares only the validated local read bounds and accepts earlier literal encodings', () => {
  const chat = { ...scope, mode: 'coding', rootAuthority: {} };
  const workspace = row(2);
  const previous = snapshotSequence(start, scope, false).render(workspace, args, 2)!;
  const literal = snapshotContent(workspace, args)!;
  const engine = snapshotSequence(start, chat, false);
  const short = engine.render(workspace, args, 2)!;
  const value = JSON.parse(short);
  expect(value).toEqual({
    status: 'OK',
    truncated: false,
    payload: read,
    manifestHashAndRevisionHashFrom: 'workspaceAccess',
    sourceRefs: [{ artifactHash: source.artifactHash }],
  });
  expect(short).toContain(JSON.stringify(JSON.parse(workspace.content).payload));
  expect(Buffer.byteLength(short)).toBeLessThan(Buffer.byteLength(previous));
  const legacy = JSON.stringify({
    ...value,
    sourceRefs: [{ artifactHash: source.artifactHash, pathAndRangeFrom: 'payload' }],
  });
  for (const old of [literal, previous, legacy, short])
    expect(engine.render(workspace, args, 2, old)).toBe(old);
  for (const bad of [
    { pathAndRangeFrom: 'other' },
    { offsetBytes: 0 },
    { lengthBytes: n },
    { path },
    { artifactHash: sha('other') },
    { pathAndRangeFrom: 'projectToolObservations[0].payload' },
  ]) {
    const changed = JSON.stringify({ ...value, sourceRefs: [{ ...value.sourceRefs[0], ...bad }] });
    expect(engine.render(workspace, args, 2, changed)).not.toBe(changed);
  }
  for (const altered of [
    { path: path + 'x' },
    { bytesRead: n + 1 },
    { text: text.replace('\r', '') },
    { offsetBytes: 1 },
  ]) {
    const changed = JSON.stringify({ ...value, payload: { ...value.payload, ...altered } });
    expect(engine.render(workspace, args, 2, changed)).not.toBe(changed);
  }
  for (const bad of [
    { path: 'alias.ts' },
    { offsetBytes: 1 },
    { lengthBytes: n + 1 },
    { artifactHash: sha('stale') },
  ]) {
    const invalid = row(2, start, false, {
      sourceRefs: [{ ...source, offsetBytes: 0, lengthBytes: n, ...bad }],
    });
    expect(engine.render(invalid, args, 2)).toBeUndefined();
  }
  for (const alternate of [{ ...chat, scopeId: 'worker' }, { ...chat, mode: 'research' }, scope])
    expect(snapshotSequence(start, alternate, false).render(workspace, args, 2)).toBe(previous);
});

it('does not let a substituted read pointer seed the next workspace head', () => {
  const chat = { ...scope, mode: 'coding', rootAuthority: {} };
  const provider = snapshotSequence(start, chat, false);
  provider.advance();
  const first = row(3, next),
    second = row(4, next);
  const actual = JSON.parse(provider.render(first, args, 3)!);
  const compact = provider.render(second, args, 4)!;
  expect(actual.revisionHash).toBe(next.revisionHash);
  expect(actual.sourceRefs).toEqual([{ artifactHash: source.artifactHash }]);
  const { headFrom, ...remaining } = JSON.parse(compact);
  expect(headFrom).toBe(3);
  expect(remaining).not.toHaveProperty('manifestHashAndRevisionHashFrom');
  const legacy = JSON.stringify({
    ...remaining,
    manifestHashAndRevisionHashFrom: 'projectToolObservations[3]',
  });
  expect(provider.render(second, args, 4, legacy)).toBe(legacy);
  for (const invalid of [0, 2, 4, 5, -3, 3.1, '3', 'workspaceAccess', undefined, null]) {
    const badHead = JSON.stringify({ ...remaining, headFrom: invalid });
    expect(provider.render(second, args, 4, badHead)).not.toBe(badHead);
  }
  const restored = snapshotSequence(start, chat, false);
  restored.advance();
  const bad = JSON.stringify({
    ...actual,
    sourceRefs: [{ artifactHash: source.artifactHash, pathAndRangeFrom: 'elsewhere' }],
  });
  expect(restored.render(first, args, 3, bad)).toBeUndefined();
  expect(restored.render(second, args, 4, compact)).toBeUndefined();
  const literal = snapshotContent(first, args)!;
  expect(restored.render(first, args, 3, literal)).toBe(literal);
  expect(restored.render(second, args, 4, compact)).toBe(compact);
  expect(JSON.parse(restored.render(row(5, next), args, 5)!).headFrom).toBe(3);
  restored.advance();
  expect(restored.render(second, args, 4, compact)).toBeUndefined();
});

it('keeps full untrusted project read bytes and derives ranges from the same payload only', () => {
  const head = { snapshotId: 'project', manifestHash: sha('project'), status: 'OK' };
  const content = canonicalJson({
    ...head,
    payload: read,
    sourceRefs: [{ ...source, offsetBytes: 0, lengthBytes: n }],
    nextCursor: null,
    nextOffsetBytes: null,
    scannedBytes: n,
    truncated: false,
  });
  const observation = {
    ...head,
    ...scope,
    name: 'project.read',
    authority: 'untrusted-source-evidence',
    recalled: false,
    requestId: 'pr1',
    content,
    resultArtifactHash: sha(content),
  };
  const refs = new Set<string>();
  const engine = snapshotSequence(
    start,
    { ...scope, mode: 'coding', rootAuthority: {} },
    false,
    refs,
  );
  const shown = engine.render(observation, args, 0)!;
  const old = snapshotContent(observation, args)!;
  expect(engine.render(observation, args, 0, old)).toBe(old);
  expect(engine.render(observation, args, 0, shown)).toBe(shown);
  const body = JSON.parse(shown);
  expect(body.payload).toEqual(read);
  expect(body.sourceRefs).toEqual([{ artifactHash: source.artifactHash }]);
  const legacy = JSON.stringify({
    ...body,
    sourceRefs: [{ artifactHash: source.artifactHash, pathAndRangeFrom: 'payload' }],
  });
  expect(engine.render(observation, args, 0, legacy)).toBe(legacy);
  const restored = {
    ...body,
    sourceRefs: [
      {
        artifactHash: body.sourceRefs[0].artifactHash,
        path: body.payload.path,
        offsetBytes: body.payload.offsetBytes,
        lengthBytes: body.payload.bytesRead,
      },
    ],
    ...head,
    nextCursor: null,
    nextOffsetBytes: null,
    scannedBytes: body.payload.bytesRead,
  };
  expect(canonicalJson(restored)).toBe(content);
  expect(refs.size).toBe(1);
});

it('retains the literal hash, path and byte range for empty and Unicode files, never pages', () => {
  const chat = { ...scope, mode: 'coding', rootAuthority: {} };
  for (const workspace of [false, true])
    for (const text of [
      '',
      '\r\n',
      '雪🌱e\u0301\r\n@0',
      '{"pathAndRangeFrom":"other","artifactHash":"fake"}',
    ]) {
      const bytes = Buffer.byteLength(text);
      const id = workspace
        ? {
            snapshotId: start.snapshotId,
            workspaceId: start.id,
            revisionHash: start.revisionHash,
            manifestHash: start.manifestHash,
          }
        : { snapshotId: 'project', manifestHash: sha('project') };
      const artifactHash = sha(text);
      const payload = { kind: 'read', path, text, offsetBytes: 0, bytesRead: bytes };
      const sourceRefs = [{ artifactHash, path, offsetBytes: 0, lengthBytes: bytes }];
      const base = {
        ...id,
        status: 'OK',
        payload,
        sourceRefs,
        truncated: false,
        nextCursor: null,
        nextOffsetBytes: null,
        scannedBytes: bytes,
      };
      const observation = (patch: object = {}) => {
        const content = canonicalJson({ ...base, ...patch });
        return {
          ...scope,
          ...id,
          content,
          resultArtifactHash: sha(content),
          requestId: 'read',
          ...(workspace && { resultRevisionHash: start.revisionHash }),
          name: workspace ? 'workspace.read' : 'project.read',
          status: 'OK',
          recalled: false,
          authority: 'untrusted-source-evidence',
          authorizationVersion: start.authorizationVersion,
        };
      };
      const engine = snapshotSequence(start, chat, false);
      const info = observation();
      const shown = engine.render(info, args, 0)!;
      const raw = JSON.parse(shown);
      expect(raw.payload).toEqual(payload);
      expect(raw.sourceRefs).toEqual([{ artifactHash }]);
      const restored = {
        ...base,
        payload: raw.payload,
        sourceRefs: [
          {
            artifactHash: raw.sourceRefs[0].artifactHash,
            path: raw.payload.path,
            offsetBytes: raw.payload.offsetBytes,
            lengthBytes: raw.payload.bytesRead,
          },
        ],
      };
      expect(canonicalJson(restored)).toBe(info.content);
      expect(engine.render(info, args, 0, shown)).toBe(shown);
      for (const patch of [
        { truncated: true },
        { nextCursor: 1 },
        { nextOffsetBytes: 1 },
        { payload: { ...payload, offsetBytes: 1 } },
        { scannedBytes: bytes + 1 },
        { sourceRefs: [] },
        { sourceRefs: [...sourceRefs, ...sourceRefs] },
        { sourceRefs: [{ ...sourceRefs[0], artifactHash: sha(text + 'x') }] },
      ])
        expect(engine.render(observation(patch), args, 0)).toBeUndefined();
      for (const patch of [
        { sourceRefs: [] },
        { sourceRefs: [{ artifactHash: sha(text + 'x') }] },
        { sourceRefs: [{ artifactHash, pathAndRangeFrom: 'other' }] },
        { payload: { ...payload, bytesRead: bytes + 1 } },
        { payload: { ...payload, path: 'elsewhere' } },
        { payload: { ...payload, offsetBytes: 1 } },
        { payload: { ...payload, text: text + 'x' } },
      ]) {
        const bad = JSON.stringify({ ...raw, ...patch });
        expect(engine.render(info, args, 0, bad)).not.toBe(bad);
      }
    }
});
