import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { MemoryUpdateSchema } from '../packages/contracts/src/context-runtime.js';
import { ProcedureDefinitionSchema } from '../packages/contracts/src/procedures.js';
import { ExperienceActionSchema } from '../packages/contracts/src/runtime-learning.js';
import { codingSchemas } from '../packages/kernel/src/coding-chat-schemas.js';
import { identicalReads } from '../packages/kernel/src/coding-chat-reads.js';
import { receiptTools } from '../packages/kernel/src/coding-chat-receipts.js';
import { userToolContextSchema } from '../packages/kernel/src/user-context.js';
import { nativeToolSchemas } from '../packages/kernel/src/tool-registry.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const original = (type: z.ZodType) =>
  JSON.parse(canonicalJson(JSON.parse(JSON.stringify(z.toJSONSchema(type)))));
const fields = [
  ['availableMemoryUpdateSchema', MemoryUpdateSchema, 4, 11],
  ['availableProcedureProposalSchema', ProcedureDefinitionSchema, 1, 2],
] as const;

it('only removes types implied by string literals in standard Chat declarations', () => {
  for (const [field, type] of [
    ...fields,
    ['availableExperienceActionSchema', ExperienceActionSchema] as const,
  ]) {
    const source = original(type);
    const data = { [field]: source, messages: [{ text: JSON.stringify(source) }], custom: source };
    const before = JSON.stringify(data);
    const compact = codingSchemas(data, true);
    expect(JSON.stringify(data)).toBe(before);
    expect(compact.messages).toBe(data.messages);
    expect(compact.custom).toBe(source);
    const { $defs, ...body } = JSON.parse(JSON.stringify(compact[field]));
    const restored = JSON.parse(JSON.stringify(body), (_k, v) =>
      v?.$ref ? $defs[v.$ref.split('/').at(-1)] : v,
    );
    let count = 0;
    function recover(v: any, original: any) {
      if (!v || typeof v !== 'object') return;
      if (original.type === 'string' && !('type' in v)) {
        const options = 'const' in v ? [v.const] : v.enum;
        expect(
          Array.isArray(options) &&
            options.length > 0 &&
            options.every((x: unknown) => typeof x === 'string'),
        ).toBe(true);
        v.type = 'string';
        count++;
      }
      for (const k of Object.keys(v)) recover(v[k], original[k]);
    }
    recover(restored, source);
    expect(count).toBeGreaterThan(0);
    expect(restored).toStrictEqual(source);
    for (const item of [
      { ...source, title: 'custom' },
      { ...source, examples: [{ type: 'string', enum: ['a'] }] },
      { ...source, oneOf: [{ type: 'string', enum: [0, 'A'] }] },
      { ...source, $id: 'ext' },
    ]) {
      expect(codingSchemas({ [field]: item }, true)[field]).toBe(item);
    }
  }
});

