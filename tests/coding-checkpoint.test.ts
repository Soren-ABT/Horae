import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { chatCheckpoint, codingCheckpoint } from '../packages/kernel/src/coding-checkpoint.js';
import { nativePacketText } from '../packages/kernel/src/native-reply-instructions.js';
import { historicalProtocolProjection } from '../packages/kernel/src/native-agent-md-history.js';

it('keeps every evidence field and limits the shorter chat reminder to exact host guidance', () => {
  const pre = {
    format: 'workspace-progress-v1',
    authority: 'guidance-only',
    next: 'Respect read-only requests. For requested changes, keep each tool call small. Write code directly in edits. Use the latest revision for each dependent file and check their shared contract.',
  };
  const before = structuredClone(pre);
  expect(chatCheckpoint(pre)).toEqual({
    authority: 'guidance-only',
    next: expect.stringMatching(
      /read-only.*requested changes.*small.*one purpose sentence.*code in edits.*latest revision.*shared contracts/,
    ),
  });
  expect(pre).toEqual(before);
  const full = {
    ...pre,
    next: 'Read-back confirms contents only. Run permitted tests or trace a concrete example through two operations on shared state, including boundaries, failure and retry. Fix confirmed defects without unchanged rereads. Label static review. Claim a pass only with matching test evidence for this revision.',
    matchingWholeFiles: 1,
    changedFilesInLatestEdit: 1,
    repeatedReads: 0,
  };
  const index = 0;
  for (const row of [
    full,
    {
      ...full,
      next: `Read-back confirms contents only. Run permitted tests or trace a concrete example from projectToolObservations[${index}] (snapshot) across files. Combine boundary cases, failure and retry. Avoid unchanged rereads. Label static review. Report passes only for tested revisions.`,
    },
  ]) {
    const { format, ...fields } = row;
    const next =
      row === full
        ? 'Read-back confirms contents only. Run permitted tests or privately trace two operations sharing state through boundaries, failure and retry. Fix confirmed defects. Reuse unchanged reads. Label static review. Claim passes only for tested revisions.'
        : `Read-back confirms contents only. Run permitted tests or trace projectToolObservations[${index}] (snapshot) across files, boundaries, failure and retry. Reuse unchanged reads. Label static review. Claim passes only for tested revisions.`;
    expect(chatCheckpoint(row)).toEqual({ ...fields, next });
    expect(next.length).toBeLessThan(row.next.length);
    expect(next).toMatch(
      /Run permitted tests.*trace.*boundaries, failure and retry.*unchanged reads.*static review.*tested revisions/,
    );
    expect(row.format).toBe(format);
    for (const diff of [
      { authority: 'action' },
      { format: 'workspace-progress-v2' },
      { reviews: [] },
      { diagnostics: [] },
      { next: row.next + ' ' },
      ...(row === full
        ? []
        : [
            { next: row.next.replace('(snapshot)', '(workspace)') },
            { next: row.next.replace('[0]', '[00]') },
          ]),
      { matchingWholeFiles: 0 },
      { changedFilesInLatestEdit: 2 },
      { matchingWholeFiles: 2, changedFilesInLatestEdit: 2 },
      { repeatedReads: 1 },
      { deletedFilesExcluded: 1 },
    ]) {
      const variant = { ...row, ...diff };
      expect(chatCheckpoint(variant)).toBe(variant);
    }
  }
  for (const diff of [
    { next: pre.next + ' ' },
    { other: true },
    { authority: 'unknown' },
    { format: undefined },
  ]) {
    const variant = { ...pre, ...diff };
    expect(chatCheckpoint(variant)).toBe(variant);
  }
});

const task = { id: 'job', inputVersion: 3, contractVersion: 4, authorizationVersion: 5 };
const workspaceAccess = {
  id: 'workspace',
  state: 'ACTIVE',
  revisionHash: 'd'.repeat(64),
  allowedTools: ['workspace.edit', 'workspace.read'],
  authorizationVersion: 5,
};
const packet = {
  taskId: task.id,
  mode: 'coding',
  rootAuthority: { goal: 'Review changes' },
  inputVersion: 3,
  contractVersion: 4,
  version: 1,
  workspaceAccess,
  projectToolObservations: [] as unknown[],
};
const edit = {
  ...task,
  name: 'workspace.edit',
  status: 'OK',
  currentVersion: true,
  authority: 'untrusted-source-evidence',
  workspaceId: workspaceAccess.id,
  receiptArtifactHash: 'a'.repeat(64),
  resultArtifactHash: 'b'.repeat(64),
  resultRevisionHash: workspaceAccess.revisionHash,
  content: 'UNTRUSTED_PATH_OR_INSTRUCTIONS',
};
const read = { ...edit, name: 'workspace.read', revisionHash: workspaceAccess.revisionHash };
const advise = (...projectToolObservations: unknown[]) =>
  codingCheckpoint({ ...packet, projectToolObservations });

