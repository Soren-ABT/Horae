import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { it } from 'vitest';
import { codingReview } from '../packages/kernel/src/coding-diagnostics.js';
import { objectMembers } from '../packages/kernel/src/coding-object-members.js';
import { nativePacketText } from '../packages/kernel/src/native-reply-instructions.js';

const direct =
  'function publish(input){\nconst detail={input};\ndetail.notify(input);\nreturn detail.output;\n}';
const deferred = [
  'class Inbox { constructor(){ this.table=new Map(); } publish(key){',
  'let box=this.table.get(key);',
  'if(!box){ box={events:new Set()}; this.table.set(key,box); }',
  'const detail={key};',
  'box.events.add(detail);',
  'const end=()=>{ box.events.delete(detail); detail.notify(key); };',
  'detail.end=end;',
  'return detail.output;',
  '} send(row){ for (const x of row.events){x.notify(1)} } }',
].join('\n');

function review(text: string) {
  let signal: ReturnType<typeof objectMembers>,
    checked = false;
  codingReview('sample.mjs', text, (t, source, checker) => {
    checked = true;
    signal = objectMembers(t, source, checker);
  });
  assert.ok(checked);
  return signal;
}

it('locates two distinct unaccounted-for members on the same bound literal', () => {
  assert.deepEqual(review(direct), { objectLine: 2, callLine: 3, returnLine: 4 });
  assert.deepEqual(review(deferred), { objectLine: 4, callLine: 6, returnLine: 8 });
  assert.deepEqual(
    review(direct.replaceAll('detail', '事物').replace('notify', '发送')),
    review(direct),
  );
  assert.equal(review(direct.replace('notify(input);', 'output(input);')), undefined);
  assert.equal(
    review(
      direct.replace('detail.notify(input);', '{ const detail={input}; detail.notify(input);}'),
    ),
    undefined,
  );
  for (const object of [
    '{...input}',
    '{input, notify(){}}',
    '{input, get output(){}}',
    '{[input]:1}',
    '{__proto__:input}',
  ])
    assert.equal(review(direct.replace('{input}', object)), undefined, object);
});

it('abstains on writes, dynamic setup, guards, escapes, shadowed sets and disconnected callbacks', () => {
  for (const text of [
    'detail.notify ||= input;',
    'detail.output = input;',
    'detail[other]=input;',
    'Object.assign(detail,input);',
    'Reflect.set(detail,"output",input);',
    'Object.defineProperty(detail,key,input);',
    'Object.setPrototypeOf(detail,input);',
    'Object.prototype.notify=input;',
    'eval("void 0");',
    'const alias=detail;',
    'const box={detail};',
    'fill(detail);',
    'return input;',
    'detail.notify?.();',
    'if(!detail.output) throw Error();',
    'detail.prepare();',
  ])
    assert.equal(review(direct.replace('detail.notify', text + 'detail.notify')), undefined, text);
  for (const text of [
    'box.events.add=input;',
    'box.events=another;',
    'box.events.add ||= input;',
    'use(box.events);',
    'Object.assign(box,input);',
    'const alias=box.events;',
    'const alias=box;',
    'const {events}=box;',
    'box[other]=input;',
    'collect(detail);',
  ])
    assert.equal(
      review(deferred.replace('box.events.add', text + 'box.events.add')),
      undefined,
      text,
    );
  for (const [from, to] of [
    ['publish(key)', 'publish(key, Set)'],
    ['new Set()', 'new Custom()'],
    ['if(!box)', 'if(false)'],
    ['detail.end=end;', ''],
    ['box.events.delete(detail);', ''],
    ['box.events.delete', 'box.other.delete'],
    ['detail.notify(key);', 'if(false) detail.notify(key);'],
  ] as const)
    assert.equal(review(deferred.replace(from, to)), undefined, to);
});