for (const [field, type, definitions, references] of fields) {
  it(
    'restores the original ' + field + ' exactly, without changing other schemas or user data',
    () => {
      const value = original(type);
      const input = {
        [field]: value,
        messages: [{ text: JSON.stringify(value) }],
        customSchema: value,
      };
      const serialized = JSON.stringify(input);
      const result = codingSchemas(input);
      expect(JSON.stringify(input)).toBe(serialized);
      expect(JSON.stringify(result).length).toBeLessThan(serialized.length);
      expect(result.messages).toEqual(input.messages);
      expect(result.customSchema).toEqual(input.customSchema);
      const { $defs, ...schema } = JSON.parse(JSON.stringify(result[field]));
      expect(Object.keys($defs)).toHaveLength(definitions);
      expect(JSON.stringify($defs)).not.toContain('"$ref"');
      let replaced = 0;
      const expanded = JSON.parse(JSON.stringify(schema), (_key, v) => {
        if (!v?.$ref) return v;
        expect(Object.keys(v)).toEqual(['$ref']);
        expect(v.$ref).toMatch(/^#\/\$defs\/[A-Za-z0-9]+$/);
        replaced++;
        return $defs[v.$ref.split('/').at(-1)];
      });
      expect(replaced).toBe(references);
      expect(JSON.stringify(expanded)).toBe(JSON.stringify(value));
      for (const mod of [
        { $id: 'local' },
        { $schema: 'v5' },
        { $defs: {} },
        { $ref: '#' },
        { unknown: true },
        { properties: { ...value.properties, conditions: { type: 'boolean' } } },
      ]) {
        const changed = { ...value, ...mod };
        expect(codingSchemas({ [field]: changed })[field]).toBe(changed);
      }
    },
  );
}

for (const run of [false, true]) {
  it('only advertises resolvable receipt numbers on real edit declarations, run=' + run, () => {
    const grants = ['workspace.read', 'workspace.edit', ...(run ? ['workspace.run'] : [])];
    const tools = nativeToolSchemas(grants, undefined, userToolContextSchema(grants));
    const original = JSON.stringify(tools);
    const projected = receiptTools(tools)!;
    expect(JSON.stringify(tools)).toBe(original);
    const { expectedRevisionHash, edits } = JSON.parse(
      JSON.stringify(projected.find((t) => t.name === 'workspace.edit')!.parameters),
    ).properties;
    const hashes = [
      expectedRevisionHash,
      ...edits.items.oneOf
        .map((v: { properties: { expectedHash: unknown } }) => v.properties.expectedHash)
        .filter((v: { type: string }) => v.type !== 'null'),
    ];
    expect(hashes.length).toBeGreaterThan(1);
    for (const [i, h] of hashes.entries()) {
      const re = new RegExp(h.pattern);
      expect(re.test(sha('A'))).toBe(true);
      for (const v of ['@0', '@15', '@999999']) expect(re.test(v)).toBe(!run || i > 0);
      for (const v of ['@01', '@000', '@1000000', '@-1', '@+1', '@', sha('A') + '0'])
        expect(re.test(v)).toBe(false);
    }
  });
}

const path = 'lib/module.ts';
const args = { path, offsetBytes: 0, maxBytes: 4096 };
function read(id: string, revision = 'current', patch: Record<string, unknown> = {}) {
  const text = 'export const title="测试";\n';
  const binding = {
    workspaceId: 'w',
    revisionHash: sha(revision),
    snapshotId: 's',
    manifestHash: sha('manifest'),
    status: 'OK',
  };
  const content = JSON.stringify({
    ...binding,
    truncated: false,
    nextCursor: null,
    nextOffsetBytes: null,
    payload: { kind: 'read', text, bytesRead: Buffer.byteLength(text), offsetBytes: 0, path },
    ...patch,
  });
  return {
    ...binding,
    name: 'workspace.read',
    requestId: id,
    authority: 'untrusted-source-evidence',
    recalled: false,
    inputVersion: 2,
    contractVersion: 1,
    authorizationVersion: 4,
    resultRevisionHash: binding.revisionHash,
    receiptArtifactHash: sha('receipt:' + id),
    resultArtifactHash: sha(content),
    content,
  };
}

it('points subsequent complete reads directly to the first literal result, never a chain', () => {
  const see = identicalReads();
  expect(see(read('a'), 5, args)).toBeUndefined();
  for (const [i, id] of ['b', 'c', 'd'].entries()) {
    const output = see(read(id), 6 + i, { ...args, maxBytes: 8192 });
    expect(JSON.parse(output!)).toEqual({ status: 'OK', sameAs: 'projectToolObservations[5]' });
  }
  expect(see(read('e', 'after'), 9, args)).toBeUndefined();
  expect(see(read('f', 'after'), 10, args)).toContain('[9]');
});
it('requires a verified full page, matching scope, distinct result identity and matching arguments', () => {
  const see = identicalReads();
  see(read('a'), 5, args);
  for (const test of [
    { recalled: true },
    { contentReference: 'old' },
    { name: 'project.read' },
    { authorizationVersion: 5 },
    { inputVersion: 3 },
    { contractVersion: 2 },
    { workspaceId: 'v' },
    { manifestHash: sha('other') },
    { snapshotId: 'other' },
    { authority: 'changed' },
    { resultRevisionHash: sha('old') },
    { requestId: 'a' },
    { content: '{}' },
  ]) {
    expect(see({ ...read('b'), ...test }, 6, args)).toBeUndefined();
  }
  expect(see(read('b'), 4, args)).toBeUndefined();
  for (const a of [
    { ...args, path: 'lib/other.ts' },
    { ...args, offsetBytes: 1 },
    { ...args, maxBytes: 1 },
    {},
  ]) {
    expect(see(read('b'), 6, a)).toBeUndefined();
    const other = identicalReads();
    other(read('a'), 5, a);
    expect(other(read('b'), 6, args)).toBeUndefined();
  }
  for (const patch of [
    { truncated: true },
    { nextOffsetBytes: 12 },
    { nextCursor: 'p' },
    { payload: { ...args, text: '汉', bytesRead: 1, kind: 'read' } },
  ]) {
    const invalid = identicalReads();
    for (const i of [1, 2])
      expect(invalid(read(String(i), 'current', patch), i, args)).toBeUndefined();
  }
});
