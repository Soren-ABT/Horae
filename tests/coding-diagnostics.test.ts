import { expect, it } from 'vitest';
import { codingDiagnostic, codingReview } from '../packages/kernel/src/coding-diagnostics.js';
import { stateLinks } from '../packages/kernel/src/coding-state-links.js';

it('locates an illegal reassignment and discloses only numbers and a fixed label', () => {
  const text = 'const secret = new Set();\n  secret = new Set();';
  for (const ext of ['ts', 'mjs', 'js', 'cjs', 'tsx', 'mts'])
    expect(codingDiagnostic('private.' + ext, text)).toEqual({
      kind: 'const-write',
      line: 2,
      column: 3,
    });
  expect(codingDiagnostic('index.js', 'const value=;')).toMatchObject({ kind: 'syntax', line: 1 });
});

it('does not execute source, confuse shadowed names or flag property mutation', () => {
  for (const source of [
    "throw new Error('never execute');",
    'const value=1; function f(value) { value=2; }',
    'const value=1; { let value; value=2; }',
    'const value={}; value.x=2;',
    'const value=1; // value = 2;',
    "import {value} from './external'; value=2;",
    'const value=1; with (other) {value=2;}',
    'let mutable; mutable=2;',
    "const text='const value=1; value=2;';",
  ])
    expect(codingDiagnostic('x.js', source)).toBeUndefined();
  for (const path of ['notes.txt', 'x.d.ts', 'x.ts.md'])
    expect(codingDiagnostic(path, 'const x=;')).toBeUndefined();
  expect(codingDiagnostic('x.ts', 'const x=;' + ' '.repeat(32768))).toBeUndefined();
});

it('follows local const bindings through destructuring, updates and assignment targets', () => {
  for (const [decl, write] of [
    ['const { nested: [value] } = obj;', 'value = 0;'],
    ['const [head,...value] = array;', 'value += n;'],
    ['const {a: value = 0} = obj;', '++value;'],
    ['const value = 0;', '(value)--;'],
    ['const value = 0;', 'value **= 2;'],
    ['const value = 0;', '({value} = obj);'],
    ['const value = 0;', '({a: [value = 1]} = obj);'],
    ['const value = 0;', '({a, ...value} = obj);'],
    ['const value = 0;', '[a, ...value] = obj;'],
    ['const value = 0;', 'for (value of rows) {}'],
    ['const value = 0;', 'for ({value} of rows) {}'],
    ['const value = 0;', 'for (value in obj) {}'],
  ] as const) {
    const text = decl + '\n  ' + write;
    for (const ext of ['mjs', 'ts'])
      expect(codingDiagnostic('x.' + ext, text), text).toEqual({
        kind: 'const-write',
        line: 2,
        column: 3 + write.indexOf('value'),
      });
  }
});

it('distinguishes const reads, property updates, defaults and short-circuit writes', () => {
  for (const code of [
    'const value = {}; ++value.x; value[y]--; value.bar += 1;',
    'const value = []; [value[0]] = rows; ({k: value.x} = obj);',
    'const value = 0; let a; ({value: a, [value]: a = value} = obj);',
    'const value = 0; const a = {value}; const [x = value] = rows;',
    'const value = 0; for (const value of rows) {}',
    'const value = 0; for (let {value} of rows) ++value;',
    'const value = 0; function f({value}) { ({value} = obj); }',
    'const value = 0; try {} catch (value) { value += 1; }',
    'const value = 0; with (obj) { value++; }',
    'const value = 1; value ||= 1; value ??= 2;',
    'const value = 0; value &&= 1;',
    'let {x: value} = obj; value++;',
    'import {value} from "./external"; value++;',
    'const {a: value} = obj; { let value; ({value} = obj); }',
  ])
    expect(codingDiagnostic('x.js', code), code).toBeUndefined();
});

it('keeps review prompts separate from defects and only exposes positions', () => {
  const source = [
    'class Counter { update(payload) {',
    '  this.count += 1;',
    '  return JSON.parse(payload);',
    '}}',
  ].join('\n');
  expect(codingReview('internal.ts', source)).toEqual({
    risk: { kind: 'state-before-failure', line: 2, column: 3, failureLine: 3 },
  });
  expect(codingDiagnostic('internal.ts', source)).toBeUndefined();
  for (const suffix of ['const n=;', 'const n=1;n=2;']) {
    const mixed = source + '\n' + suffix;
    expect(codingReview('x.mjs', mixed)).toEqual({ issue: codingDiagnostic('x.mjs', mixed) });
  }
  expect(codingReview('x.d.ts', source)).toBeUndefined();
  expect(codingReview('x.js', source + ' '.repeat(32768))).toBeUndefined();
});

