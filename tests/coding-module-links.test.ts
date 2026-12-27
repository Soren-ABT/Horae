import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/canonical-json.js';
import { WorkspaceToolResultSchema } from '../packages/contracts/src/workspace.js';
import { codingCheckpoint } from '../packages/kernel/src/coding-checkpoint.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const workspaceAccess = {
  id: 'demo',
  snapshotId: 'seed',
  manifestHash: sha('head'),
  revisionHash: sha('now'),
  authorizationVersion: 1,
  state: 'ACTIVE',
  allowedTools: ['workspace.edit', 'workspace.read', 'workspace.list', 'workspace.search'],
};
const task = {
  mode: 'coding',
  rootAuthority: {},
  contractVersion: 1,
  inputVersion: 1,
  workspaceAccess,
};

function result(requestId: string, kind: string, fields: object) {
  const head = {
    status: 'OK',
    workspaceId: workspaceAccess.id,
    snapshotId: workspaceAccess.snapshotId,
    manifestHash: kind === 'edit' ? sha('before') : workspaceAccess.manifestHash,
    revisionHash: kind === 'edit' ? sha('old') : workspaceAccess.revisionHash,
  };
  const content = canonicalJson(
    WorkspaceToolResultSchema.parse({
      ...head,
      scannedBytes: 0,
      truncated: false,
      nextOffsetBytes: null,
      nextCursor: null,
      ...fields,
    }),
  );
  return {
    ...head,
    requestId,
    content,
    name: 'workspace.' + kind,
    authority: 'untrusted-source-evidence',
    recalled: false,
    currentVersion: true,
    authorizationVersion: 1,
    inputVersion: 1,
    contractVersion: 1,
    resultRevisionHash: workspaceAccess.revisionHash,
    resultArtifactHash: sha(content),
    receiptArtifactHash: sha('receipt:' + content),
  };
}

function pair(a: string, b: string, ts = false, base = '', peer = 'lib.mjs') {
  const path = base + (ts ? 'client.mts' : 'client.mjs');
  const source = (path: string, text: string) => {
    const bytesRead = Buffer.byteLength(text);
    return result(path, 'read', {
      payload: { kind: 'read', path, text, offsetBytes: 0, bytesRead },
      scannedBytes: bytesRead,
      sourceRefs: [{ path, artifactHash: sha(text), offsetBytes: 0, lengthBytes: bytesRead }],
    });
  };
  const edit = result('save', 'edit', {
    payload: {
      kind: 'edit',
      nextRevisionHash: workspaceAccess.revisionHash,
      writtenBytes: Buffer.byteLength(a),
      changes: [{ path, beforeHash: null, afterHash: sha(a) }],
    },
    sourceRefs: [{ path, artifactHash: sha(a) }],
  });
  return (...extra: object[]) => ({
    ...task,
    projectToolObservations: [edit, ...extra, source(path, a), source(peer, b)],
  });
}

it('checks namespace names and an empty export list, and never infers named exports through a star', () => {
  for (const op of ['import', 'export']) {
    for (const [name, source, missing] of [
      ['f', 'export {};', true],
      ['f', 'export * as g from "./peer.mjs";', true],
      ['f', 'export * as f from "./peer.mjs";', false],
      ['f', 'export * from "./peer.mjs";', false],
      ['default', 'export * from "./peer.mjs";', true],
      ['default', 'export * as default from "./peer.mjs";', false],
      ['default', 'export * from "./peer.mjs"; export { x as default } from "./peer.mjs";', false],
      ['default', 'module.exports = {};', false],
      ['f', 'function f(){}', true],
      ['f', 'const helper = 1; class f {}', true],
      ['f', 'import { x } from "./dependency.mjs"; const f=()=>x;', true],
      ['default', 'class Local {}', true],
      ['f', 'const f=require("./fallback.cjs");', false],
      ['f', 'function f(){} exports.f = f;', false],
      ['f', 'class Local{} register(Local);', false],
      ['f', '', false],
    ] as const) {
      const issue = codingCheckpoint(
        pair(op + ' { ' + name + ' as item } from "./lib.mjs";', source)(),
      );
      if (missing)
        expect(issue).toMatchObject({
          reviews: [{ kind: 'missing-export', i: 2, caller: 1, line: 1, column: 10 }],
        });
      else expect(issue).not.toHaveProperty('reviews');
    }
  }
});
const entry =
  "import { Store } from './lib.mjs'; class A { store=new Store(); run(){ if(this.store.ready())return 1; } }";