it('retains a second, independent use before prompting on a published collection', () => {
  const read = 'for (const x of row.events){x.notify(1)}';
  const valid = deferred;
  const simple =
    'function fire(){const q=new Set();const item={active:true};q.add(item);const stop=()=>{q.delete(item);item.release()};item.stop=stop;return item.output}';
  assert.ok(review(simple));
  assert.equal(review(simple.replace('q.add(item);', 'q.add(item);q.add(another);')), undefined);
  assert.equal(review(valid.replace(read, '')), undefined);
  assert.ok(review(valid.replace('x.notify(1)', 'x.notify(2)')));
  for (const before of [
    'if(true) return 42;',
    'if(1===1){return 42;}',
    'try{}finally{return 42;}',
    'for(;;){return 42;}',
    'const inherited=Object.getPrototypeOf({});inherited.notify=fn;',
    'const p=Reflect.getPrototypeOf({});Reflect.set(p,"notify",fn);',
    'const {getPrototypeOf}=Object;configure(getPrototypeOf({}));',
    'const k="prototype";configure(Object[k]);',
  ])
    assert.equal(
      review(direct.replace('detail.notify', before + 'detail.notify')),
      undefined,
      before,
    );
  const registry = deferred
    .replace('this.table=new Map();', 'this.table=new Map();this.queue=[];')
    .replace('this.table.set(key,box);', 'this.table.set(key,box);this.queue.push(box);');
  const withInit = (init: string) =>
    registry.replace('return detail.output;', init + 'return detail.output;');
  const helper = (body: string) =>
    withInit('this.prepare();').replace('publish(key)', 'prepare(){' + body + '} publish(key)');
  for (const text of [
    withInit('this.enrich(box);'),
    withInit('this.enqueue(key,box);'),
    withInit('foreign.push(box);'),
    withInit('this.table.get(key).events.forEach(enrich);'),
    withInit('this.table.get(key).events.add=enrich;'),
    withInit('this.table.get(key).events=new Other();'),
    withInit('this.prepare(this.queue.shift());'),
    helper('const row=this.queue.shift();enrich(row)'),
    helper('const row=this.queue.shift();this.next(row)'),
    helper('const row=this.queue.shift();this.populate(row)').replace(
      'publish(key)',
      'populate(owner){external(owner)} publish(key)',
    ),
    helper('const row=this.queue.shift();Promise.resolve().then(()=>enhance(row));'),
    helper('for(const row of this.queue)enhance(row)'),
    helper(
      'const row=this.queue.shift();for(const value of row.events){ value.output=answer; value.notify=done; }',
    ),
    helper('const row=this.queue.shift();for(const value of row.events){inject(value)}'),
    helper(
      'const row=this.queue.shift();for(const value of row.events){Object.assign(value,fields)}',
    ),
    helper(
      'const row=this.queue.shift();for(const value of row.events){for(value.notify of methods){}}',
    ),
    registry.replace('this.table=new Map();', 'this.table=new Map(initial);'),
    registry.replace('this.table=new Map();', 'this.table=table;'),
    registry.replace(
      'this.table=new Map();',
      'this.table=new Map();this.table.set(k,{events:new Custom()});',
    ),
    registry.replace('this.queue=[];', 'this.queue={push(v){replace(v)}};'),
    registry.replace('this.queue.push(box);', 'external.push(box);'),
    registry.replace('this.queue.push(box);', 'external.set(box, key);'),
    registry.replace('this.queue.push(box);', 'this.queue.push(box);this.queue.push(other);'),
    registry.replace('this.table.set(key,box);', 'other.set(key,box);'),
    registry.replace('class Inbox {', 'class Inbox { get table(){return external;}'),
    registry.replace('class Inbox {', 'class Inbox extends Base {'),
    registry.replace(read, 'for (const x of row.events){inject(x);x.notify(1)}'),
    registry.replace(read, 'for (const x of row.events){x.notify?.(1)}'),
    registry.replace(read, 'for (const x of row.events){x.other(1)}'),
  ])
    assert.equal(review(text), undefined, text);
});

it('indexes the shadowed bindings of many consumers once', () => {
  const loop = 'for (const x of row.events){x.notify(1)}';
  const text = deferred.replace(loop, loop.repeat(150));
  let count = 0;
  let marker: ReturnType<typeof objectMembers>;
  codingReview('collector.mjs', text, (t, source, checker) => {
    const wrapped = Object.create(checker) as typeof checker;
    wrapped.getSymbolAtLocation = (node) => {
      count++;
      return checker.getSymbolAtLocation(node);
    };
    marker = objectMembers(t, source, wrapped);
  });
  assert.ok(marker);
  assert.ok(
    count > 0 && count < 2000,
    'symbol lookup count should scale with the number of references',
  );
});