it('does not let a provably skipped write displace an actionable diagnostic', () => {
  for (const dead of [
    'if (false) ++x;',
    'if (!0) {} else x--;',
    'false && (x = 1);',
    "'' && (x = 1);",
    'true || ++x;',
    '0 ?? ++x;',
    'null ? ++x : 0;',
    'for (x of []) {}',
    'for (const y of "") { x++; }',
    'for (; false; x++) { x++; }',
    'while (0) x++;',
    'function f(){ return 1; x++; }',
    'function f(){ if (c) throw e; else return; x++; }',
  ]) {
    const code = 'const x=0;\n' + dead;
    expect(codingDiagnostic('sample.mjs', code), dead).toBeUndefined();
    expect(codingDiagnostic('sample.mjs', code + '\nx++;'), dead).toEqual({
      kind: 'const-write',
      line: 3,
      column: 1,
    });
  }
  for (const live of [
    'if (unknown) ++x;',
    'for (x = 0; false;) {}',
    'do { ++x; } while (false);',
    'null ?? x++;',
    'false || ++x;',
    'x++ && false;',
    'for (x of [1]) {}',
    'function f(){ return g(); function g(){ ++x; } }',
  ])
    expect(codingDiagnostic('sample.mjs', 'const x=0;\n' + live), live).toMatchObject({
      kind: 'const-write',
      line: 2,
    });
});

it('links an imported synchronous writer to an explicit later failure in the caller', () => {
  const caller = [
    "import { Rack as Store } from '../rack.mjs';",
    'class Desk {',
    ' constructor(){ this.stock = new Store(); }',
    ' check(){',
    '  for(const value of this.stock.take()){',
    '   if(!value) throw Error();',
    '  }',
    ' }',
    '}',
  ].join('\n');
  const writer = 'export class Rack { take(){\nthis.used += 1;\nreturn [1]; } }';
  const review = (source: string, target = writer) => {
    const links = stateLinks();
    codingReview('lib/app/desk.mjs', source, links.file(1, 'lib/app/desk.mjs', false));
    codingReview('lib/rack.mjs', target, links.file(2, 'lib/rack.mjs', true));
    return links.first();
  };
  expect(review(caller)).toEqual({ i: 2, writeLine: 2, caller: 1, callLine: 5, failureLine: 6 });
  for (const source of [
    caller.replace('../rack.mjs', './rack.mjs'),
    caller.replace('../rack.mjs', 'rack.mjs'),
    caller.replace('Rack as', 'Bin as'),
    caller.replace('constructor()', 'constructor(Store)'),
    caller.replace('new Store()', 'new Other()'),
    caller.replace('check(){', 'check(){ this.stock = different;'),
    caller.replace('check(){', 'set stock(x) {} check(){'),
    caller.replace('this.stock.take()', 'this.stock.peek()'),
    caller.replace('this.stock.take()', 'other.stock.take()'),
    caller.replace('throw Error();', '{ this.stock.undo(); throw Error(); }'),
    caller.replace('throw Error();', 'try { throw Error(); } catch {}'),
    caller.replace('throw Error();', '(() => { throw Error(); });'),
    caller.replace('if(!value)', 'return; if(!value)'),
    caller.replace('check(){', 'async check(){'),
  ])
    expect(review(source), source).toBeUndefined();
  for (const target of [
    writer.replace('export ', ''),
    writer.replace('take()', 'static take()'),
    writer.replace('this.used += 1;', 'let used = 1;'),
    writer.replace('this.used += 1;', 'if (condition) this.used += 1;'),
    writer.replace('this.used += 1;', 'try { this.used += 1; } finally {}'),
    writer.replace('this.used += 1;', 'const x = ;'),
    writer.replace('this.used += 1;', 'const x=0; x=2;'),
    writer + '\nexport class Rack { take(){this.used = 1;} }',
  ])
    expect(review(caller, target), target).toBeUndefined();
});

it('links a direct state update to a possible failure on a later iteration', () => {
  const source = [
    'class Registry { addAll(rows) {',
    ' for (const row of rows) {',
    '   if (!row.key) throw Error();',
    '   this.byKey[row.key] = row;',
    ' }',
    '}}',
  ].join('\n');
  expect(codingReview('index.js', source)).toEqual({
    risk: { kind: 'state-across-iterations', line: 4, column: 4, failureLine: 3 },
  });
  for (const end of ['break;', 'return;'])
    expect(codingReview('index.js', source.replace('= row;', '= row; ' + end))).toBeUndefined();
});

