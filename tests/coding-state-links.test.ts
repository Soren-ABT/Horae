import { expect, it } from 'vitest';
import { codingReview } from '../packages/kernel/src/coding-diagnostics.js';
import { stateLinks } from '../packages/kernel/src/coding-state-links.js';

const caller = [
  "import { Rack as Store } from '../rack.mjs';",
  'export class Clerk {',
  '  constructor() { this.stock = new Store(); }',
  '  send(key) {',
  '    if (this.stock.ready(key)) return this.stock.take(key);',
  '  }',
  '}',
].join('\n');
const target = [
  '// data only',
  'export class Rack {',
  '  constructor() { this.items = new Map(); }',
  '  take(key) { return this.items.get(key); }',
  '}',
].join('\n');

function inspect(
  source = caller,
  definition = target,
  changed = 1,
  reverse = false,
  extension = 'mjs',
) {
  const links = stateLinks();
  const files = [
    { path: 'lib/app/clerk.' + extension, text: source, i: 1 },
    { path: 'lib/rack.mjs', text: definition, i: 2 },
  ];
  for (const { path, text, i } of reverse ? files.reverse() : files)
    codingReview(path, text, links.file(i, path, i === changed));
  return links;
}

const consumer = caller.replace(
  'if (this.stock.ready(key)) return this.stock.take(key);',
  'const rows = this.stock.take(key);\n    for (const row of rows) if (!row) throw Error();',
);
const producer = 'export class Rack { take(key) { this.used += 1; return [key]; } }';