it('preserves stronger findings and only asks about a complete, fresh Chat edit', () => {
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const workspaceAccess = {
    id: 'w',
    state: 'ACTIVE',
    authorizationVersion: 1,
    revisionHash: hash('current'),
    allowedTools: ['workspace.read', 'workspace.edit'],
  };
  const path = 'private-name.mjs';
  const row = (name: string, payload: unknown, requestId: string) => {
    const revisionHash = name === 'workspace.edit' ? hash('old') : workspaceAccess.revisionHash;
    const content = JSON.stringify({
      status: 'OK',
      workspaceId: 'w',
      revisionHash,
      truncated: false,
      payload,
      nextOffsetBytes: null,
      nextCursor: null,
    });
    return {
      name,
      revisionHash,
      requestId,
      content,
      authority: 'untrusted-source-evidence',
      currentVersion: true,
      status: 'OK',
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      workspaceId: 'w',
      resultRevisionHash: workspaceAccess.revisionHash,
      resultArtifactHash: hash(content),
      receiptArtifactHash: hash('receipt'),
      recalled: false,
    };
  };
  const saved = (text: string) =>
    row(
      'workspace.edit',
      {
        kind: 'edit',
        nextRevisionHash: workspaceAccess.revisionHash,
        changes: [{ path, afterHash: hash(text) }],
      },
      'write',
    );
  const read = (text: string, id = 'read', file = path) =>
    row(
      'workspace.read',
      { kind: 'read', path: file, text, bytesRead: Buffer.byteLength(text), offsetBytes: 0 },
      id,
    );
  function checkpoint(
    rows: unknown[],
    chat = true,
    recalledToolRequestIds: string[] = [],
    permission = true,
  ) {
    const packet = {
      mode: 'coding',
      inputVersion: 1,
      contractVersion: 1,
      rootAuthority: {},
      workspaceAccess,
      projectToolObservations: rows,
      recalledToolRequestIds,
    };
    return JSON.parse(nativePacketText(packet, true, permission, true, chat)).codingCheckpoint;
  }
  const edit = saved(deferred),
    page = read(deferred),
    pair = [edit, page];
  const point = checkpoint(pair);
  assert.deepEqual(point.reviews, [{ i: 1, objectLine: 4, callLine: 6, returnLine: 8 }]);
  assert.equal(point.authority, 'guidance-only');
  assert.match(point.next, /Static review.*aliases.*permitted tests/);
  assert.doesNotMatch(JSON.stringify(point), /private-name|notify|output|detail/);
  for (const p of [
    checkpoint(pair, false),
    checkpoint(pair, true, ['read']),
    checkpoint(pair, true, [], false),
    checkpoint([edit, { ...page, recalled: true }]),
    checkpoint([edit, page, { ...page }]),
    checkpoint([edit, page, read(deferred, 'again')]),
    checkpoint([edit, page, read('other', 'second')]),
    checkpoint([edit, { ...page, contentReference: 'ref' }]),
    checkpoint([edit, { ...page, content: page.content + ' ' }]),
    checkpoint([edit, { ...page, currentVersion: false }]),
    checkpoint([edit, read(deferred + ' ')]),
  ])
    assert.equal(p?.reviews, undefined);
  const invalid = deferred + '\nconst n=1;n=2;';
  const diagnosed = checkpoint([saved(invalid), read(invalid)]);
  assert.equal(diagnosed.diagnostics[0].kind, 'const-write');
  assert.equal(diagnosed.reviews, undefined);
  const changed = checkpoint([
    ...pair,
    read('class A{ run(x){ this.a=1; JSON.parse(x); } }', 'companion', 'other.js'),
  ]);
  assert.ok('failureRisk' in changed.reviews[0]);
  assert.equal(changed.reviews.length, 1);
});
