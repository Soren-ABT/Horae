import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { CAPABILITY_IDS, findCapability } from '../packages/contracts/src/capabilities.js';
import { userToolContextSchema } from '../packages/kernel/src/user-context.js';
import { nativeTurnProtocol } from '../packages/kernel/src/native-reply-instructions.js';
import { permitsIssuedEdit } from '../packages/kernel/src/native-tool-proposal.js';
import { WorkspaceToolCallSchema } from '../packages/contracts/src/workspace.js';
import {
  MODEL_TOOL_NAMES as TOOL_NAMES,
  TOOL_NAMES as DESKTOP_TOOL_NAMES,
  nativeToolSchemas,
  resolveNativeCall,
  toolDefinition,
  toolDefinitions,
  toolNamesFromEnvelope,
  toolProjectionDigest,
  toolSchemaHash,
} from '../packages/kernel/src/tool-registry.js';

/**
 * H-01 counter-examples, at the layer where they are decidable:
 *
 * - one declaration per granted tool, with the tool's own argument schema;
 * - an unknown name stays unknown instead of collapsing into "invalid request";
 * - editing what the model is shown changes the manifest hash;
 * - the envelope projection and the native projection cannot drift apart.
 */

const sha = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

describe('tool registry', () => {
  it('keeps backend-only delegation out of the existing desktop catalog without hiding it from model tools', () => {
    expect(DESKTOP_TOOL_NAMES).not.toContain('agent.delegate');
    expect(TOOL_NAMES).toContain('agent.delegate');
    expect(nativeToolSchemas(['agent.delegate'])[0]?.name).toBe('agent.delegate');
  });
  it('derives every executable tool from one call schema and the capability catalog', () => {
    expect(TOOL_NAMES.length).toBeGreaterThanOrEqual(24);
    for (const name of TOOL_NAMES) {
      const definition = toolDefinition(name)!;
      expect(definition.description.length).toBeGreaterThan(0);
      // Most tools take an object; a few take a union of argument shapes.
      expect(Object.keys(definition.parameters)).toEqual(
        expect.arrayContaining([expect.stringMatching(/^(type|oneOf)$/)]),
      );
      expect(findCapability(name)).toBeDefined();
      expect(['read', 'write', 'exclusive']).toContain(definition.concurrency);
      expect(definition.timeoutMs).toBeGreaterThan(0);
    }
  });

  it('keeps the arguments schema free of the name envelope', () => {
    const read = toolDefinition('workspace.read')!;
    const properties = (read.parameters as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(properties)).toContain('path');
    expect(Object.keys(properties)).not.toContain('name');
  });

  it('lists one declaration per granted tool, sorted, and drops unknown names', () => {
    const schemas = nativeToolSchemas(['workspace.read', 'workspace.list', 'workspace.read']);
    expect(schemas.map((schema) => schema.name)).toEqual(['workspace.list', 'workspace.read']);
    expect(nativeToolSchemas(['not.a.tool'])).toEqual([]);
    // Descriptions and parameters are the ones the model will compare against.
    expect(schemas[0]).toMatchObject({
      name: 'workspace.list',
      description: toolDefinition('workspace.list')!.description,
      parameters: toolDefinition('workspace.list')!.parameters,
    });
    // The provider list never leaks the kernel-only metadata.
    expect(Object.keys(schemas[0]!)).toEqual(['name', 'description', 'parameters']);
  });

  it('resolves a declared tool, and keeps the three refusals apart', () => {
    const advertised = ['workspace.read', 'workspace.list'];
    const call = resolveNativeCall(
      'workspace.read',
      { path: 'README.md', offsetBytes: 0, maxBytes: 4096 },
      advertised,
    );
    expect(call).toMatchObject({ kind: 'call', call: { name: 'workspace.read' } });

    expect(resolveNativeCall('not.a.tool', {}, advertised)).toEqual({
      kind: 'unknown',
      name: 'not.a.tool',
    });
    expect(resolveNativeCall('workspace.edit', {}, advertised)).toEqual({
      kind: 'not-advertised',
      name: 'workspace.edit',
    });
    const invalid = resolveNativeCall('workspace.read', { path: 42 }, advertised);
    expect(invalid.kind).toBe('invalid');
    expect(invalid.kind === 'invalid' ? invalid.reason : '').toContain('path');
  });

  it('reports both colliding edit indices without echoing untrusted filenames', () => {
    const edit = {
      op: 'append',
      path: 'Src/Private.ts',
      expectedHash: 'a'.repeat(64),
      content: 'x',
    };
    const args = {
      expectedRevisionHash: 'b'.repeat(64),
      edits: [{ ...edit, path: 'other.ts' }, edit, { ...edit, path: 'src/private.TS' }],
    };
    const result = resolveNativeCall('workspace_edit', args, ['workspace.edit']);
    expect(result).toMatchObject({
      kind: 'invalid',
      reason: expect.stringMatching(/edits\.2\.path.*edits\[1\]/),
    });
    expect(JSON.stringify(result)).not.toMatch(/private/i);
    expect(resolveNativeCall('workspace_edit', args, []).kind).toBe('not-advertised');
  });
  it('advertises versioned append on both routes and rejects missing hashes', () => {
    const name = 'workspace.edit';
    const advertised = [name];
    const edit = { op: 'append', path: 'draft.tex', expectedHash: 'a'.repeat(64), content: '尾' };
    const args = { expectedRevisionHash: 'b'.repeat(64), edits: [edit] };
    const envelope = userToolContextSchema(advertised)!;
    const schema = nativeToolSchemas(advertised)[0]!.parameters;
    expect(envelope).toMatchObject({ oneOf: [{ properties: { arguments: schema } }] });
    expect(JSON.stringify(schema)).toContain('"const":"append"');
    expect(resolveNativeCall('workspace_edit', args, advertised)).toEqual({
      kind: 'call',
      call: { name, arguments: args },
    });
    for (const invalid of [
      { edits: [edit] },
      { ...args, edits: [{ ...edit, expectedHash: null }] },
      { ...args, edits: [{ ...edit, content: '' }] },
    ]) {
      expect(resolveNativeCall('workspace_edit', invalid, advertised).kind).toBe('invalid');
    }
    expect(resolveNativeCall('workspace_edit', args, ['workspace.read']).kind).toBe(
      'not-advertised',
    );
  });

  it('does not upgrade frozen pre-append envelopes or let one replay affect another turn', () => {
    const name = 'workspace.edit';
    const current = userToolContextSchema([name])!;
    const legacy = structuredClone(current);
    const [entry] = legacy.oneOf as [{ properties: { arguments: Record<string, unknown> } }];
    const parameters = entry.properties.arguments;
    const edits = (parameters.properties as { edits: { items: { oneOf: unknown[] } } }).edits;
    edits.items.oneOf = edits.items.oneOf.filter(
      (item) => !/"const":"(append|patch)"/.test(JSON.stringify(item)),
    );
    const old = nativeTurnProtocol({ availableToolCallSchema: legacy }, true);
    expect(old.tools?.[0]?.parameters).toEqual(parameters);
    const fresh = nativeTurnProtocol({ availableToolCallSchema: current }, true);
    expect(JSON.stringify(fresh.tools)).toContain('"const":"append"');
    const edit = { path: 'draft.tex', expectedHash: 'a'.repeat(64), content: 'x' };
    const call = (op: string) =>
      WorkspaceToolCallSchema.parse({
        name,
        arguments: { expectedRevisionHash: 'b'.repeat(64), edits: [{ ...edit, op }] },
      });
    for (const kind of ['TASK', 'CLUSTER', 'SCOPED_REASONING']) {
      const prompt = (envelope: unknown) =>
        'BEGIN_' +
        kind +
        '_PACKET\n' +
        JSON.stringify({ availableToolCallSchema: envelope, messages: [current] }) +
        '\nEND_' +
        kind +
        '_PACKET';
      expect(permitsIssuedEdit(call('write'), prompt(legacy))).toBe(true);
      expect(permitsIssuedEdit(call('append'), prompt(legacy))).toBe(false);
      expect(permitsIssuedEdit(call('append'), prompt(current))).toBe(true);
    }
    expect(permitsIssuedEdit(call('append'))).toBe(false);
  });

  it('offers atomic patches only on packets issued with the patch schema', () => {
    const name = 'workspace.edit';
    const current = userToolContextSchema([name])!;
    const old = structuredClone(current);
    const [entry] = old.oneOf as [{ properties: { arguments: Record<string, unknown> } }];
    const parameters = entry.properties.arguments;
    const edits = (parameters.properties as { edits: { items: { oneOf: unknown[] } } }).edits;
    edits.items.oneOf = edits.items.oneOf.filter(
      (item) => !JSON.stringify(item).includes('"patch"'),
    );
    expect(
      nativeTurnProtocol({ availableToolCallSchema: old }, true).tools?.[0]?.parameters,
    ).toEqual(parameters);
    const args = {
      expectedRevisionHash: 'b'.repeat(64),
      edits: [
        {
          op: 'patch',
          path: 'draft.tex',
          expectedHash: 'a'.repeat(64),
          hunks: [
            { oldText: 'A', newText: 'B' },
            { oldText: 'B', newText: 'A' },
          ],
        },
      ],
    };
    const call = WorkspaceToolCallSchema.parse({ name, arguments: args });
    expect(resolveNativeCall('workspace_edit', args, [name])).toEqual({ kind: 'call', call });
    expect(permitsIssuedEdit(call)).toBe(false);
    for (const kind of ['TASK', 'CLUSTER', 'SCOPED_REASONING']) {
      const prompt = (availableToolCallSchema: unknown) =>
        'BEGIN_' +
        kind +
        '_PACKET\n' +
        JSON.stringify({ availableToolCallSchema, messages: [current] }) +
        '\nEND_' +
        kind +
        '_PACKET';
      expect(permitsIssuedEdit(call, prompt(old))).toBe(false);
      expect(permitsIssuedEdit(call, prompt(current))).toBe(true);
    }
  });

  it('changes the manifest hash when what the model sees changes', () => {
    const base = toolDefinitions(['workspace.read']);
    const digest = toolProjectionDigest(base);
    expect(toolSchemaHash(['workspace.read'])).toBe(digest);
    // Any of these edits is a schema change; each must invalidate the old hash.
    expect(toolProjectionDigest([{ ...base[0]!, description: 'Read something else.' }])).not.toBe(
      digest,
    );
    expect(
      toolProjectionDigest([{ ...base[0]!, parameters: { type: 'object', properties: {} } }]),
    ).not.toBe(digest);
    expect(toolProjectionDigest([{ ...base[0]!, timeoutMs: base[0]!.timeoutMs + 1 }])).not.toBe(
      digest,
    );
    // A hash of the names alone would miss all three; guard against that shortcut.
    expect(sha({ names: ['workspace.read'] })).not.toBe(digest);
  });

  it('agrees with the legacy envelope about which tools are advertised', () => {
    const granted = ['project.list', 'workspace.read', 'workspace.edit', 'knowledge.search'];
    expect(toolNamesFromEnvelope(userToolContextSchema(granted))).toEqual([...granted].sort());
    expect(nativeToolSchemas(granted).map((schema) => schema.name)).toEqual([...granted].sort());
    expect(toolNamesFromEnvelope(null)).toEqual([]);
  });

  it('describes only capabilities the catalog knows', () => {
    // Every manifest tool name is executable and therefore describable.
    for (const name of TOOL_NAMES) expect(CAPABILITY_IDS).toContain(name);
  });
});