it('traces a skipped write to published state initialized alongside an imported instance', () => {
  const peer =
    'export class Rack { constructor(seed) {this.next = seed;} take() { this.next++; return [this.next]; } }';
  const source = [
    "import { Rack } from '../rack.mjs';",
    'class Reader {',
    '  constructor(config) { this.items = new Rack(config.start); this.next = config.start; }',
    '  save() { return {resume: this.next}; }',
    '  step() {',
    '    const rows = this.items.take();',
    '    for (const {tag, position} of rows) {',
    '      if (tag) continue;',
    '      if (!position) throw Error();',
    '      this.next = position;',
    '    }',
    '  }',
    '}',
  ].join('\n');
  for (const changed of [1, 2])
    for (const reverse of [false, true]) {
      const result = inspect(source, peer, changed, reverse).first();
      expect(result).toEqual({
        i: 2,
        caller: 1,
        writeLine: 1,
        callLine: 6,
        failureLine: 9,
        skippedUpdate: { continueLine: 8, writeLine: 10 },
      });
    }
  const member = source.replace('{tag, position}', 'row').replace('= position;', '= row.value;');
  expect(inspect(member, peer).first()).toHaveProperty('skippedUpdate');
  const derived = source
    .replaceAll('config.start', 'seed')
    .replace('this.items =', 'const seed = config.start ?? 0; this.items =');
  expect(inspect(derived, peer).first()).toHaveProperty('skippedUpdate');
  expect(inspect(derived.replace('const seed', 'let seed'), peer).first()).not.toHaveProperty(
    'skippedUpdate',
  );
  // Equal spelling alone cannot bind an ambient name to a constructor
  // input. A hidden or overwritten value is not published progress.
  for (const unbound of [
    source.replace('constructor(config)', 'constructor()'),
    source.replaceAll('config.start', 'ambient'),
    source.replaceAll('config.start', 'globalThis.start'),
    source.replace('save()', '#save()'),
    source.replace('step()', 'save() { return {}; } step()'),
    source.replace('step()', 'save = () => 0; step()'),
    source.replace('resume: this.next', 'resume: this.next, resume: 0'),
    source.replace('resume: this.next', 'resume: this.next, ...overrides'),
  ]) {
    const edge = inspect(unbound, peer).first();
    expect(edge, unbound).toBeDefined();
    expect(edge, unbound).not.toHaveProperty('skippedUpdate');
  }
  for (const access of ['private', 'protected']) {
    const edge = inspect(
      source.replace('save()', access + ' save()'),
      peer,
      1,
      false,
      'ts',
    ).first();
    expect(edge).toBeDefined();
    expect(edge).not.toHaveProperty('skippedUpdate');
  }
  for (const [a, b] of [
    ['this.next = config.start', 'this.next = config.other'],
    ['this.next = config.start', 'this.next = config.start; this.next = 0'],
    ['new Rack(config.start)', 'new Rack(config.start, config.other)'],
    ['return {resume: this.next}', 'return {resume: this.count}'],
    ['if (tag) continue;', 'if (tag) { this.next = position; continue; }'],
    ['if (tag) continue;', 'if (false) continue;'],
    ['if (tag) continue;', 'if (tag) return;'],
    ['if (tag) continue;', 'if (tag) { this.reset(); continue; }'],
    ['if (tag) continue;', 'if (tag) { emit(); continue; }'],
    ['this.next = position;', 'this.lastValid = position;'],
    ['this.next = position;', 'this.next = other;'],
    ['this.next = position;', 'if (valid) this.next = position;'],
    ['    }\n  }', '    }\n    this.next = this.items.used;\n  }'],
    ['    }\n  }', '    }\n    this.sync();\n  }'],
    ['const {tag', 'let {tag'],
  ] as const) {
    const result = inspect(source.replace(a, b), peer).first();
    expect(result, b).toBeDefined();
    expect(result, b).not.toHaveProperty('skippedUpdate');
  }
  expect(inspect(source, peer, 0).first()).toBeUndefined();
  for (const other of [
    producer,
    peer.replaceAll('this.next', 'this.total'),
    peer.replace('this.next++;', 'this.total++;'),
    peer.replace('this.next = seed', 'this.next = 0'),
    peer.replace('this.next = seed', 'this.next = seed; this.next = 0'),
  ])
    expect(inspect(source, other).first()).not.toHaveProperty('skippedUpdate');
  const helper = peer.replace(
    'take() { this.next++;',
    'advance() {this.next++;} take() {this.advance(); this.calls++;',
  );
  expect(inspect(source, helper).first()).toHaveProperty('skippedUpdate');
  for (const other of [
    helper.replace('this.advance();', ''),
    helper.replace('this.advance();', 'if (false) this.advance();'),
    helper.replace('this.advance();', 'const later = () => this.advance();'),
    helper.replace('this.advance();', 'false && this.advance();'),
    helper.replace('this.next++;', 'const old=this.next; this.next++; this.next=old;'),
    helper.replace('this.next++;', 'this.next++; --this.next;'),
    helper
      .replace('this.advance();', '')
      .replace('return [this.next];', 'return [this.next];this.advance();'),
  ])
    expect(inspect(source, other).first()).not.toHaveProperty('skippedUpdate');
  expect(inspect(source, peer.replace('this.next++;', '')).first()).toBeUndefined();
});

it('binds a unique default class and an instance field in either observation order', () => {
  const field = consumer.replace(
    'constructor() { this.stock = new Store(); }',
    'stock = new Store();',
  );
  for (const source of [consumer, field]) {
    for (const spec of ['Store', '{ default as Store }']) {
      const use = source.replace('{ Rack as Store }', spec);
      for (const cls of ['class Rack', 'class']) {
        const writer = producer.replace('class Rack', 'default ' + cls);
        for (const reverse of [true, false]) {
          expect(inspect(use, writer, 2, reverse).first()).toEqual({
            i: 2,
            writeLine: 1,
            caller: 1,
            callLine: 5,
            failureLine: 6,
          });
        }
        expect(inspect(source, writer).first()).toBeUndefined();
      }
      expect(inspect(use, producer).first()).toBeUndefined();
    }
  }
  expect(inspect(field, producer).first()).toBeDefined();
});

