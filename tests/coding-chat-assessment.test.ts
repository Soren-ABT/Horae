import { Ajv, type SchemaObject } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { codingChatTool } from '../packages/kernel/src/coding-chat-edit-tool.js';
import {
  nativeToolSchemas,
  resolveNativeCall,
  toolSchemaHash,
} from '../packages/kernel/src/tool-registry.js';

const grant = ['objects.assess'];
const original = nativeToolSchemas(grant)[0]!;
const frozen = JSON.parse(canonicalJson(original));
const projection = codingChatTool(original);
const hash = 'a'.repeat(64);
const dependency = {
  id: 'v1',
  source: { objectId: 'dataset', version: hash },
  recordIds: ['A'],
  quantity: 'load',
  unit: 'Hz',
  metric: 'MEAN',
  representation: 'RAW',
  programHash: hash,
  environmentHash: hash,
  observationId: 'sample',
  witnessHashes: [hash],
};
const params = { previous: dependency, target: { ...dependency, id: 'v2' } };

for (const engine of [Ajv, Ajv2020]) {
  it('keeps both closed assessment dependencies equivalent under ' + engine.name, () => {
    const ajv = new engine({ strict: true });
    const before = ajv.compile(original.parameters as SchemaObject);
    const after = ajv.compile(JSON.parse(canonicalJson(projection.parameters)));

    // A provider may validate the parameters inside an arguments envelope.
    // Local JSON pointers rooted at the parameters would break there.
    const wrapped = ajv.compile({
      type: 'object',
      properties: { arguments: projection.parameters },
      required: ['arguments'],
      additionalProperties: false,
    });
    const check = (value: unknown, expected: boolean) => {
      expect(before(value)).toBe(expected);
      expect(after(value)).toBe(expected);
      expect(wrapped({ arguments: value })).toBe(expected);
    };
    check(params, true);
    for (const row of [
      null,
      [],
      {},
      'wrong',
      { previous: dependency },
      { target: dependency },
      { ...params, extra: dependency },
      { ...params, 'target\n': dependency },
    ])
      check(row, false);
    for (const side of ['previous', 'target'] as const) {
      const verify = (branch: unknown, ok = false) => check({ ...params, [side]: branch }, ok);
      for (const branch of [null, 1, '', [], {}, { ...dependency, extra: 0 }]) verify(branch);

      const fields = Object.entries(dependency);
      const full = (1 << fields.length) - 1;
      for (let mask = 0; mask <= full; mask++) {
        verify(Object.fromEntries(fields.filter((_, i) => mask & (1 << i))), mask === full);
      }
      for (const key of Object.keys(dependency)) {
        for (const value of [false, 1, null, '']) verify({ ...dependency, [key]: value });
        const missing: Record<string, unknown> = { ...dependency };
        delete missing[key];
        for (const unknown of ['extra', 'id\n', 'constructor', '__proto__', 'toString']) {
          verify({ ...missing, [unknown]: 'other' });
        }
      }
      for (const metric of ['COUNT', 'SUM', 'MEAN', 'P95_NEAREST_RANK'])
        for (const representation of ['RAW', 'AGGREGATE'])
          verify({ ...dependency, metric, representation }, true);
      for (const source of [
        {},
        { version: hash },
        { objectId: 'a' },
        { ...dependency.source, extra: 1 },
        { ...dependency.source, version: '@0' },
        { ...dependency.source, objectId: 'x'.repeat(161) },
      ])
        verify({ ...dependency, source });
      const ids = Array.from({ length: 10000 }, (_, i) => String(i));
      const edge = {
        ...dependency,
        id: 'x'.repeat(160),
        recordIds: ids,
        quantity: 'Q'.repeat(100),
        unit: 's'.repeat(64),
        witnessHashes: Array(8).fill(hash),
      };
      verify(edge, true);
      for (const patch of [
        { id: 'x'.repeat(161) },
        { recordIds: [] },
        { recordIds: [''] },
        { recordIds: [...ids, 'extra'] },
        { quantity: 'Q'.repeat(101) },
        { unit: 's'.repeat(65) },
        { metric: 'median' },
        { metric: ['MEAN'] },
        { metric: 1 },
        { representation: 'raw' },
        { representation: false },
        { representation: null },
        { programHash: 'f'.repeat(63) },
        { environmentHash: 'A'.repeat(64) },
        { observationId: 's'.repeat(161) },
        { witnessHashes: [] },
        { witnessHashes: ['@1'] },
        { witnessHashes: Array(9).fill(hash) },
      ])
        verify({ ...dependency, ...patch });
    }
  });
}