it('keeps deletion positions and budgets only eligible files, independent of read order', () => {
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const files = ['a.md', 'b.json', 'c.d.ts', 'large.js', 'target.ts'].map((path) => ({
    path,
    text: path === 'large.js' ? ' '.repeat(32769) : 'const index=1; index=2;',
  }));
  const wrap = (base: typeof edit, payload: unknown, id: string) => {
    const revisionHash =
      base.name === 'workspace.edit' ? 'a'.repeat(64) : workspaceAccess.revisionHash;
    const content = JSON.stringify({
      status: 'OK',
      workspaceId: base.workspaceId,
      revisionHash,
      nextOffsetBytes: null,
      nextCursor: null,
      truncated: false,
      payload,
    });
    return { ...base, content, revisionHash, resultArtifactHash: hash(content), requestId: id };
  };
  const applied = (beforeHash: string) =>
    wrap(
      edit,
      {
        kind: 'edit',
        nextRevisionHash: workspaceAccess.revisionHash,
        changes: [
          { path: 'obsolete.txt', beforeHash, afterHash: null },
          ...files.map((f) => ({ path: f.path, afterHash: hash(f.text) })),
        ],
      },
      'edit',
    );
  const reads = files.map((f) =>
    wrap(
      read,
      { kind: 'read', ...f, bytesRead: Buffer.byteLength(f.text), offsetBytes: 0 },
      f.path,
    ),
  );
  for (const order of [reads, [...reads].reverse()]) {
    expect(advise(applied(hash('old')), ...order)).toMatchObject({
      changedFilesInLatestEdit: 5,
      matchingWholeFiles: 5,
      deletedFilesExcluded: 1,
      diagnostics: [{ kind: 'const-write', changeIndex: 5 }],
    });
    expect(advise(applied('untrusted'), ...order)).toBeUndefined();
  }
});

it('limits static findings to complete verified bytes of this edit, with no source leakage', () => {
  const text = 'const privateName = 1;\nprivateName = 2;';
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const path = 'privateName.mjs';
  function result(row: typeof edit, payload: unknown, revisionHash: string) {
    const content = JSON.stringify({
      workspaceId: row.workspaceId,
      revisionHash,
      payload,
      nextCursor: null,
      nextOffsetBytes: null,
      status: 'OK',
      truncated: false,
    });
    return { ...row, content, revisionHash, resultArtifactHash: hash(content) };
  }
  const saved = result(
    edit,
    {
      kind: 'edit',
      nextRevisionHash: workspaceAccess.revisionHash,
      changes: [{ path, afterHash: hash(text) }],
    },
    '1'.repeat(64),
  );
  const readBack = result(
    read,
    { kind: 'read', offsetBytes: 0, path, text, bytesRead: Buffer.byteLength(text) },
    workspaceAccess.revisionHash,
  );
  const check = advise(saved, readBack);
  expect(check).toMatchObject({
    diagnostics: [{ changeIndex: 0, kind: 'const-write', line: 2, column: 1 }],
  });
  expect(JSON.stringify(check)).not.toContain('privateName');
  expect(advise(saved, { ...readBack, currentVersion: false })).toBeUndefined();
  expect(advise(saved, { ...readBack, content: readBack.content + ' ' })).toBeUndefined();
  expect(advise(readBack)).toBeUndefined();
});