it('abstains when a constructor, export or initialized field can be replaced', () => {
  const field = consumer.replace(
    'constructor() { this.stock = new Store(); }',
    'stock = new Store();',
  );
  for (const extra of [
    'stock = other;',
    'stock;',
    'constructor() { this.stock = other; }',
    'replace() { this.stock = other; }',
    'get stock() { return other; }',
  ])
    expect(
      inspect(field.replace('send(key)', extra + ' send(key)'), producer).first(),
      extra,
    ).toBeUndefined();
  for (const src of [
    field.replace('stock = new Store();', 'static stock = new Store();'),
    field.replace('new Store()', 'someFactory(Store)'),
    field.replace('new Store()', 'new (choose(Store))()'),
  ])
    expect(inspect(src, producer).first(), src).toBeUndefined();
  const use = field.replace('{ Rack as Store }', 'Store');
  const def = producer.replace('export class', 'export default class');
  for (const patch of [
    'export default class Other {}',
    'export default Other;',
    'export { Other as default };',
    'Rack = other;',
    'install(Rack);',
    'const Alias = Rack;',
  ])
    expect(inspect(use, def + '\n' + patch).first(), patch).toBeUndefined();
  expect(inspect(consumer, producer + '\nRack = Other;').first()).toBeUndefined();
});

it('requires a usable writer and an unbroken path between call and iteration', () => {
  expect(inspect(consumer, producer).first()).toEqual({
    i: 2,
    writeLine: 1,
    caller: 1,
    callLine: 5,
    failureLine: 6,
  });
  for (const replacement of [
    'this.used += 1; throw Error();',
    'this.used += 1; if (bad) throw Error(); else throw Error();',
    'this.used ||= 1;',
    'this.used = this.used;',
    'this.used++; --this.used;',
    '++this.used; this.used--;',
    'if (key) { this.used++; this.used--; } else this.used = 2;',
    'const old = this.used; this.used = key; this.used = old;',
    'let old = this.used; this.used = key; this.used = old;',
    'const old = (this.used); this.used = key; this.used = (old);',
    'if (key) { this.used = 1; throw Error(); } else this.used = 2;',
    'this.used = key; return undefined;',
    'this.used = key; return ([]);',
    'this.used = key; return "";',
    'this.used = key; return false;',
    'this.used = key; return 0;',
    'if (key) this.used = 1; else this.other = 2;',
    'if (key) { return []; this.used = 1; } else this.used = 2;',
    'if (key) this.used = 1; else this.used ??= 2;',
  ]) {
    const definition = producer.replace('this.used += 1;', replacement);
    expect(inspect(consumer, definition).first(), replacement).toBeUndefined();
  }
  for (const update of ['this.used++;', '--this.used;', 'let n=this.used; n+=2; this.used=n;'])
    expect(
      inspect(consumer, producer.replace('this.used += 1;', update)).first(),
      update,
    ).toBeDefined();
  const independent = producer.replace(
    'this.used += 1;',
    'this.used++; --this.used;\n this.total++;',
  );
  expect(inspect(consumer, independent).first()).toMatchObject({ writeLine: 2 });
  for (const replacement of [
    'this.stock.undo(); for',
    'if (cancel) this.stock.undo(); for',
    'return; for',
  ])
    expect(
      inspect(consumer.replace('for', replacement), producer).first(),
      replacement,
    ).toBeUndefined();
  for (const replacement of [
    '{ return; throw Error(); }',
    '{ continue; throw Error(); }',
    '{ if (a) break; else continue; throw Error(); }',
    '{ if (false) throw Error(); }',
    '{ if ((false)) throw Error(); }',
    '{ if (0) throw Error(); }',
  ])
    expect(
      inspect(consumer.replace('throw Error();', replacement), producer).first(),
      replacement,
    ).toBeUndefined();
});

it('drops an iterable after mutation, escape or consumption, but not a bound length read', () => {
  for (const reverse of [false, true]) {
    const via = (before: string) =>
      inspect(consumer.replace('for (const', before + ' for (const'), producer, 1, reverse).first();
    for (const before of [
      'rows.length = 0;',
      'rows.splice(0);',
      'delete rows[0];',
      'rows.length--;',
      '({size: rows.length} = bucket);',
      'const alias = rows; alias.length = 0;',
      'drain(rows);',
      'consume({ rows });',
      'for (const item of rows) {}',
    ])
      expect(via(before), before).toBeUndefined();
    for (const before of [
      'const size = rows.length;',
      'if (!rows.length) return;',
      'log(rows.length);',
      'if (rows.length === 0) return;',
      'other.rows = [];',
      '{ const rows = []; rows.length = 0; }',
    ])
      expect(via(before), before).toMatchObject({ callLine: 5, writeLine: 1 });
  }
});

