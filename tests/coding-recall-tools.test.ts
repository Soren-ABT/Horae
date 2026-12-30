import { Ajv, type SchemaObject } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { expect, it } from 'vitest';
import { nativeToolSchemas } from '../packages/kernel/src/tool-registry.js';
import {
  buildNativeConversation,
  type NativeToolDeclaration,
} from '../packages/providers/src/native-conversation.js';
import {
  expandedChatEdit,
  recallTools,
  chatEditTool,
} from '../packages/kernel/src/coding-chat-edit-tool.js';
import { receiptTools } from '../packages/kernel/src/coding-chat-receipts.js';
import { patchOnWire } from '../packages/kernel/src/native-atomic-edits.js';

const names = [
  'workspace.read',
  'workspace.edit',
  'project.read',
  'objects.assess',
  'agent.delegate',
];
const raw = nativeToolSchemas(names);
const control = {
  name: 'horae_recall',
  description: 'Select one current source.',
  parameters: {
    type: 'object',
    properties: { source: { type: 'string', enum: ['a', 'b'] } },
    required: ['source'],
    additionalProperties: false,
  },
};
const build = (tools: readonly NativeToolDeclaration[] = raw) =>
  buildNativeConversation({
    provider: 'openai',
    prompt: 'task',
    instructions: 'keep',
    exchanges: [],
    maxOutputTokens: 1024,
    tools,
    control,
  }).native!;
const wire = build();
type Tool = {
  name: string;
  type: string;
  description: string;
  parameters: SchemaObject;
  strict: boolean;
};
const original = wire.body.tools as Tool[];
const frozen = structuredClone(original);
const compact = recallTools(original) as Tool[];
const edit = (tools: Tool[]) => tools.find((t) => t.name === 'workspace_edit')!;
const hash = '1'.repeat(64);
const call = (ops: object[], expectedRevisionHash = hash) => ({ expectedRevisionHash, edits: ops });

it('keeps full file hashes and the exact control, tool order and patch grant in a selected recall', () => {
  expect(original).toEqual(frozen);
  expect(compact.map((t) => t.name)).toEqual(original.map((t) => t.name));
  expect(compact.at(-1)).toBe(original.at(-1));
  expect(compact.at(-1)).toMatchObject(control);
  expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(original).length);
  expect(patchOnWire({ ...wire, body: { ...wire.body, tools: compact } })).toBe(true);
  expect(expandedChatEdit(edit(compact).parameters)).toEqual(edit(original).parameters);
  expect(edit(compact).parameters).not.toEqual(edit(original).parameters);
  expect(JSON.stringify(edit(compact))).not.toContain('@');
  expect(recallTools(compact)).toBe(compact);
  const literal = raw.find((t) => t.name === 'workspace.edit')!;
  expect(chatEditTool(literal)).toBe(literal);
  const both = structuredClone(edit(compact).parameters);
  both.properties.edits.items.properties.expectedHash.pattern = '.*';
  expect(expandedChatEdit(both)).toBeUndefined();
});

for (const Compiler of [Ajv, Ajv2020])
  it('retains all six operations without admitting pins under ' + Compiler.name, () => {
    const validate = [original, compact].map((t) =>
      new Compiler({ strict: true }).compile(edit(t).parameters),
    );
    const check = (a: unknown, ok: boolean) => {
      for (const accepts of validate) expect(accepts(a)).toBe(ok);
    };
    const f = { path: 'lib/main.ts', expectedHash: hash };
    const rows = [
      { ...f, op: 'write', content: '' },
      { ...f, op: 'create', expectedHash: null, content: '' },
      { ...f, op: 'delete' },
      { ...f, op: 'replace', oldText: 'a', newText: '' },
      { ...f, op: 'patch', hunks: [{ oldText: 'a', newText: 'b' }] },
      { ...f, op: 'append', content: '\n' },
    ];
    for (const item of rows) {
      check(call([item]), true);
      check(call([item], '@0'), false);
      check(call([{ ...item, expectedHash: '@2' }]), false);
      check(call([{ ...item, extra: 'field' }]), false);
      check(call([{ ...item, path: '' }]), false);
      for (const key of Object.keys(item))
        check(call([Object.fromEntries(Object.entries(item).filter(([k]) => k !== key))]), false);
    }
    check(call([{ ...f, op: 'copy', sourcePath: 'original.ts', expectedHash: null }]), false);
    check(call([{ ...f, op: 'append', content: '' }]), false);
    check(call([{ ...f, op: 'patch', hunks: [] }]), false);
    check(call([{ ...f, op: 'write', content: 'x'.repeat(65537) }]), false);
  });

it('does not guess custom, ambiguous, coordinated or pin-enabled tool surfaces', () => {
  const pinned = receiptTools(raw)!;
  const custom = structuredClone(original);
  const read = custom.find((t) => t.name === 'project_read')!;
  read.parameters.properties.path.maxLength = 12;
  expect((recallTools(custom) as Tool[]).find((t) => t.name === 'project_read')).toBe(read);
  for (const tools of [
    null,
    [],
    [...original, edit(original)],
    original.slice(0, -1),
    original.filter((t) => t.name !== 'workspace_read'),
    original.map((t) => ({ ...t, strict: true })),
    original.map((t) => ({ ...t, custom: 1 })),
    original.map((t) => ({ ...t, description: 'restricted' })),
    build(nativeToolSchemas([...names, 'workspace.run'])).body.tools,
    build(nativeToolSchemas(names, { type: 'object' })).body.tools,
    build(pinned).body.tools,
  ]) {
    expect(recallTools(tools)).toBe(tools);
  }
});
