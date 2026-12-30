import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  hash,
  original,
  path,
  packet,
  receipt,
  reply,
  replyBatch,
  runScripted,
  write,
  type Wire,
} from './helpers/coding-chat-fixture.js';

// A self-contained, synthetic project. The staged bug adds an absolute
// cursor for every item and forgets progress on ignored rows. Fixing it must
// also leave a corrupt batch entirely retryable, across both files.
const scanner = 'segments.mjs';
const source = [
  '\uFEFFexport class Segments {',
  ' constructor(seed){this.offset=seed}',
  ' read(text){',
  '  const values=[];',
  '  let begin=0;',
  '  let n=0;',
  '  const count=text.length;',
  '  while(n<count){',
  '   const c=text[n];',
  "   if(c==='|'){",
  '    this.add(text,begin,n,n+1,values);',
  '    begin=n+1;',
  '   }',
  '   n++;',
  '  }',
  '  if(begin<count) this.add(text,begin,count,count,values);',
  '  this.calls=1;',
  '  return values;',
  ' }',
  ' add(src,lo,hi,end,rows){',
  '  const part=src.slice(lo,hi);',
  '  this.offset+=end;' + '\r',
  "  rows.push({value:JSON.parse(part),ignore:part==='null',at:this.offset});",
  ' }',
  '}',
  '',
].join('\n');
const consumer = [
  "import {Segments} from './segments.mjs';",
  'export class Journal {',
  ' constructor(seed){this.reader=new Segments(seed);this.offset=seed;}',
  ' checkpoint(){return this.offset}',
  ' ingest(text){',
  '  for(const r of this.reader.read(text)){',
  '   if(r.ignore)continue;',
  '   if(!r.value)throw TypeError();',
  '   this.offset=r.at;',
  '  }',
  ' }',
  '}',
  '',
].join('\n');
const corrected = [
  "import {Segments} from './segments.mjs';",
  'export class Journal {',
  ' constructor(seed){this.reader=new Segments(seed);this.offset=seed;}',
  ' checkpoint(){return this.offset}',
  ' ingest(text){',
  '  const accepted=[];',
  '  for(const r of this.reader.read(text)){',
  '   this.offset=r.at;',
  '   if(!r.ignore)accepted.push([r.value,r.at]);',
  '  }',
  '  return accepted;',
  ' }',
  '}',
  '',
].join('\n');
const substitutions = [
  ['const values=[];', 'const saved=this.offset;\n  try {\n  const values=[];'],
  ['return values;', 'return values;\n  } catch(e){this.offset=saved;throw e;}'],
  ['this.offset+=end;', 'this.offset+=end-lo;'],
  [
    "  rows.push({value:JSON.parse(part),ignore:part==='null',at:this.offset});",
    '  const value=JSON.parse(part);\n  if(value!==null&&!Number.isSafeInteger(value))throw TypeError();\n  rows.push({value,ignore:value===null,at:this.offset});',
  ],
] as const;
const fixed = substitutions.reduce<string>((s, [a, b]) => s.replace(a, b), source);
function attempt(fix: boolean, overlap = false) {
  const op = { path: scanner, expectedHash: '@1' };
  const hunks = substitutions.map(([oldText, newText]) => ({ oldText, newText }));
  const edit =
    fix || overlap
      ? {
          ...op,
          op: 'patch',
          hunks: fix ? hunks : [...hunks, { oldText: 'offset+=end', newText: 'offset+=1' }],
        }
      : { ...op, op: 'replace', oldText: '\n  rows.push(', newText: '\n  throw Error(' };
  return [
    ['workspace_edit', write('@1', '@1', corrected)],
    ['workspace_edit', { expectedRevisionHash: '@1', edits: [edit] }],
  ] as const;
}
function steps(history: Wire[], overlap: boolean) {
  const i = history.length,
    now = history.at(-1)!;
  if (i === 1) return reply(i, 'workspace_list', { cursor: 0, limit: 10 });
  if (i === 2) {
    const entry = receipt(now).payload.entries[0];
    expect(entry).toMatchObject({ path, artifactHash: hash(original) });
    return reply(i, 'workspace_edit', {
      expectedRevisionHash: packet(now).workspaceAccess.revisionHash,
      edits: [
        { op: 'write', path, expectedHash: entry.artifactHash, content: consumer },
        { op: 'create', path: scanner, expectedHash: null, content: source },
      ],
    });
  }
  if (i === 5) {
    const checkpoint = JSON.parse(now.messages.at(-1)!.content).codingCheckpoint;
    expect(checkpoint).toMatchObject({ authority: 'guidance-only', matchingWholeFiles: 2 });
    expect(checkpoint.next).toContain('absolute ends');
    return replyBatch(i, attempt(false, overlap));
  }
  if (i === 8) return replyBatch(i, attempt(true));
  if (i === 11) return reply(i);
  return reply(i, 'workspace_read', {
    path: i % 3 === 0 ? path : scanner,
    offsetBytes: 0,
    maxBytes: 8192,
  });
}

