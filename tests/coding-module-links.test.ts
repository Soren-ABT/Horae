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

function source(path: string, text: string) {
  const bytesRead = Buffer.byteLength(text);
  return result(path, 'read', {
    payload: { kind: 'read', path, text, offsetBytes: 0, bytesRead },
    scannedBytes: bytesRead,
    sourceRefs: [{ path, artifactHash: sha(text), offsetBytes: 0, lengthBytes: bytesRead }],
  });
}

function pair(a: string, b: string, ts = false, base = '', peer = 'lib.mjs') {
  const path = base + (ts ? 'client.mts' : 'client.mjs');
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

it('checks namespace names and an empty export list, and abstains on an unknown star', () => {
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
      ['f', 'import {f} from "./dependency.mjs";', true],
      ['f', 'import "./setup.mjs";', false],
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

it('requires every star source to be present and preserves direct findings', () => {
  const first = 'export * from "./a.mjs";';
  const second = 'export * from "./b.mjs";';
  const a = source('a.mjs', 'export const other = 1;');
  const b = source('b.mjs', 'export default 2;');
  const nested = source('a.mjs', second);
  for (const op of ['import', 'export']) {
    const statement = op + ' { wanted as x } from "./lib.mjs";';
    const p = pair(statement, first + second);
    for (const packet of [p(a, b), pair(statement, first)(nested, b)]) {
      expect(codingCheckpoint(packet)).toMatchObject({
        matchingWholeFiles: 1,
        reviews: [{ kind: 'missing-export', i: 4, caller: 3, line: 1, column: 10 }],
      });
      expect(JSON.stringify(codingCheckpoint(packet))).not.toMatch(/wanted|lib\.mjs|other/);
    }
    for (const packet of [
      p(a),
      p(a, source('b.mjs', 'export const wanted=0;')),
      p(a, source('b.mjs', 'export * from "pkg";')),
      p(a, source('b.mjs', 'module.exports = {};')),
      p(a, { ...b, currentVersion: false }),
      p(a, { ...b, requestId: a.requestId }),
      p(a, { ...b, content: b.content + ' ' }),
      p(a, { ...b, contentReference: 'other' }),
      { ...p(a, b), recalledToolRequestIds: [b.requestId] },
      pair(statement, first + 'export * from "./b.mjs?x";')(a, b),
      pair(statement, first + 'export * from "./b.mjs" with {type:"json"};')(a, b),
    ])
      expect(codingCheckpoint(packet)).not.toHaveProperty('reviews');
    const two = pair(statement + '\n' + op + ' { bad } from "./a.mjs";', first)(a);
    expect(codingCheckpoint(two)).toMatchObject({
      reviews: [{ kind: 'missing-export', i: 1, caller: 2, line: 2, column: 10 }],
    });
    const inspect = 'function f(x){const row={x};row.send();return row.id;}';
    expect(codingCheckpoint(pair(statement + '\n' + inspect, first)(a), true)).toMatchObject({
      reviews: [{ objectLine: 2, callLine: 2, returnLine: 2 }],
    });
  }
});

it('distinguishes local export aliases from imports of the same binding through a second facade', () => {
  const both = 'export * from "./a.mjs";export * from "./b.mjs";';
  const primary = source('b.mjs', 'export const x=1;');
  for (const op of ['import', 'export']) {
    const packet = pair(op + ' { x as y } from "./lib.mjs";', both);
    for (const text of [
      'const value=2; export { value as x };',
      'export { value as x }; function value(){}',
      'const {value: item}={value:2};export {item as x};',
      'class x{} export {x};',
      'export * from "./b.mjs"; export const x=3;',
    ]) {
      const hint = codingCheckpoint(packet(source('a.mjs', text), primary));
      expect(hint).toMatchObject({
        reviews: [{ kind: 'conflicting-star-exports', caller: 3, i: 4, line: 1, column: 10 }],
      });
    }
    for (const text of [
      'import {x as value} from "./b.mjs"; export {value as x};',
      'export {x} from "./b.mjs";',
      'import {x} from "./b.mjs"; const y={x:1}; export {x};',
      'import {x} from "./b.mjs"; function f(){const x=2;} export {x};',
      'export * from "pkg";const value=1;export {value as x};',
    ])
      expect(codingCheckpoint(packet(source('a.mjs', text), primary))).not.toHaveProperty(
        'reviews',
      );
  }
});

it('compares original bindings behind named forwarding and import aliases', () => {
  const p = pair(
    'import { x } from "./lib.mjs";',
    'export * from "./a.mjs";export * from "./b.mjs";',
  );
  const different = 'export const x=1,y=1;export default x;';
  const same = 'const v=1;export {v as x,v as y,v as default};';
  for (const code of [
    'export {y as x} from "./b.mjs";',
    'import {y as v} from "./b.mjs"; export {v as x};',
    'export {default as x} from "./b.mjs";',
    'export {v as x}; import v from "./b.mjs";',
  ]) {
    const a = source('a.mjs', code);
    const review = codingCheckpoint(p(a, source('b.mjs', different)));
    expect(review).toMatchObject({
      reviews: [{ kind: 'conflicting-star-exports', caller: 3, i: 4, line: 1, column: 10 }],
    });
    expect(codingCheckpoint(p(a, source('b.mjs', same)))).not.toHaveProperty('reviews');
    expect(codingCheckpoint(p(a))).not.toHaveProperty('reviews');
  }
  const a = source('a.mjs', 'export {default as x} from "./b.mjs";');
  for (const b of [
    'export default function x(){} export {x};',
    'export default class x{} export {x};',
  ])
    expect(codingCheckpoint(p(a, source('b.mjs', b)))).not.toHaveProperty('reviews');
  for (const code of [
    'import {y as v} from "pkg";export {v as x};',
    'export {y as x} from "./b.mjs?v";',
    'export {y as x} from "./b.mjs" with { type: "json" };',
  ])
    expect(
      codingCheckpoint(p(source('a.mjs', code), source('b.mjs', different))),
    ).not.toHaveProperty('reviews');
});

it('follows explicit names across facades and reports the exact unresolvable edge', () => {
  const p = pair('import {x} from "./lib.mjs";', '// facade\nexport {y as x} from "./a.mjs";');
  const missing = codingCheckpoint(p(source('a.mjs', 'export const x=1;')));
  expect(missing).toMatchObject({
    reviews: [{ kind: 'missing-export', caller: 3, i: 1, line: 2, column: 9 }],
  });
  const cycle = codingCheckpoint(p(source('a.mjs', 'export {x as y} from "./lib.mjs";')));
  expect(cycle).toMatchObject({
    authority: 'guidance-only',
    reviews: [{ kind: 'circular-export', caller: 1, i: 3, line: 1, column: 9 }],
  });
  expect(cycle?.next).toContain('Static review');
  expect(JSON.stringify(cycle)).not.toMatch(/\.mjs|export \{/);
  const ok = pair(
    'import {x} from "./lib.mjs";',
    'export {y as x} from "./a.mjs";export const z=1;',
  );
  expect(
    codingCheckpoint(ok(source('a.mjs', 'export {z as y} from "./lib.mjs";'))),
  ).not.toHaveProperty('reviews');
  expect(
    codingCheckpoint(
      p(
        source('a.mjs', 'export * from "./lib.mjs";export * from "./b.mjs";'),
        source('b.mjs', 'export const y=1;'),
      ),
    ),
  ).not.toHaveProperty('reviews');
  expect(codingCheckpoint(p())).not.toHaveProperty('reviews');
});

it('resolves nested star providers to their local bindings, including cycles and explicit shadows', () => {
  const importer = 'import {x as chosen} from "./lib.mjs"; export const x=1;';
  const both = 'export * from "./a.mjs";export * from "./b.mjs";';
  const leaf = source('b.mjs', 'export const x=1;');
  for (const [barrel, nested] of [
    [both, 'export * from "./client.mjs";'],
    ['export * from "./a.mjs";', 'export * from "./client.mjs";export * from "./b.mjs";'],
    [both, 'export * from "./lib.mjs";export * from "./client.mjs";'],
  ] as const) {
    const packet = pair(importer, barrel);
    const via = source('a.mjs', nested);
    const result = codingCheckpoint(packet(via, leaf));
    expect(result).toMatchObject({
      authority: 'guidance-only',
      reviews: [{ kind: 'conflicting-star-exports', caller: 3, i: 4, line: 1, column: 9 }],
    });
    for (const partial of [
      packet(via),
      packet(leaf),
      packet(via, { ...leaf, currentVersion: false }),
      packet(source('a.mjs', nested + 'export * from "external";'), leaf),
      packet(source('a.mjs', nested + 'export {x} from "./b.mjs";'), leaf),
      packet(via, source('b.mjs', 'export {x} from "./client.mjs";')),
    ])
      expect(codingCheckpoint(partial)).not.toHaveProperty('reviews');
  }
});

it('follows renamed star paths through a named facade without assuming equal values are the same binding', () => {
  const packet = pair(
    'import {x} from "./lib.mjs";',
    'export * from "./a.mjs"; export * from "./b.mjs";',
  );
  const via = source('a.mjs', 'export {y as x} from "./lib.mjs";');
  const check = (value: string) => codingCheckpoint(packet(via, source('b.mjs', value)));
  expect(check('export const x=1,y=1;')).toMatchObject({
    reviews: [{ kind: 'conflicting-star-exports', caller: 3, i: 4, line: 1, column: 9 }],
  });
  expect(check('export const x=1; export {x as y};')).not.toHaveProperty('reviews');
});

it.each([
  'export {x as feature} from "./barrel.mjs";',
  'import {x as local} from "./barrel.mjs"; export {local as feature};',
])('traces an edited consumer through a named facade into a star barrel (%s)', (bridge) => {
  const changed = pair('import {feature as run} from "./lib.mjs";', bridge);
  const barrel = source('barrel.mjs', 'export * from "./a.mjs"; export * from "./b.mjs";');
  const a = source('a.mjs', 'export const x=1;');
  const b = source('b.mjs', 'export const x=1;');
  const other = source('b.mjs', 'export const y=2;');
  const site = { caller: 5, i: 1, line: 1, column: 9 };
  expect(codingCheckpoint(changed(barrel, a, b))).toHaveProperty('reviews', [
    { ...site, kind: 'conflicting-star-exports' },
  ]);
  expect(
    codingCheckpoint(changed(barrel, source('a.mjs', 'export default 1;'), other)),
  ).toHaveProperty('reviews', [{ ...site, kind: 'missing-export' }]);
  for (const p of [
    changed(barrel, a, other),
    changed(barrel, a, source('b.mjs', 'export {x} from "./a.mjs";')),
    changed(barrel, a),
    changed(barrel, a, { ...b, recalled: true }),
    changed(barrel, a, { ...b, revisionHash: sha('past') }),
    changed(source('barrel.mjs', 'export * from "external"; export * from "./b.mjs";'), a, b),
  ])
    expect(codingCheckpoint(p)).not.toHaveProperty('reviews');
});

it('finishes a small local export graph without widening the four full diagnostic slots', () => {
  const client = 'import {x as answer} from "./lib.mjs";';
  const lib = 'export * from "./a.mjs"; export * from "./b.mjs";';
  const facade = 'export * from "./leaf.mjs";';
  const packet = pair(client, lib);
  const a = source('a.mjs', facade);
  const b = source('b.mjs', 'export const x=1;');
  const leaf = source('leaf.mjs', 'export const x=2;');
  for (const inputs of [
    [a, b, leaf],
    [leaf, b, a],
    [b, leaf, a],
  ]) {
    const hint = codingCheckpoint(packet(...inputs));
    expect(hint).toMatchObject({
      matchingWholeFiles: 1,
      changedFilesInLatestEdit: 1,
      reviews: [{ kind: 'conflicting-star-exports', caller: 4, i: 5, line: 1, column: 9 }],
    });
    expect(JSON.stringify(hint)).not.toMatch(/leaf|answer|\.mjs/);
  }
  for (const other of [
    { ...leaf, recalled: true },
    { ...leaf, requestId: b.requestId },
    { ...leaf, resultArtifactHash: 'a'.repeat(64) },
    { ...leaf, currentVersion: false },
    { ...leaf, contentReference: 'other' },
    { ...leaf, manifestHash: 'b'.repeat(64) },
    source('leaf.mjs', 'export {x} from "./b.mjs";'),
    source('leaf.mjs', 'export const x = ;'),
  ])
    expect(codingCheckpoint(packet(a, b, other))).not.toHaveProperty('reviews');
  const large = (total: number) =>
    packet(
      a,
      source('b.mjs', 'export const x=1; //'.padEnd(16384, 'x')),
      source(
        'leaf.mjs',
        'export const x=2; //'.padEnd(
          total - 16384 - Buffer.byteLength(client + lib + facade),
          'x',
        ),
      ),
    );
  expect(codingCheckpoint(large(32768))).toHaveProperty('reviews');
  expect(codingCheckpoint(large(32769))).not.toHaveProperty('reviews');
  const wide = packet(
    a,
    b,
    ...Array.from({ length: 4 }, (_, i) => source('extra' + i + '.mjs', 'export {};')),
    leaf,
  );
  expect(codingCheckpoint(wide)).not.toHaveProperty('reviews');
});

it('does not collapse empty URL segments before resolving a parent segment', () => {
  const check = (target: string) =>
    codingCheckpoint(
      pair('import {x} from "./lib.mjs";', 'export {y as x} from ' + JSON.stringify(target) + ';')(
        source('b.mjs', 'export const other=1;'),
        source('a/b.mjs', 'export const y=2;'),
      ),
    );
  expect(new URL('./a//../b.mjs', 'file:///lib.mjs').pathname).toBe('/a/b.mjs');
  expect(check('./a//../b.mjs')).not.toHaveProperty('reviews');
  expect(check('./a/b.mjs')).not.toHaveProperty('reviews');
  expect(check('./a/../b.mjs')).toMatchObject({
    reviews: [{ kind: 'missing-export', i: 1, caller: 4 }],
  });
});

it('visits shared and cyclic star sources once and distinguishes independent direct exports', () => {
  const p = pair(
    'import { x } from "./lib.mjs";',
    'export * from "./a.mjs";export * from "./b.mjs";',
  );
  const loop = source('a.mjs', 'export * from "./lib.mjs";export * from "./b.mjs";');
  const present = source('b.mjs', 'export const x=1;');
  expect(codingCheckpoint(p(loop, source('b.mjs', 'export {};')))).toMatchObject({
    reviews: [{ kind: 'missing-export', i: 4, caller: 3, line: 1, column: 10 }],
  });
  expect(codingCheckpoint(p(loop, present))).not.toHaveProperty('reviews');
  const conflict = source('a.mjs', 'export const x=2;');
  const collision = codingCheckpoint(p(conflict, present));
  expect(collision).toMatchObject({
    authority: 'guidance-only',
    reviews: [{ kind: 'conflicting-star-exports', caller: 3, i: 4, line: 1, column: 10 }],
  });
  expect(collision?.next).toContain('Static review');
  expect(collision?.next).toContain('conflicting star exports');
  expect(JSON.stringify(collision)).not.toMatch(/\.mjs|const x/);
  for (const unknown of [
    source('a.mjs', 'export { x } from "./b.mjs";'),
    source('a.mjs', 'export * from "./b.mjs";'),
    source('a.mjs', 'export * from "pkg";export const x=3;'),
    source('a.mjs', 'export default function x(){}'),
    { ...conflict, currentVersion: false },
    { ...conflict, requestId: present.requestId },
  ])
    expect(codingCheckpoint(p(unknown, present))).not.toHaveProperty('reviews');
  const explicit = pair(
    'import {x} from "./lib.mjs";',
    'export * from "./a.mjs";export * from "./b.mjs";export { x } from "./a.mjs";',
  );
  expect(codingCheckpoint(explicit(conflict, present))).not.toHaveProperty('reviews');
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