it('distinguishes a static member from a method on the constructed instance', () => {
  const check = (members: string) =>
    codingCheckpoint(pair(entry, 'export class Store { ' + members + ' }')());
  expect(check('static ready(){return true;}')).toMatchObject({
    reviews: [{ i: 2, classLine: 1, caller: 1, callLine: 1 }],
  });
  for (const instance of ['ready(){}', 'ready=()=>true;', 'get ready(){return handler;}'])
    expect(check('static ready(){} ' + instance)).not.toHaveProperty('reviews');
});

it('uses listed, searched and paged paths only as counterevidence to TS resolution', () => {
  const path = 'lib.d.mts',
    text = 'export declare class Store {ready(): boolean;}';
  const source = { path, artifactHash: sha(text) };
  const list = result('list', 'list', {
    payload: { kind: 'list', entries: [{ ...source, size: text.length }] },
    sourceRefs: [source],
  });
  const search = result('search', 'search', {
    payload: { kind: 'search', matches: [{ ...source, line: 1, excerpt: text }] },
    sourceRefs: [source],
    scannedBytes: text.length,
  });
  const page = result('page', 'read', {
    payload: { kind: 'read', path, offsetBytes: 0, bytesRead: 1, text: 'e' },
    sourceRefs: [{ ...source, offsetBytes: 0, lengthBytes: 1 }],
    truncated: true,
    nextOffsetBytes: 1,
    scannedBytes: text.length,
  });
  for (const decoy of ['export class Store {}', 'export const x=1; x=2;']) {
    const p = pair(entry, decoy, true);
    expect(codingCheckpoint(p())).toHaveProperty('reviews');
    for (const snapshot of [list, search, page]) {
      const check = codingCheckpoint(p(snapshot));
      expect(check).toMatchObject({
        matchingWholeFiles: 1,
        changedFilesInLatestEdit: 1,
        repeatedReads: 0,
      });
      expect(check).not.toHaveProperty('reviews');
      expect(JSON.stringify(check)).not.toContain('lib.d.mts');
      expect(
        codingCheckpoint({ ...p(snapshot), recalledToolRequestIds: [snapshot.requestId] }),
      ).toHaveProperty('reviews');
      for (const patch of [
        { requestId: 'save' },
        { recalled: true },
        { currentVersion: false },
        { authority: 'user' },
        { workspaceId: 'other' },
        { manifestHash: sha('old') },
        { resultRevisionHash: sha('old') },
        { inputVersion: 2 },
        { authorizationVersion: 2 },
        { contentReference: 'elsewhere' },
        { content: snapshot.content + ' ' },
      ])
        expect(codingCheckpoint(p({ ...snapshot, ...patch }))).toHaveProperty('reviews');
      // Native JS does not do TypeScript extension substitution.
      expect(codingCheckpoint(pair(entry, decoy)(snapshot))).toHaveProperty('reviews');
    }
  }
});

it('links within a project directory without following an alias across virtual roots', () => {
  for (const decoy of [
    'export class Store {}',
    'export const other=1;',
    'export const x=1; x=2;',
  ]) {
    for (const [prefix, spec, peer, bound, links] of [
      ['root-1/sub/', '../peer.mjs', 'root-1/peer.mjs', true, true],
      ['src/sub/', '../peer.mjs', 'src/peer.mjs', true, true],
      ['root-1/', '../peer.mjs', 'peer.mjs', true, false],
      ['src/', '../root-2/peer.mjs', 'root-2/peer.mjs', true, false],
      ['root-1/', '../root-2/peer.mjs', 'root-2/peer.mjs', true, false],
      ['root-1/', '../root-1/peer.mjs', 'root-1/peer.mjs', true, false],
      ['root-1/', '../root-2/peer.mjs', 'root-2/peer.mjs', false, true],
      ['src/', './peer.mjs/.', 'src/peer.mjs', true, false],
      ['src/', './peer.mjs/folder/..', 'src/peer.mjs', false, false],
    ] as const) {
      const p = pair(entry.replace('./lib.mjs', spec), decoy, false, prefix, peer)();
      const check = codingCheckpoint({
        ...p,
        workspaceAccess: {
          ...workspaceAccess,
          writeScope: bound ? 'PROJECT_DIRECTORY' : 'WORKING_COPY',
        },
      });
      expect(!!check && 'reviews' in check, spec).toBe(links);
    }
  }
});