it('reviews current companion files separately from edit coverage, with bounded, stable positions', () => {
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const risky =
    'class Counter { update(input) {\nthis.hidden++;\nthis.n = 1;\nJSON.parse(input);\n} }';
  const loop =
    'class Bag { fill(rows) { for(const x of rows){\nif(!x) throw Error();\nthis.n += x;\n} } }';
  const result = (row: typeof edit, payload: unknown, requestId: string) => {
    const revisionHash =
      row.name === 'workspace.edit' ? '2'.repeat(64) : workspaceAccess.revisionHash;
    const content = JSON.stringify({
      workspaceId: row.workspaceId,
      revisionHash,
      status: 'OK',
      truncated: false,
      nextCursor: null,
      nextOffsetBytes: null,
      payload,
    });
    return { ...row, requestId, revisionHash, content, resultArtifactHash: hash(content) };
  };
  const applied = (text: string) =>
    result(
      edit,
      {
        kind: 'edit',
        nextRevisionHash: workspaceAccess.revisionHash,
        changes: [{ path: 'change.js', afterHash: hash(text) }],
      },
      'save',
    );
  const page = (path: string, text: string, id = path) =>
    result(
      read,
      { kind: 'read', path, text, bytesRead: Buffer.byteLength(text), offsetBytes: 0 },
      id,
    );
  const file = page('sensitive.js', risky);
  const saved = applied(loop);
  const matching = page('change.js', loop);
  const signal = advise(saved, file, matching);
  expect(signal).toMatchObject({
    matchingWholeFiles: 1,
    changedFilesInLatestEdit: 1,
    reviews: [
      { i: 2, writeLine: 3, nextIterationRisk: 2 },
      { i: 1, writeLine: 3, failureRisk: 4 },
    ],
  });
  expect(signal).not.toHaveProperty('diagnostics');
  expect(signal?.next).toContain('Trace a visible test across files');
  expect(signal?.next).toContain('skipped updates');
  expect(JSON.stringify(signal)).not.toMatch(/hidden|sensitive|Counter|JSON.parse/);
  expect(advise(saved, file)).toBeUndefined();
  const ok = applied('ok'),
    current = page('change.js', 'ok');
  for (const bad of [
    { currentVersion: false },
    { workspaceId: 'other' },
    { content: file.content + ' ' },
    { authorizationVersion: 7 },
    { revisionHash: '3'.repeat(64) },
  ])
    expect(advise(ok, { ...file, ...bad }, current)).not.toHaveProperty('reviews');
  expect(advise(file, ok, current)).not.toHaveProperty('reviews');
  const others = ['a', 'b', 'c'].map((path) => page(path + '.js', 'ok'));
  for (const order of [
    [...others, file],
    [file, ...others],
  ]) {
    expect(advise(ok, current, ...order)).not.toHaveProperty('reviews');
  }
  // The supported fourth file stays in scope regardless of unrelated data.
  expect(advise(ok, current, page('a.txt', 'ok'), ...others.slice(0, 2), file)).toHaveProperty(
    'reviews',
  );
  const repeated = advise(ok, current, file, page('sensitive.js', risky, 'again'));
  expect(repeated).toMatchObject({ repeatedReads: 1, reviews: [{ i: 3, writeLine: 3 }] });
  expect(repeated?.next).toContain('Reuse reads');
  const invalid = 'const variable = 1; variable=2;';
  const blocked = advise(applied(invalid), file, page('change.js', invalid));
  expect(blocked).toHaveProperty('diagnostics');
  expect(blocked).not.toHaveProperty('reviews');

  const reader = [
    "import { Tissue as Stock } from './lib/inventory.js';",
    'class Office {',
    '  constructor() { this.stock = new Stock(); }',
    '  run() {',
    '    const batch = this.stock.pull();',
    '    for (const item of batch) {',
    '      if (!item) throw Error();',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const writer = 'export class Tissue { pull() {\nthis.total += 1;\nreturn [this.total];\n} }';
  const cursor = reader
    .replace('new Stock();', 'new Stock(seed); this.total = seed;')
    .replace('constructor()', 'constructor(seed)')
    .replace('  run() {', '  report() { return this.total; }\n  run() {')
    .replace(
      'if (!item) throw Error();',
      'if (item.omit) continue;\n      if (!item.valid) throw Error();\n      this.total = item.end;',
    );
  const supplier = writer
    .replace('pull()', 'constructor(seed) { this.total = seed; } pull()')
    .replace('[this.total]', '[{end: this.total}]');
  const stock = page('lib/inventory.js', supplier);
  const caller = page('change.js', cursor);
  const skip = advise(applied(cursor), caller, stock);
  expect(skip).toMatchObject({
    authority: 'guidance-only',
    reviews: [
      { i: 2, caller: 1, writeLine: 2, callLine: 6, failureLine: 9 },
      { i: 1, nextIterationRisk: 9, writeLine: 10 },
    ],
    skippedUpdate: { continueLine: 8, writeLine: 10 },
  });
  expect(JSON.stringify(skip)).not.toMatch(/Tissue|Stock|inventory|omit|valid|total/);
  expect(advise(applied(cursor), caller, { ...stock, currentVersion: false })).not.toHaveProperty(
    'skippedUpdate',
  );
  expect(
    advise(applied(cursor), caller, stock, { ...stock, requestId: 'copy' }),
  ).not.toHaveProperty('skippedUpdate');
  // Only the exact, linked producer and consumer can share this warning.
  const advance = [
    "import {Columns} from './columns.mjs';",
    'export class Table {',
    ' constructor(val){this.splitter=new Columns(val);this.next=val;}',
    ' summary(){return this.next}',
    ' visit(text){',
    '   for(const r of this.splitter.split(text)){',
    '     if(r.ignore)continue;',
    '     if(!r.key) throw Error();',
    '     this.next=r.position;',
    '   }',
    ' }',
    '}',
  ].join('\n');
  const split = [
    'export class Columns {',
    'constructor(start){this.next=start}',
    'split(text){',
    'const all=[];',
    'let begin=0;',
    'let n=0;',
    'const count=text.length;',
    'while(n<count){',
    ' const x=text[n];',
    " if(x==='|'){",
    '   this.put(text,begin,n,n+1,all);',
    '   begin=n+1;',
    ' }',
    ' n++;',
    '}',
    'if(begin<count) this.put(text,begin,count,count,all);',
    'this.calls=1;',
    'return all;',
    '}',
    'put(src,lo,hi,limit,results){',
    ' const part=src.slice(lo,hi);',
    ' this.next+=limit;',
    ' results.push({key:JSON.parse(part),position:this.next});',
    '}',
    '}',
  ].join('\n');
  const supplierRead = page('columns.mjs', split);
  const consumerRead = page('change.js', advance);
  const chatReview = (...projectToolObservations: unknown[]) =>
    codingCheckpoint({ ...packet, projectToolObservations }, true);
  const checkedSum = (source: string, peer = advance) =>
    chatReview(applied(peer), page('change.js', peer), page('columns.mjs', source));
  expect(advise(applied(advance), consumerRead, supplierRead)).toMatchObject({
    repeatedReads: 0,
    next: 'Trace caller skips, rollback and retry.',
  });
  const sumNotice = checkedSum(split);
  expect(sumNotice).toMatchObject({
    authority: 'guidance-only',
    skippedUpdate: { continueLine: 7, writeLine: 9 },
    reviews: [
      { i: 2, caller: 1, callLine: 6, failureLine: 8 },
      { i: 1, writeLine: 9, nextIterationRisk: 8 },
      { i: 2, writeLine: 22, failureRisk: 23 },
    ],
  });
  expect(sumNotice?.next).toContain('absolute ends');
  expect(JSON.stringify(sumNotice)).not.toMatch(/Columns|begin|limit|Table|columns|sumLine|endSum/);
  expect(
    checkedSum(split.replace('.slice(', '.subarray(').replace('n++;', 'n+=1;'))?.next,
  ).toContain('absolute ends');
  for (const [before, after] of [
    ['n,n+1,all', 'n,n+1-begin,all'],
    ['begin=n+1;', 'begin+=n+1;'],
    ['n++;', 'this.next=0;n++;'],
    ['n++;', 'begin=0;n++;'],
    ['n++;', 'this.reset();n++;'],
    ['n++;', 'break;n++;'],
    ['n<count', 'n<1'],
    ['const count=text.length;', 'const count=other.length;'],
    ['this.put', 'peer.put'],
    ['this.put', 'let begin=0;this.put'],
    ['this.put', 'let n=0;this.put'],
    ['const x=text[n];', 'const x=other[n];'],
    ['this.next+=limit;', 'this.next+=limit-lo;'],
    ['this.next+=limit;', 'this.next+=part.length;'],
    ['this.next+=limit;', 'this.next+=limit;if(lo)this.next-=lo;'],
    ['this.next=start', 'this.next=start;this.put=fn'],
    ['JSON.parse(part)', 'part'],
  ] as const)
    expect(checkedSum(split.replace(before, after))?.next ?? '', after).not.toContain(
      'absolute ends',
    );
  expect(checkedSum(split, advance.replace('this.next=val', 'this.next=0'))?.next).not.toContain(
    'absolute ends',
  );
  expect(
    chatReview(applied(advance), consumerRead, { ...supplierRead, currentVersion: false })?.next ??
      '',
  ).not.toContain('absolute ends');
  expect(
    chatReview(applied(advance), consumerRead, supplierRead, {
      ...supplierRead,
      requestId: 'repeat',
    })?.next ?? '',
  ).not.toContain('absolute ends');

  // The first edited-file read and the last dependency read must not be
  // displaced by an identical recall. Keep indices tied to the fresh rows.
  for (const original of [supplierRead, consumerRead]) {
    for (const [recalled, recalledToolRequestIds] of [
      [true, []],
      [true, ['old']],
      [false, ['old']],
    ] as const) {
      const copy = { ...original, requestId: 'old', recalled };
      for (const rows of [
        [copy, consumerRead, supplierRead],
        [consumerRead, supplierRead, copy],
      ]) {
        const projectToolObservations = [applied(advance), ...rows];
        const point = codingCheckpoint(
          { ...packet, projectToolObservations, recalledToolRequestIds },
          true,
        );
        const i = projectToolObservations.indexOf(supplierRead);
        const caller = projectToolObservations.indexOf(consumerRead);
        expect(point).toMatchObject({
          next: sumNotice!.next,
          skippedUpdate: { continueLine: 7, writeLine: 9 },
          reviews: [
            { i, caller, callLine: 6, failureLine: 8 },
            { i: caller, writeLine: 9, nextIterationRisk: 8 },
            { i, writeLine: 22, failureRisk: 23 },
          ],
        });
      }
    }
  }
  const shadow = { ...supplierRead, requestId: 'old', recalled: true };
  for (const rows of [
    [consumerRead, shadow],
    [consumerRead, { ...supplierRead, currentVersion: false }, shadow],
    [consumerRead, { ...supplierRead, content: supplierRead.content + ' ' }, shadow],
    [consumerRead, { ...supplierRead, requestId: 'old' }, shadow],
    [consumerRead, supplierRead, { ...page('columns.mjs', 'other', 'old'), recalled: true }],
  ])
    expect(chatReview(applied(advance), ...rows)?.next ?? '').not.toContain('absolute ends');

  // A syntax or constant error in a directly imported file survives splitting
  // edits. Its position is an observation index, never a latest-change index.
  const importer = "import { run } from './lib/parser.js';\nrun()";
  const call = page('change.js', importer);
  const dependency = page('lib/parser.js', 'export const state = 1;\nstate = 2;');
  for (const [a, b, i, caller] of [
    [call, dependency, 2, 1],
    [dependency, call, 1, 2],
  ] as const) {
    const check = advise(applied(importer), a, b);
    expect(check).toMatchObject({
      matchingWholeFiles: 1,
      changedFilesInLatestEdit: 1,
      reviews: [{ caller, importLine: 1, i, kind: 'const-write', line: 2, column: 1 }],
    });
    expect(check).not.toHaveProperty('diagnostics');
    expect(JSON.stringify(check)).not.toMatch(/parser|state|run\(/);
  }
  const broken = page('lib/parser.js', 'const n=;');
  expect(advise(applied(importer), call, broken)).toMatchObject({
    reviews: [{ i: 2, caller: 1, kind: 'syntax' }],
  });
  for (const text of [
    "import './other/parser.js';",
    "import './lib/parser.js?other';",
    "import('./lib/parser.js');",
    "// import './lib/parser.js';",
  ])
    expect(advise(applied(text), page('change.js', text), broken)).not.toHaveProperty('reviews');
  for (const rows of [
    [{ ...dependency, currentVersion: false }],
    [{ ...dependency, requestId: call.requestId }],
    [page('lib/parser.js', 'export const state = 2;', 'old'), dependency],
  ])
    expect(advise(applied(importer), call, ...rows)).not.toHaveProperty('reviews');

  const inventory = page('lib/inventory.js', writer);
  const imports = "import { current as load } from './lib/adapter.mjs';\nload();";
  const checkModules = (
    caller: string,
    dependency: string,
    paths = ['client.mjs'],
    reverse = false,
  ) => {
    const sources = new Map([
      ['client.mjs', caller],
      ['lib/adapter.mjs', dependency],
    ]);
    const saved = result(
      edit,
      {
        kind: 'edit',
        nextRevisionHash: workspaceAccess.revisionHash,
        changes: paths.map((path) => ({ path, afterHash: hash(sources.get(path)!) })),
      },
      'save',
    );
    const pages = [...sources].map(([path, text]) => page(path, text));
    return advise(saved, ...(reverse ? pages.reverse() : pages));
  };
  for (const changed of [['client.mjs'], ['lib/adapter.mjs'], ['client.mjs', 'lib/adapter.mjs']]) {
    for (const reverse of [false, true]) {
      const check = checkModules(imports, 'export function other() {}', changed, reverse);
      expect(check).toMatchObject({
        matchingWholeFiles: changed.length,
        changedFilesInLatestEdit: changed.length,
        reviews: [
          {
            kind: 'missing-export',
            caller: reverse ? 2 : 1,
            i: reverse ? 1 : 2,
            line: 1,
            column: 10,
          },
        ],
      });
      expect(check).not.toHaveProperty('diagnostics');
      expect(JSON.stringify(check)).not.toMatch(/client|adapter|current|other|load/);
    }
  }
  for (const source of [
    'export function current() {}',
    'const a = 0; export { a as current };',
    'export * from "./external.mjs"; export const n = 0;',
    'export const { current } = data;',
    'module.exports = { current: () => 1 };',
  ])
    expect(checkModules(imports, source)).not.toHaveProperty('reviews');
  expect(
    checkModules(imports.replace('./lib/adapter.mjs', 'lib/adapter.mjs'), 'export const n=0;'),
  ).not.toHaveProperty('reviews');
  expect(
    checkModules("import load from './lib/adapter.mjs';", 'export default function load(){}'),
  ).not.toHaveProperty('reviews');

  const alias = "export {\n  current as load\n} from './lib/adapter.mjs';";
  const pattern = 'export const { current: [value, , { key: field = current }], ...rest } = data;';
  for (const changed of [['client.mjs'], ['lib/adapter.mjs']])
    for (const reverse of [true, false])
      expect(checkModules(alias, pattern, changed, reverse)).toMatchObject({
        reviews: [
          {
            kind: 'missing-export',
            line: 2,
            column: 3,
            i: reverse ? 1 : 2,
            caller: reverse ? 2 : 1,
          },
        ],
      });
  for (const local of ['field', 'rest', 'value'])
    expect(checkModules(alias.replace('current', local), pattern)).not.toHaveProperty('reviews');
  for (const source of [
    "export { value as current } from './external.mjs';",
    "export * from './external.mjs';",
  ])
    expect(checkModules(alias, source)).not.toHaveProperty('reviews');

  const tsCall = page('app.ts', reader);
  const savedTs = result(
    edit,
    {
      kind: 'edit',
      nextRevisionHash: workspaceAccess.revisionHash,
      changes: [{ path: 'app.ts', beforeHash: null, afterHash: hash(reader) }],
    },
    'new-ts',
  );
  expect(advise(savedTs, tsCall, inventory)).toHaveProperty('reviews');
  for (const ext of ['ts', 'tsx', 'd.ts']) {
    const sibling = page('lib/inventory.' + ext, 'export class Tissue {}');
    expect(advise(savedTs, tsCall, inventory, sibling)).not.toHaveProperty('reviews');
  }
  expect(
    codingCheckpoint({
      ...packet,
      projectToolObservations: [savedTs, tsCall, inventory],
      recalledToolRequestIds: ['lib/inventory.js'],
    }),
  ).not.toHaveProperty('reviews');

  // A real dependency wins a remaining inspection slot ahead of unrelated
  // files. Both endpoints must be unique, trusted and unambiguous.
  for (const order of [others, [...others].reverse()])
    expect(advise(applied(reader), ...order, inventory, page('change.js', reader))).toMatchObject({
      reviews: [{ i: 4, caller: 5, writeLine: 2, callLine: 5, failureLine: 7 }],
    });
  for (const extra of [
    [inventory, inventory],
    [inventory, page('lib/inventory.js', 'export class Tissue {}', 'conflict')],
    [{ ...inventory, requestId: 'change.js' }],
    [{ ...inventory, recalled: true }],
    [{ ...inventory, contentReference: 'elsewhere' }],
  ])
    expect(advise(applied(reader), page('change.js', reader), ...extra)).not.toHaveProperty(
      'reviews',
    );
  const link = advise(applied(reader), inventory, page('change.js', reader));
  expect(link).toMatchObject({
    matchingWholeFiles: 1,
    reviews: [{ i: 1, writeLine: 2, caller: 2, callLine: 5, failureLine: 7 }],
  });
  expect(link).not.toHaveProperty('diagnostics');
  const reread = advise(
    applied(reader),
    inventory,
    page('change.js', reader),
    page('lib/inventory.js', writer, 'again'),
  );
  expect(reread).toMatchObject({
    repeatedReads: 1,
    reviews: [{ i: 3, writeLine: 2, caller: 2, callLine: 5, failureLine: 7 }],
  });
  expect(reread?.next).toContain('Reuse reads');
  expect(reread?.next).toContain('retry');
  expect(Buffer.byteLength(reread!.next)).toBeLessThan(76);
  expect(JSON.stringify(link)).not.toMatch(/Tissue|Stock|inventory|pull|total|Office/);
  expect(advise(applied(reader), page('change.js', reader), inventory)).toMatchObject({
    reviews: [{ i: 2, caller: 1 }],
  });
  for (const patch of [
    { currentVersion: false },
    { content: inventory.content + ' ' },
    { resultRevisionHash: 'e'.repeat(64) },
    { authorizationVersion: 3 },
  ]) {
    expect(
      advise(applied(reader), page('change.js', reader), { ...inventory, ...patch }),
    ).not.toHaveProperty('reviews');
  }
  expect(advise(applied(reader), current, inventory)).toBeUndefined();
  expect(advise(applied('ok'), current, inventory, page('other.js', reader))).not.toHaveProperty(
    'reviews',
  );
});
it('only gives the multi-file size hint for distinct, intact snapshot reads', () => {
  const binding = { snapshotId: 'src', manifestHash: 'f'.repeat(64) };
  const projectSnapshotAccess = { ...binding, state: 'ACTIVE', authorizationVersion: 5 };
  const source = (path: string) => {
    const content = JSON.stringify({
      ...binding,
      status: 'OK',
      truncated: false,
      nextCursor: null,
      nextOffsetBytes: null,
      payload: { kind: 'read', offsetBytes: 0, path, text: 'x', bytesRead: 1 },
    });
    return {
      ...task,
      ...binding,
      status: 'OK',
      authority: 'untrusted-source-evidence',
      currentVersion: true,
      name: 'project.read',
      content,
      receiptArtifactHash: 'a'.repeat(64),
      resultArtifactHash: createHash('sha256').update(content).digest('hex'),
    };
  };
  const a = source('first.ts'),
    b = source('second.ts');
  const guide = (...projectToolObservations: unknown[]) =>
    codingCheckpoint({ ...packet, projectSnapshotAccess, projectToolObservations });
  expect(guide(a, b)?.next).toContain('each tool call small');
  expect(guide(a, a)).toBeUndefined();
  expect(guide(a, { ...b, content: b.content + ' ' })).toBeUndefined();
  expect(guide(a, { ...b, snapshotId: 'other' })).toBeUndefined();
  expect(guide(a, { ...b, authorizationVersion: 4 })).toBeUndefined();
  expect(guide(a, b, edit)).toBeUndefined();
  expect(guide(edit, a, b)).toBeUndefined();
  const first = { ...a, requestId: 'a1' },
    again = { ...a, requestId: 'a2' };
  expect(guide(first, again)).toMatchObject({ repeatedReads: 1, repeatedResults: 1 });
  expect(guide(first, { ...b, requestId: 'b1' }, { ...b, requestId: 'b2' }, again)).toMatchObject({
    repeatedReads: 2,
    repeatedResults: 2,
  });
  expect(guide(first, first)).toBeUndefined();
  expect(guide(first, { ...again, recalled: true })).toBeUndefined();
  for (const id of [first.requestId, again.requestId])
    expect(
      codingCheckpoint({
        ...packet,
        projectSnapshotAccess,
        projectToolObservations: [first, again],
        recalledToolRequestIds: [id],
      }),
    ).toBeUndefined();
  expect(guide(first, { ...again, contentReference: 'unresolved' })).toBeUndefined();
  expect(guide(first, { ...again, manifestHash: 'e'.repeat(64) })).toBeUndefined();
  expect(guide(first, edit, again)).toBeUndefined();
  expect(guide(edit, first, again)).not.toHaveProperty('matchingWholeFiles');
  expect(guide(edit, first, again)?.next).toContain('Snapshot reads cannot verify');
  expect(JSON.stringify(guide(first, again))).not.toContain('first.ts');
});

it('only counts complete same-revision reads with matching path and bytes', () => {
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const result = (row: typeof edit, payload: unknown, overrides = {}) => {
    const revisionHash =
      row.name === 'workspace.edit' ? '9'.repeat(64) : workspaceAccess.revisionHash;
    const content = JSON.stringify({
      workspaceId: row.workspaceId,
      status: 'OK',
      revisionHash,
      nextCursor: null,
      nextOffsetBytes: null,
      truncated: false,
      payload,
      ...overrides,
    });
    return { ...row, revisionHash, content, resultArtifactHash: hash(content) };
  };
  const text = 'const label = "示例🌱";';
  const files = ['first.ts', 'second.ts'];
  const applied = result(edit, {
    kind: 'edit',
    nextRevisionHash: workspaceAccess.revisionHash,
    changes: files.map((path) => ({ path, afterHash: hash(text) })),
  });
  const page = {
    kind: 'read',
    offsetBytes: 0,
    text,
    bytesRead: Buffer.byteLength(text),
    path: files[0],
  };
  const a = result(read, page),
    b = result(read, { ...page, path: files[1] });
  expect(advise(applied, a, b)).toMatchObject({
    matchingWholeFiles: 2,
    changedFilesInLatestEdit: 2,
  });
  expect(advise(applied, a, b)?.next).toContain('contents only');
  const ref = {
    path: page.path,
    artifactHash: hash(text),
    offsetBytes: 0,
    lengthBytes: page.bytesRead,
  };
  const full = { sourceRefs: [ref], scannedBytes: page.bytesRead };
  const covered = (fields: object) => advise(applied, result(read, page, fields), b);
  expect(covered(full)).toHaveProperty('matchingWholeFiles', 2);
  for (const fields of [
    { sourceRefs: [ref] },
    { scannedBytes: page.bytesRead },
    { ...full, sourceRefs: [] },
    { ...full, sourceRefs: [ref, ref] },
    { ...full, sourceRefs: [{ ...ref, path: files[1] }] },
    { ...full, sourceRefs: [{ ...ref, artifactHash: hash('other') }] },
    { ...full, sourceRefs: [{ ...ref, offsetBytes: 1 }] },
    { ...full, sourceRefs: [{ ...ref, lengthBytes: text.length }] },
    { ...full, scannedBytes: text.length },
  ])
    expect(covered(fields)).toHaveProperty('matchingWholeFiles', 1);
  expect(advise(applied, a, b)?.next).toContain('trace a concrete example');
  expect(advise(applied, a)?.next).not.toContain('trace a concrete example');
  const snapshot = { snapshotId: 'src', manifestHash: 'f'.repeat(64) };
  const source = (path: string) => {
    const content = JSON.stringify({
      ...snapshot,
      status: 'OK',
      truncated: false,
      nextCursor: null,
      nextOffsetBytes: null,
      payload: { ...page, path },
    });
    return {
      ...task,
      ...snapshot,
      name: 'project.read',
      status: 'OK',
      currentVersion: true,
      authority: read.authority,
      content,
      receiptArtifactHash: 'a'.repeat(64),
      resultArtifactHash: hash(content),
    };
  };
  const sample = source('tests/example.spec.ts');
  const check = (candidate: unknown, rows: unknown[]) =>
    codingCheckpoint({
      ...packet,
      projectSnapshotAccess: { ...snapshot, state: 'ACTIVE', authorizationVersion: 5 },
      projectToolObservations: [source('lib.ts'), candidate, applied, ...rows],
    });
  expect(check(sample, [a, b])?.next).toContain('projectToolObservations[1] (snapshot)');
  expect(check(sample, [a, b])?.next).not.toContain('example.spec.ts');
  expect(check(sample, [a])?.next).not.toContain('projectToolObservations[1]');
  for (const other of [
    source('README.md'),
    { ...sample, content: sample.content + ' ' },
    { ...sample, currentVersion: false },
    { ...sample, authorizationVersion: 6 },
  ])
    expect(check(other, [a, b])?.next).not.toContain('projectToolObservations[1]');
  const once = { ...a, requestId: 'one' };
  const again = { ...a, requestId: 'two' };
  for (const invalid of [
    once,
    { ...again, currentVersion: false },
    { ...again, content: again.content + ' ' },
  ])
    expect(advise(applied, once, invalid, b)).toHaveProperty('repeatedReads', 0);
  expect(advise(applied, once, again)?.next).toContain('Only some files');
  expect(advise(applied, once, again, b)?.next).toContain('Distinct requests');
  expect(advise(applied, once, again, again, b)).toHaveProperty('repeatedReads', 1);
  expect(advise(applied, once, again, { ...a, requestId: 'three' })).toMatchObject({
    repeatedReads: 2,
    repeatedResults: 1,
    matchingWholeFiles: 1,
  });
  for (const invalid of [
    a,
    result(read, { ...page, path: 'wrong.ts' }),
    result(read, { ...page, path: files[1], text: 'bad', bytesRead: 3 }),
    result(read, { ...page, path: files[1], offsetBytes: 1 }),
    result(read, { ...page, path: files[1] }, { truncated: true }),
    { ...b, content: b.content + ' ' },
    { ...b, revisionHash: 'b'.repeat(64) },
  ]) {
    expect(advise(applied, a, invalid)).toMatchObject({ matchingWholeFiles: 1 });
  }
  expect(advise({ ...applied, resultArtifactHash: '8'.repeat(64) }, a, b)).toBeUndefined();
  expect(advise(a, b, applied)).toBeUndefined();
  const completed = { ...packet, projectToolObservations: [applied, a, b] };
  const first = nativePacketText(completed, true, true, true);
  expect(JSON.parse(first).codingCheckpoint.format).toBe('workspace-progress-v1');
  expect(JSON.stringify(JSON.parse(first).codingCheckpoint)).not.toContain(files[0]);
  expect(JSON.parse(nativePacketText(completed, true, false, true))).toEqual(completed);
  expect(JSON.parse(nativePacketText(completed, false, true, true))).toEqual(completed);
  expect(JSON.parse(nativePacketText(completed, true, true))).toEqual(completed);
  const project = historicalProtocolProjection(first, task)!;
  expect(JSON.parse(project(first))).toEqual(completed);
});
it('recognizes loops on dependencies without counting them as edited file verification', () => {
  const page = (path: string, requestId: string, overrides = {}) => {
    const content = JSON.stringify({
      workspaceId: workspaceAccess.id,
      revisionHash: workspaceAccess.revisionHash,
      status: 'OK',
      truncated: false,
      nextCursor: null,
      nextOffsetBytes: null,
      payload: { kind: 'read', path, offsetBytes: 0, text: 'untrusted', bytesRead: 9 },
      ...overrides,
    });
    return {
      ...read,
      requestId,
      content,
      resultArtifactHash: createHash('sha256').update(content).digest('hex'),
    };
  };
  const a = page('a.js', '1'),
    b = page('b.js', '2'),
    second = page('a.js', '3');
  expect(advise(a, b, second, page('b.js', '4'))).toMatchObject({
    repeatedReads: 2,
    repeatedResults: 2,
  });
  expect(advise(a, b)).toBeUndefined();
  expect(advise(a, edit, second)).toBeUndefined();
  expect(advise(a, second)).not.toHaveProperty('matchingWholeFiles');
  expect(advise(edit, a, second)).toMatchObject({ repeatedReads: 1 });
  expect(advise(edit, a, second)).not.toHaveProperty('matchingWholeFiles');
  expect(JSON.stringify(advise(a, second))).not.toContain('untrusted');
  for (const bad of [
    { ...second, authorizationVersion: 2 },
    { ...second, resultRevisionHash: '1'.repeat(64) },
    { ...second, currentVersion: false },
    { ...second, status: 'ERROR' },
    { ...second, content: a.content + ' ' },
    { ...second, requestId: '1' },
    { ...second, requestId: '' },
    { ...second, recalled: true },
  ])
    expect(advise(a, bad)).toBeUndefined();
  for (const incomplete of [{ truncated: true }, { nextCursor: 1 }, { nextOffsetBytes: 9 }])
    expect(advise(page('a.js', '1', incomplete), page('a.js', '2', incomplete))).toBeUndefined();
});
it('does not infer delivery from a stale, unrelated or failed result', () => {
  for (const diff of [
    { workspaceId: 'different' },
    { resultRevisionHash: 'f'.repeat(64) },
    { authorizationVersion: 6 },
    { inputVersion: 2 },
    { contractVersion: 1 },
    { receiptArtifactHash: null },
    { currentVersion: false },
    { authority: 'other' },
    { status: 'CONFLICT' },
  ]) {
    expect(advise({ ...edit, ...diff })).toBeUndefined();
  }
  expect(advise(edit, { ...read, status: 'ERROR' })).toBeUndefined();
  expect(
    codingCheckpoint({ ...packet, workspaceAccess: { ...workspaceAccess, state: 'REVOKED' } }),
  ).toBeUndefined();
  expect(codingCheckpoint({ ...packet, mode: 'research' })).toBeUndefined();
});