it('leaves object grants, historical declarations and runtime-only refinements intact', () => {
  const digest = toolSchemaHash(grant);
  expect(projection.name).toBe(original.name);
  expect(projection.parameters).not.toEqual(original.parameters);
  expect(codingChatTool(projection)).toBe(projection);
  expect(codingChatTool(frozen)).toEqual(projection);
  expect(resolveNativeCall('objects_assess', params, []).kind).toBe('not-advertised');
  expect(resolveNativeCall('objects_assess', params, grant)).toEqual({
    kind: 'call',
    call: { name: 'objects.assess', arguments: params },
  });
  for (const side of ['previous', 'target']) {
    const duplicate = { ...params, [side]: { ...dependency, recordIds: ['A', 'A'] } };
    expect(resolveNativeCall('objects_assess', duplicate, grant).kind).toBe('invalid');
    const changed = structuredClone(frozen);
    changed.parameters.properties[side].properties.metric.enum.pop();
    expect(codingChatTool(changed)).toBe(changed);
  }
  for (const different of [
    { ...original, description: 'Custom policy' },
    { ...original, name: 'objects_assess' },
    { ...original, parameters: { ...original.parameters, additionalProperties: true } },
    { ...original, parameters: { ...original.parameters, required: ['target'] } },
    { ...original, parameters: { ...original.parameters, $id: 'custom' } },
    nativeToolSchemas(grant, { type: 'object' })[0]!,
  ])
    expect(codingChatTool(different)).toBe(different);
  const copy = JSON.parse(canonicalJson(projection));
  expect(codingChatTool(copy)).toBe(copy);
  expect(nativeToolSchemas(grant)[0]).toEqual(frozen);
  expect(original).toEqual(frozen);
  expect(toolSchemaHash(grant)).toBe(digest);
});

it('preserves direct tool grants, defaults, and the exact object identifier language', () => {
  const names = [
    'agent.delegate',
    'objects.list',
    'objects.read',
    'procedures.read',
    'tools.discover',
  ];
  const tools = nativeToolSchemas(names);
  expect(tools.map((t) => t.name)).toEqual(names);
  const original = structuredClone(tools);
  const ids = [
    '',
    ' ',
    'a',
    'abc._:@-09',
    'a'.repeat(128),
    'b'.repeat(129),
    'x\r',
    'x\n',
    'a\u2028',
    'Ω',
    '😀',
    'a/b',
    'a\\b',
    'x\0',
    null,
    0,
    true,
    {},
    [],
  ];
  for (const tool of tools) {
    const projected = codingChatTool(tool);
    expect(projected.name).toBe(tool.name);
    expect(projected.description.length).toBeLessThan(tool.description.length);
    expect(codingChatTool(projected)).toBe(projected);
    const custom = { ...tool, description: tool.description + ' Restricted.' };
    expect(codingChatTool(custom)).toBe(custom);
    const changed = { ...tool, parameters: { ...(tool.parameters as object), title: 'custom' } };
    expect(codingChatTool(changed)).toBe(changed);
    if (!tool.name.startsWith('objects.')) {
      expect(projected.parameters).toBe(tool.parameters);
      continue;
    }
    const read = tool.name === 'objects.read';
    const field = read ? 'objectId' : 'afterObjectId';
    const parameters = JSON.parse(JSON.stringify(projected.parameters));
    expect(parameters.properties[field]).toEqual({
      type: 'string',
      pattern: '^[A-Za-z0-9._:@-]{1,128}$',
    });
    parameters.properties[field] = JSON.parse(JSON.stringify(tool.parameters)).properties[field];
    expect(parameters).toEqual(tool.parameters);
    for (const A of [Ajv, Ajv2020]) {
      const ajv = new A({ strict: true });
      const a = ajv.compile(tool.parameters as SchemaObject);
      const b = ajv.compile(projected.parameters as SchemaObject);
      const base = read ? { version: hash, offsetBytes: 0, maxBytes: 8192 } : { limit: 16 };
      expect(b(base)).toBe(!read);
      for (const id of ids) {
        const value = { ...base, [field]: id };
        expect(b(value)).toBe(a(value));
      }
    }
  }
  expect(tools).toEqual(original);
  expect(nativeToolSchemas(names)).toEqual(original);
});

it('shows both argument names and restores the complete schema from string-only enums', () => {
  const packed = JSON.parse(canonicalJson(projection.parameters));
  expect(projection.description).toContain('Both previous and target');
  expect(JSON.stringify(packed)).not.toContain('$ref');
  const dep = packed.allOf[0].patternProperties['^(previous|target)$'];
  expect(projection.description).toContain('All fields required');
  expect(dep).not.toHaveProperty('required');
  expect(dep.additionalProperties).toBe(false);
  expect(dep.minProperties).toBe(11);
  const required = Object.keys(dependency);
  expect(Object.keys(dep.properties).sort()).toEqual([...required].sort());
  expect(dep.minProperties).toEqual(required.length);
  delete dep.minProperties;
  dep.required = required;
  for (const field of ['metric', 'representation']) {
    expect(Object.keys(dep.properties[field])).toEqual(['enum']);
    expect(dep.properties[field].enum.every((value: unknown) => typeof value === 'string')).toBe(
      true,
    );
    dep.properties[field].type = 'string';
  }
  expect(packed).toEqual({
    type: 'object',
    properties: { previous: { type: 'object' }, target: { type: 'object' } },
    required: ['previous', 'target'],
    additionalProperties: false,
    allOf: [
      { patternProperties: { '^(previous|target)$': frozen.parameters.properties.previous } },
    ],
  });
  expect(frozen.parameters.properties.previous).toEqual(frozen.parameters.properties.target);
});