it('separates snapshot restore, changed accumulators and definite updates', () => {
  expect(
    codingReview('item.js', 'class C { f(){this.n++; this.n--;\n this.sent++; throw Error();} }')
      ?.risk,
  ).toMatchObject({ kind: 'state-before-failure', line: 2 });
  const method = (body: string) => codingReview('x.js', 'class Bag { use(s){\n' + body + '\n}}');
  for (const body of [
    'let saved=this.x; this.x = s; this.x=saved; throw Error();',
    'const saved=(this.x); this.x = s; this.x=(saved); throw Error();',
    'const saved=this.x; this.x = s; this["x"]=saved; throw Error();',
    'const saved=(this).x; this.x++; (this)["x"]=saved; throw Error();',
    'let saved=this.x; function unused(){ saved++; } this.x = s; this.x=saved; throw Error();',
    'let saved=this.x; if (false) saved++; this.x = s; this.x=saved; throw Error();',
    'this.x++; if (bad) { this.undo(); throw Error(); }',
    'this.x++; if (bad) { this.x--; throw Error(); }',
    'const saved=this.x; this.x++; if (s) { this.x=saved; throw Error(); }',
    'this.x = this.x; throw Error();',
    'this.x ||= 1; throw Error();',
    'this.x = s; false && JSON.parse(s);',
    'this.x = s; if (s) { return; throw Error(); }',
    'this.x = s; if (false) throw Error();',
    'return; for (const y of s) {this.x=y; throw Error();}',
  ])
    expect(method(body), body).toBeUndefined();
  for (const update of ['this.x++;', '--this.x;', 'this.items[s]++;', 'this.x = n;'])
    expect(method('let n=this.x; n++;\n' + update + '\nif (s) throw Error();'), update).toEqual({
      risk: { kind: 'state-before-failure', line: 3, column: 1, failureLine: 4 },
    });
});

it('does not infer an error or a second iteration from an impossible literal path', () => {
  const method = (body: string) => codingReview('x.js', 'class Bag { use(s){' + body + '}}');
  for (const condition of ['((false))', '0', "''", 'null', '!true', '(!1)'])
    expect(method('this.x++; if (' + condition + ') throw Error();'), condition).toBeUndefined();
  for (const code of [
    'this.x++; if ("x") return; throw Error();',
    'this.x++; JSON.parse(\'{"valid":true}\');',
    'this.x++; JSON.parse(`[1]`);',
    'this.x++; ok ||= JSON.parse(s);',
    'this.x++; ok ??= JSON.parse(s);',
    'this.x++; ok &&= JSON.parse(s);',
    'for (const x of ([])) { this.x++; throw Error(); }',
    'for (const x of [s]) { if (bad) throw Error(); this.x++; }',
    'for (const x of "😀") { if (bad) throw Error(); this.x++; }',
  ])
    expect(method(code), code).toBeUndefined();
  for (const code of [
    'this.x++; if (!0) throw Error();',
    "this.x++; JSON.parse('{invalid');",
    'this.x++; JSON.parse("[]", reviver);',
    'this.x++; JSON.parse(s);',
    'for (const x of [s]) { this.x++; throw Error(); }',
    'for (const x of [...s]) { if (bad) throw Error(); this.x++; }',
    'for (const x of [s,s]) { if (bad) throw Error(); this.x++; }',
  ])
    expect(method(code)?.risk, code).toBeDefined();
});

it('excludes guarded, shadowed, nested, restored and prevalidated updates', () => {
  for (const body of [
    'this.x = JSON.parse(s);',
    'if (!s) throw Error(); this.x = s;',
    'this.x = s; return; throw Error();',
    'this.x = s; const later = () => { throw Error(); };',
    'this.x = s; try { JSON.parse(s); } catch { this.x = null; }',
    'try { this.x = s; throw Error(); } finally { this.x = null; }',
    'const prev=this.x; this.x = s; if (bad) { this.x = prev; throw Error(); }',
    'const JSON = fake; this.x = s; JSON.parse(s);',
    'this.x = s; other.JSON.parse(s);',
    'if (!s) { this.x = s; } else { throw Error(); }',
    'for (const item of rows) { if (bad) throw Error(); } this.x = s;',
    'const f = () => { for (const r of rows) { this.x = r; throw Error(); } };',
  ])
    expect(codingReview('x.js', 'class Box { put(s) {' + body + '} }')).toBeUndefined();
  expect(
    codingReview('x.js', 'class Box { constructor(){ this.x=1; throw Error(); } }'),
  ).toBeUndefined();
  expect(
    codingReview('x.ts', 'class Box { setValue(JSON){ this.x=1; JSON.parse(s); } }'),
  ).toBeUndefined();
});