// The driver never imports the recorded submissions. Verify both files
// against these exact constants before executing this fixture's oracle.
function verify(work: string) {
  expect(readFileSync(join(work, scanner), 'utf8')).toBe(fixed);
  expect(readFileSync(join(work, path), 'utf8')).toBe(corrected);
  const run = spawnSync(
    process.execPath,
    ['--permission', '--allow-fs-read=' + work, '--input-type=module', '-'],
    {
      cwd: work,
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
      input: [
        "import assert from 'node:assert/strict';",
        "import {Journal} from './answer.mjs';",
        'const units=["0|","-12|","null|","1|","-404|","null|","31|","null|"];',
        'for(let mask=0;mask<128;mask++){',
        ' const journal=new Journal(173);let cursor=173;let expected=[];let text="";',
        ' for(const [i,unit] of units.entries()){',
        '   text+=unit;cursor+=unit.length;',
        '   const value=JSON.parse(unit.slice(0,-1));if(value!==null)expected.push([value,cursor]);',
        '   if(!(mask&(1<<i))&&i!==units.length-1)continue;',
        '   const before=journal.checkpoint();',
        '   assert.throws(()=>journal.ingest(text+"7|broken|"),SyntaxError);',
        '   assert.throws(()=>journal.ingest(text+"0.5|"),TypeError);',
        '   assert.equal(journal.checkpoint(),before);',
        '   assert.deepEqual(journal.ingest(text),expected);',
        '   assert.equal(journal.checkpoint(),cursor);',
        '   text="";expected=[];',
        ' }',
        ' assert.deepEqual(journal.ingest(""),[]);',
        ' assert.deepEqual(journal.ingest("99"),[[99,cursor+2]]);',
        '}',
        'console.log("128 passed");',
      ].join('\n'),
    },
  );
  expect(run.error).toBeUndefined();
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout.trim()).toBe('128 passed');
}
it.each([
  { overlap: false, code: 'WORKSPACE_REPLACE_SPLITS_CRLF', marker: /^v3\./ },
  { overlap: true, code: 'WORKSPACE_PATCH_CONFLICT', marker: /^v4\./ },
])(
  'repairs cursor accounting after $code without spending an extra revision',
  async ({ overlap, code, marker }) => {
    let verified = false;
    const { wires, result } = await runScripted(
      (history) => steps(history, overlap),
      'Implement Journal in answer.mjs and Segments in segments.mjs. Parse batches of | separated JSON integers and nulls. Skip nulls but advance a shared cursor. Reject malformed batches atomically. Verify both files.',
      14,
      (work) => {
        if (readFileSync(join(work, scanner), 'utf8') !== fixed) return;
        verify(work);
        verified = true;
      },
    );
    expect(
      result.run.reason,
      JSON.stringify({
        turns: wires.length,
        tools: result.toolRequests.map((t) => [
          t.call.name,
          t.resultStatus,
          'reason' in t ? t.reason : null,
        ]),
      }),
    ).toBe('DELIVERED');
    expect(wires).toHaveLength(11);
    const afterRepair = wires[8]!.messages
      .filter((x) => x.role === 'tool')
      .slice(-2)
      .map((x) => JSON.parse(x.content));
    expect(afterRepair[1]).toEqual({
      status: 'OK',
      sameTransactionAs: 'projectToolObservations[7]',
    });
    expect(afterRepair[0]).toMatchObject({
      status: 'OK',
      nextRevisionHash: '@7',
      updated: [path, scanner],
    });
    expect(afterRepair[0].atomicEdit).toMatch(/^v4\./);
    expect(verified).toBe(true);
    expect(result.toolRequests.map((t) => t.resultStatus)).toEqual([
      'OK',
      'OK',
      'OK',
      'OK',
      'CONFLICT',
      'OK',
      'OK',
      'OK',
      'OK',
      'OK',
    ]);
    for (const [i, after] of wires.slice(1).entries()) {
      const before = wires[i]!;
      expect(after.tools).toEqual(before.tools);
      expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
    }
    for (const i of [3, 9]) {
      expect(receipt(wires[i]!).payload).toMatchObject({
        path,
        text: i === 9 ? corrected : consumer,
      });
      expect(receipt(wires[i + 1]!).payload).toMatchObject({
        path: scanner,
        text: i === 9 ? fixed : source,
      });
    }
    expect(receipt(wires[6]!)).toEqual({ status: 'OK', sameAs: 'projectToolObservations[2]' });
    expect(receipt(wires[7]!)).toEqual({ status: 'OK', sameAs: 'projectToolObservations[3]' });
    const [failure, link] = wires[5]!.messages
      .filter((x) => x.role === 'tool')
      .slice(-2)
      .map((x) => JSON.parse(x.content));
    expect(failure).toMatchObject({ status: 'CONFLICT', code });
    expect(failure.atomicEdit).toMatch(marker);
    expect(link).toEqual({ status: 'CONFLICT', sameTransactionAs: 'projectToolObservations[4]' });
    const edits = result.toolRequests.filter((t) => t.call.name === 'workspace.edit');
    expect(edits).toHaveLength(3);
    for (const edit of edits.slice(1))
      expect(edit.call.arguments).toMatchObject({
        edits: [
          { path, expectedHash: hash(consumer) },
          { path: scanner, expectedHash: hash(source) },
        ],
      });
    expect(JSON.stringify(wires.at(-1)!.messages.slice(wires[8]!.messages.length))).not.toContain(
      'absolute ends',
    );
  },
  45000,
);