it('does not inspect replaced callers, including an overwritten entry guard', () => {
  for (const [input, definition] of [
    [consumer, producer],
    [caller, target],
  ] as const) {
    for (const suffix of [
      'send() {}',
      'get send() {}',
      'send = fn;',
      'set() { this.send = fn; }',
      'set() { this["send"] = fn; }',
    ]) {
      const view = inspect(input.replace(/}$/, suffix + '}'), definition);
      expect(view.first(), suffix).toBeUndefined();
      expect(view.missing(), suffix).toBeUndefined();
    }
    const staticPeer = inspect(input.replace(/}$/, 'static send() {} }'), definition);
    expect(staticPeer.first() ?? staticPeer.missing()).toBeDefined();
  }
});

it('ignores empty returns with a literal condition or an unescaped local binding', () => {
  const link = (body: string, reverse: boolean) =>
    inspect(consumer, producer.replace('return [key];', body), 2, reverse).first();
  for (const reverse of [true, false]) {
    for (const body of [
      'const none = []; return none;',
      'const none = ""; return (none);',
      'return false ? [key] : [];',
      'return true ? [] : [key];',
      'return -1;',
    ])
      expect(link(body, reverse), body).toBeUndefined();
    for (const body of [
      'const rows = []; rows.push(key); return rows;',
      'const rows = [], other = rows.push(key); return rows;',
      'return key ? [] : [key];',
      'return false ? [] : [key];',
    ])
      expect(link(body, reverse), body).toBeDefined();
  }
});

it('does not attribute a write to a method that can be replaced', () => {
  for (const definition of [
    producer.replace('take(key)', 'constructor() { this.take = other; } take(key)'),
    producer.replace('take(key)', 'constructor() { return other; } take(key)'),
    producer.replace('take(key)', 'replace() { this.take = other; } take(key)'),
    producer.replace('take(key)', 'take = other; take(key)'),
    producer.replace('take(key)', 'get take() { return other; } take(key)'),
    producer.replace('take(key)', 'take(key) {} async take(key)'),
    producer.replace('take(key)', '["take"]() {} take(key)'),
    producer.replace('take(key)', '@wrap take(key)'),
    producer + '\nRack.prototype.take = other;',
    producer + '\nexport class Rack {}',
  ])
    expect(inspect(consumer, definition).first(), definition).toBeUndefined();
});

it('links matching writes on both arms and direct synchronous local validation', () => {
  const split = producer.replace(
    'this.used += 1;',
    '\nif (key) { this.used = 1; }\nelse this.used = 2;',
  );
  const validate = consumer.replace('if (!row) throw Error();', '{\n const x = check(row);\n}');
  const fn = 'function check(x) {\n if (!x) throw Error();\n return x;\n}';
  for (const changed of [1, 2])
    for (const reversed of [true, false]) {
      const link = inspect(validate + '\n' + fn, split, changed, reversed).first();
      expect(link).toEqual({
        i: 2,
        writeLine: 2,
        caller: 1,
        callLine: 5,
        failureLine: 12,
      });
    }
  for (const source of [
    validate,
    validate.replace('send(key)', 'send(key,check)') + fn,
    validate + 'async ' + fn,
    validate + fn.replace('function', 'function*'),
    validate + fn.replace('throw Error();', 'try { throw Error(); } catch {}'),
    validate + fn.replace('throw Error();', 'return () => { throw Error(); };'),
    validate + fn.replace('if (!x)', 'return x; if (!x)'),
    validate + fn + '\ncheck = other;',
    validate.replace('check(row)', 'other.check(row)') + fn,
    validate.replace('check(row)', '() => check(row)') + fn,
    validate.replace('check(row)', 'other(check, row)') + fn,
  ])
    expect(inspect(source, split).first(), source).toBeUndefined();
});

