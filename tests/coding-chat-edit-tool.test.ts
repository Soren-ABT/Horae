import { Ajv, type SchemaObject } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  chatEditTool,
  codingChatTool,
  expandedChatEdit,
} from '../packages/kernel/src/coding-chat-edit-tool.js';
import { receiptTools } from '../packages/kernel/src/coding-chat-receipts.js';
import { nativeToolSchemas } from '../packages/kernel/src/tool-registry.js';

const grants = ['workspace.read', 'workspace.edit'];
const declaration = (run = false) =>
  receiptTools(nativeToolSchemas([...grants, ...(run ? ['workspace.run'] : [])]))!.find(
    (t) => t.name === 'workspace.edit',
  )!;
const edit = declaration();
const packed = chatEditTool(edit);
const args = (edits: unknown[], expectedRevisionHash: unknown = '@12') => ({
  expectedRevisionHash,
  edits,
});
const file = { path: 'dir/test.ts', expectedHash: '@0' };
const operations = [
  { ...file, op: 'create', expectedHash: null, content: '' },
  { ...file, op: 'write', content: '' },
  { ...file, op: 'replace', oldText: 'before', newText: 'after' },
  { ...file, op: 'delete' },
  { ...file, op: 'append', content: '\n' },
  { ...file, op: 'patch', hunks: [{ oldText: 'before', newText: '' }] },
];

for (const engine of [Ajv, Ajv2020]) {
  it('preserves every operation and its common and branch constraints under ' + engine.name, () => {
    const ajv = new engine({ strict: true });
    const before = ajv.compile(edit.parameters as SchemaObject);
    const after = ajv.compile(packed.parameters as SchemaObject);
    const check = (value: unknown, ok: boolean) => {
      expect(before(value)).toBe(ok);
      expect(after(value)).toBe(ok);
    };
    const hash = 'b'.repeat(64);
    for (const op of operations) {
      check(args([op]), true);
      check(args([{ ...op, unexpected: 0 }]), false);
      for (const key of Object.keys(op))
        check(args([Object.fromEntries(Object.entries(op).filter(([k]) => k !== key))]), false);
      for (const path of ['', 1, null, 'a'.repeat(1025)]) check(args([{ ...op, path }]), false);
      for (const value of [
        '@999999',
        hash,
        '@000',
        '@-1',
        '@1234567',
        'B'.repeat(64),
        '',
        null,
        0,
      ]) {
        const ok = value === '@999999' || value === hash;
        check(args([op], value), ok);
        check(args([{ ...op, expectedHash: value }]), op.op === 'create' ? value === null : ok);
      }
    }
    check(args(operations.map((op, i) => ({ ...op, path: 'file' + i }))), true);
    check(args([]), false);
    check(args([{ ...operations[4], content: '' }]), false);
    check(args([{ ...operations[5], hunks: [] }]), false);
    check(args([{ ...operations[1], content: 'x'.repeat(65537) }]), false);
  });
}

it('restores the exact prior declaration after canonical storage, preserving source, grant and old requests', () => {
  expect(packed.parameters).not.toBe(edit.parameters);
  expect(packed.name).toBe(edit.name);
  expect(packed.description).toContain('op, path and expectedHash');
  expect(JSON.stringify(packed.parameters)).not.toContain('$ref');
  expect(expandedChatEdit(JSON.parse(canonicalJson(packed.parameters)))).toEqual(edit.parameters);
  expect(expandedChatEdit(edit.parameters)).toBe(edit.parameters);
  expect(edit).toEqual(declaration());
  const run = declaration(true);
  expect(chatEditTool(run)).toBe(run);
  const unknown = { ...edit, description: 'custom' };
  expect(chatEditTool(unknown).description).toBe('custom');
  const read = { ...edit, name: 'workspace.read' };
  expect(chatEditTool(read)).toBe(read);
  for (const field of ['patch', 'append', 'expectedHash', 'minLength', 'additionalProperties']) {
    const parameters = JSON.parse(
      JSON.stringify(edit.parameters).replace('"' + field + '"', '"changed"'),
    );
    const changed = { ...edit, parameters };
    expect(chatEditTool(changed)).toBe(changed);
    const altered = JSON.parse(
      JSON.stringify(packed.parameters).replace('"' + field + '"', '"changed"'),
    );
    expect(expandedChatEdit(altered)).toBeUndefined();
  }
  const partial = JSON.parse(JSON.stringify(edit.parameters));
  partial.properties.edits.items.oneOf.pop();
  const narrow = { ...edit, parameters: partial };
  expect(chatEditTool(narrow)).toBe(narrow);
});

it('keeps typed shared fields in every closed branch and rejects cross-layout changes', () => {
  const parameters = JSON.parse(JSON.stringify(packed.parameters));
  const { items } = parameters.properties.edits;
  expect(items.properties).toMatchObject({
    op: { type: 'string' },
    path: { type: 'string', minLength: 1, maxLength: 1024 },
    content: { type: 'string', maxLength: 65_536 },
  });
  for (const row of items.oneOf) {
    expect(row.additionalProperties).toBe(false);
    expect(row.properties.path).toEqual({});
    expect(row.properties.op.type).toBeUndefined();
    if (row.properties.op.const === 'append') expect(row.properties.content.minLength).toBe(1);
  }
  const afterDrop = structuredClone(parameters);
  delete afterDrop.properties.edits.items.properties.content;
  expect(expandedChatEdit(afterDrop)).toBeUndefined();
  items.oneOf[0].properties.op.type = 'string';
  expect(expandedChatEdit(parameters)).toBeUndefined();
});

it('reopens the earlier nullable union but rejects a hybrid carrying only some old fields', () => {
  const parameters = JSON.parse(canonicalJson(packed.parameters));
  const { items } = parameters.properties.edits;
  const hash = items.properties.expectedHash;
  expect(hash.type).toEqual(['string', 'null']);
  expect(hash.pattern).toEqual(parameters.properties.expectedRevisionHash.pattern);
  items.properties.expectedHash = {
    oneOf: [{ type: 'null' }, { type: 'string', pattern: hash.pattern }],
  };
  expect(expandedChatEdit(parameters)).toBeUndefined();
  const branches = JSON.parse(canonicalJson(edit.parameters)).properties.edits.items.oneOf;
  for (const n of [4, 5]) {
    const field = n === 4 ? 'content' : 'hunks';
    items.oneOf[n].properties[field] = branches[n].properties[field];
  }
  expect(expandedChatEdit(parameters)).toEqual(edit.parameters);
  items.oneOf[4].properties.content.minLength = 0;
  expect(expandedChatEdit(parameters)).toBeUndefined();
});

it('only shortens host read labels, preserving the snapshot and working copy distinction', () => {
  const reads = nativeToolSchemas([
    'project.list',
    'project.read',
    'project.search',
    'workspace.list',
    'workspace.read',
    'workspace.search',
  ]);
  expect(reads).toHaveLength(6);
  for (const tool of reads) {
    const next = codingChatTool(tool);
    expect(next.parameters).toBe(tool.parameters);
    expect(next.name).toBe(tool.name);
    expect(next.description).toContain(
      tool.name.startsWith('project.') ? 'snapshot' : 'working copy',
    );
    expect(next.description!.length).toBeLessThan(tool.description!.length);
    const custom = { ...tool, description: tool.description + ' Restricted.' };
    expect(codingChatTool(custom)).toBe(custom);
    expect(codingChatTool(next)).toBe(next);
  }
});