it('locates a missing guard method across edits and drops the hint once declared', () => {
  for (const changed of [1, 2])
    for (const reverse of [true, false]) {
      const links = inspect(caller, target, changed, reverse);
      expect(links.first()).toBeUndefined();
      expect(links.missing()).toEqual({ caller: 1, callLine: 5, i: 2, classLine: 2 });
    }
  expect(inspect(caller, target, 0).missing()).toBeUndefined();
  for (const replacement of [
    'ready(key) { return this.items.has(key); }',
    'get ready() { return () => true; }',
    'ready = () => true;',
    "['ready']() { return true; }",
  ])
    expect(
      inspect(caller, target.replace('take(key)', replacement + ' take(key)')).missing(),
    ).toBeUndefined();
});

it('abstains on dynamic, optional, unrelated or ambiguous member resolution', () => {
  for (const source of [
    caller.replace('../rack.mjs', './rack.mjs'),
    caller.replace('Rack as', 'Other as'),
    caller.replace('constructor()', 'constructor(Store)'),
    caller.replace('this.stock.ready', 'this.stock.toString'),
    caller.replace('this.stock.ready', 'this.stock?.ready'),
    caller.replace('this.stock.ready', 'this.stock.ready?.'),
    caller.replace('if (', 'if (!this.stock.ready) return; if ('),
    caller.replace('send(key)', 'set stock(x) {} send(key)'),
  ])
    expect(inspect(source).missing(), source).toBeUndefined();
  for (const source of [
    target.replace('export ', ''),
    target.replace('Rack {', 'Rack extends Parent {'),
    target.replace('new Map();', 'new Map(); this.ready = fn;'),
    target.replace('take(key)', 'install() { this.ready = fn; } take(key)'),
    target.replace('new Map();', 'new Map(); return other;'),
    target.replace('new Map();', 'new Map(); install(this);'),
    target.replace('take(key)', '[name](key)'),
    target + '\nRack.prototype.ready = fn;',
    target + '\nexport class Rack {}',
  ])
    expect(inspect(caller, source).missing(), source).toBeUndefined();
});

it('does not link a method or a write after replacing the receiver or its method', () => {
  const loop = caller.replace(
    'if (this.stock.ready(key)) return this.stock.take(key);',
    'for (const x of this.stock.ready(key)) if (!x) throw Error();',
  );
  const writer = 'export class Rack { ready(key) { this.used = key; return [key]; } }';
  expect(inspect(loop, writer).first()).toBeDefined();
  const snapshot = loop.replace(
    'for (const x',
    'const saved = this.stock.used; this.offset = this.stock.offset; for (const x',
  );
  expect(inspect(snapshot, writer).first()).toBeDefined();
  expect(
    inspect(
      loop.replace('send(key)', "reset(){this['other']=1;return this;} send(key)"),
      writer,
    ).first(),
  ).toBeDefined();
  for (const replacement of [
    'this.stock = other;',
    "this['stock'] = other;",
    'this.stock.ready = fn;',
    "this.stock['ready'] = fn;",
    'Object.assign(this, { stock: other });',
    'Object.assign(this.stock, methods);',
    'const ref = this.stock; ref.ready = fn;',
    'let ref; ref = this.stock; ref.ready = fn;',
    'const self = this; self.stock = other;',
    '({stock: this.stock} = other);',
    '[this.stock] = others;',
    '({ready: this.stock.ready} = methods);',
    'for (this.stock of others) {}',
    'for (this.stock in others) {}',
  ]) {
    const change = (s: string) => s.replace('new Store();', 'new Store(); ' + replacement);
    expect(inspect(change(caller)).missing(), replacement).toBeUndefined();
    expect(inspect(change(loop), writer).first(), replacement).toBeUndefined();
  }
  for (const accessor of [
    "set 'stock'(v) {}",
    "get 'stock'() {return other;}",
    'set [key](v) {}',
  ]) {
    const change = (s: string) => s.replace('send(key)', accessor + ' send(key)');
    expect(inspect(change(caller)).missing(), accessor).toBeUndefined();
    expect(inspect(change(loop), writer).first(), accessor).toBeUndefined();
  }
});
