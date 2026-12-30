import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson } from '../../contracts/src/index.js';
import type { NativeToolDeclaration } from '../../providers/src/native-conversation.js';
import { record } from './coding-chat-packets.js';
import { logicalNativeToolName, nativeToolSchemas } from './tool-registry.js';

// Only the complete six-operation Chat declaration, with both kinds of
// receipt pins, can enter this projection. Pin both directions independently
// of key order and the registry version used to reopen an earlier request.
const inline = '5ed1a5dc2993abc53e2be426261d1b891bbe37a8c50ab87086bf6e67c3c23e31';
const shared = '689c380f9a683e314a486a420f82a80b37b530753eb3feea2b83afd710011b13';
const compact = '03eb09106063392d0175167494ee52ce2f17384ef1562c952f13bc1b7bb5924b';
const bounded = '858be66ab74d059afec112706c5c5640bc64543a51e352173396dc7db11daf21';

// A standalone recall cannot resolve pins from a retired exchange. These
// are the distinct six-operation declarations with full hashes throughout.
const full = '3537362d14f09f8aa403172976eabb6bb2a70f284a29e9e8d3c2502d1d6a89af';
const boundedFull = '4c742ceeaeb2b99651c921f33a0e9c87c3a2aafd45c2bdcd2b5646c320cc4ed9';

type Branch = {
  type?: string;
  properties: {
    op: { type?: string; const: string };
    path: object;
    expectedHash: { type: string; pattern?: string };
    content?: { maxLength?: number; description?: string };
    hunks?: { description: string };
  };
  required?: string[];
};
type Layout = {
  properties: {
    edits: {
      items: {
        oneOf: Branch[];
        properties?: {
          op: object;
          path: object;
          expectedHash: { oneOf: { type: string }[] } | { type: string[]; pattern: string };
          content?: { maxLength?: number };
        };
        required?: string[];
        type?: string;
      };
    };
  };
};

function matches(value: unknown, digest: string) {
  try {
    return createHash('sha256').update(canonicalJson(value)).digest('hex') === digest;
  } catch {
    return false;
  }
}

// Keep both the read-only source and the working copy explicit. Only
// shorten these exact registry descriptions, never a custom declaration.
const summaries = new Map<string, readonly [string, string]>([
  [
    'project.list',
    ['List the imported read-only project snapshot.', 'List imported read-only snapshot.'],
  ],
  ['project.read', ['Read a file from the imported project snapshot.', 'Read frozen snapshot.']],
  ['project.search', ['Search the imported project snapshot.', 'Search project snapshot.']],
  ['workspace.list', ['List the working copy manifest.', 'List working copy manifest.']],
  ['workspace.read', ['Read a file from the working copy.', 'Read working copy file.']],
  ['workspace.search', ['Search the working copy.', 'Search working copy.']],
] as const);

// Pin the whole declaration, including the description. A custom schema,
// a narrower target or a coordination grant must remain exactly as issued.
const assessment = '6ab74e1732d4857ec59e730c75733515886c8b5d1085c91b624947d0a03a452e';

function assessmentTool(tool: NativeToolDeclaration) {
  if (!matches(tool, assessment)) return tool;
  const parameters = structuredClone(tool.parameters) as {
    properties: {
      previous: {
        properties: { metric: { type?: string }; representation: { type?: string } };
        additionalProperties: boolean;
        required?: string[];
        minProperties?: number;
      };
    };
  };
  // Both pinned enums contain only strings, so each value still has the
  // same type even when the surrounding object has additional constraints.
  const dependency = parameters.properties.previous;
  const fields = dependency.properties;
  delete fields.metric.type;
  delete fields.representation.type;
  // This pinned inner object admits exactly eleven names, all required.
  // A lower bound of eleven on that closed set requires the exact same
  // keys. Keep all eleven properties, the two outer names and their types.
  const keys = Object.keys(fields);
  if (
    dependency.additionalProperties !== false ||
    keys.length !== 11 ||
    !keys.every((key) => dependency.required?.includes(key))
  )
    return tool;
  dependency.minProperties = keys.length;
  delete dependency.required;
  // Keep the two required, typed arguments and the closed root. Apply the
  // identical dependency constraints separately to both names.
  return {
    ...tool,
    description:
      'Assess object and record evidence. Both previous and target follow patternProperties. All fields required.',
    parameters: {
      ...parameters,
      properties: { previous: { type: 'object' }, target: { type: 'object' } },
      allOf: [{ patternProperties: { '^(previous|target)$': parameters.properties.previous } }],
    },
  };
}

// These are the standard direct tools only. A different grant, a custom
// description, or even one changed parameter keeps its original declaration.
const direct = new Map<string, readonly [string, string]>([
  [
    'agent.delegate',
    [
      'e0bb5d8ce286d3344b433a6a6658c496c24860415cd546a09225e7c9d306e225',
      'Reserve task budget for one read-only subagent. No delegation, writes, approvals or final decisions. Unverified output.',
    ],
  ],
  [
    'objects.list',
    [
      '389e291ee66b3d65e59e26599cf7c79bf0eefb5492cd7a9816f3e9ccfa973b2e',
      'List task object metadata.',
    ],
  ],
  [
    'objects.read',
    ['6af309a6f1833f2ac84eba71d4688d542ead00291f5750b7fdc3e1c81df146aa', 'Read task object.'],
  ],
  [
    'procedures.read',
    [
      'c7f631f22db6c46d07eef581051cc404e616b534d1ade8fb94f0605b7ab6ebb1',
      'Read available procedure templates.',
    ],
  ],
  [
    'tools.discover',
    ['96a2ad4cd5ac7d721c66534489e8d327e4021a4bb94241421ab568bad8e2e884', 'List allowed tools.'],
  ],
]);

function directTool(tool: NativeToolDeclaration) {
  const summary = direct.get(tool.name);
  if (!summary || !matches(tool, summary[0])) return tool;
  const description = summary[1];
  if (tool.name !== 'objects.read' && tool.name !== 'objects.list') return { ...tool, description };
  const parameters = structuredClone(tool.parameters) as { properties: Record<string, unknown> };
  // The allowed alphabet is ASCII. Counting characters inside the anchored
  // expression applies the same inclusive bounds as the separate keywords.
  parameters.properties[tool.name === 'objects.read' ? 'objectId' : 'afterObjectId'] = {
    type: 'string',
    pattern: '^[A-Za-z0-9._:@-]{1,128}$',
  };
  return { ...tool, parameters, description };
}

export function codingChatTool(tool: NativeToolDeclaration) {
  if (tool.name === 'workspace.edit') return chatEditTool(tool);
  if (tool.name === 'objects.assess') return assessmentTool(tool);
  const pair = summaries.get(tool.name);
  return pair && tool.description === pair[0]
    ? { ...tool, description: pair[1] }
    : directTool(tool);
}

// Project the already selected recall page only. Never run receiptTools
// here or alter the exact menu, tool order or any custom declaration.
export function recallTools(tools: unknown) {
  if (
    !Array.isArray(tools) ||
    !tools.every(
      (t) =>
        record(t) &&
        typeof t.name === 'string' &&
        t.type === 'function' &&
        t.strict === false &&
        typeof t.description === 'string' &&
        record(t.parameters) &&
        Object.keys(t).length === 5,
    )
  )
    return tools;
  const names = tools.map((t) => t.name as string);
  const offered = new Set(names);
  if (
    offered.size !== tools.length ||
    !offered.has('horae_recall') ||
    !offered.has('workspace_read') ||
    !offered.has('workspace_edit') ||
    offered.has('workspace_run')
  )
    return tools;
  const known = new Map(
    nativeToolSchemas(names.map(logicalNativeToolName)).map((t) => [t.name, t]),
  );
  const edit = tools.find((t) => t.name === 'workspace_edit')!;
  if (
    !matches(edit.parameters, full) ||
    edit.description !== known.get('workspace.edit')?.description
  )
    return tools;
  return tools.map((t) => {
    const original = known.get(logicalNativeToolName(t.name));
    if (
      !original ||
      original.description !== t.description ||
      !isDeepStrictEqual(original.parameters, t.parameters)
    )
      return t;
    const compact =
      original.name === 'workspace.edit'
        ? projectEdit(original, full, boundedFull)
        : codingChatTool(original);
    if (compact === original) return t;
    return { ...t, description: compact.description, parameters: compact.parameters };
  });
}

export function chatEditTool(tool: NativeToolDeclaration) {
  return projectEdit(tool, inline, bounded);
}

// The parent types path, op and content. Each closed oneOf branch still
// lists its allowed fields and requires operation-specific arguments.
// A literal op already implies string. Append retains its minimum length.
function projectEdit(tool: NativeToolDeclaration, source: string, expected: string) {
  if (tool.name !== 'workspace.edit' || !matches(tool.parameters, source)) return tool;
  const parameters = structuredClone(tool.parameters) as Layout;
  const { edits } = parameters.properties;
  const { oneOf } = edits.items;
  const { path, expectedHash, content } = oneOf[1]!.properties;
  const required = ['op', 'path', 'expectedHash'];
  edits.items = {
    type: 'object',
    properties: {
      op: { type: 'string' },
      path,
      expectedHash: { type: ['string', 'null'], pattern: expectedHash.pattern! },
      content: content!,
    },
    required,
    oneOf,
  };
  for (const row of oneOf) {
    delete row.type;
    const { op } = row.properties;
    delete op.type;
    row.properties.path = {};
    if (op.const === 'create' || op.const === 'write') row.properties.content = {};
    if (op.const === 'append') {
      delete row.properties.content!.maxLength;
      row.properties.content!.description = 'Append at EOF. Include line breaks explicitly.';
    }
    if (op.const === 'patch')
      row.properties.hunks!.description =
        'One patch per file. Disjoint hunks apply together. Uniquely match each oldText in the original.';
    if (row.properties.expectedHash.type === 'string')
      row.properties.expectedHash = { type: 'string' };
    row.required = row.required!.slice(required.length);
    if (!row.required.length) delete row.required;
  }
  if (!matches(parameters, expected)) return tool;
  const description =
    tool.description === 'One edit per path per call.'
      ? 'Distinct paths. Start each edit with op, path and expectedHash.'
      : tool.description;
  return { ...tool, description, parameters };
}

export function expandedChatEdit(parameters: unknown) {
  if (!record(parameters) || !record(parameters.properties)) return parameters;
  const edits = parameters.properties.edits;
  if (!record(edits) || !record(edits.items) || !('properties' in edits.items)) return parameters;
  // Old shared declarations kept content inside their branches. Never
  // infer the version solely from a field name or accept a hybrid layout.
  const current = record(edits.items.properties) && 'content' in edits.items.properties;
  const literal = matches(parameters, boundedFull);
  if (!literal && !matches(parameters, current ? compact : shared) && !matches(parameters, bounded))
    return;
  const expanded = structuredClone(parameters) as Layout;
  const { items } = expanded.properties.edits;
  const { path, expectedHash, content } = items.properties!;
  const shorter = 'pattern' in expectedHash;
  const pin = shorter ? { type: 'string', pattern: expectedHash.pattern } : expectedHash.oneOf[1]!;
  for (const row of items.oneOf) {
    if (current) {
      row.type = 'object';
      const { op } = row.properties;
      op.type = 'string';
      if (op.const === 'create' || op.const === 'write') row.properties.content = content!;
      if (shorter && op.const === 'append') {
        row.properties.content!.maxLength = content!.maxLength!;
        row.properties.content!.description =
          'Text to add at EOF of an existing file. Include any needed line breaks explicitly.';
      }
      if (shorter && op.const === 'patch')
        row.properties.hunks!.description =
          'Use one patch per file. Each oldText must uniquely match the same original file. Hunks cannot overlap. All changes are applied together.';
    }
    row.properties.path = path;
    if (row.properties.expectedHash.type === 'string') row.properties.expectedHash = pin;
    row.required = [...items.required!, ...(row.required ?? [])];
  }
  expanded.properties.edits.items = { oneOf: items.oneOf };
  if (matches(expanded, literal ? full : inline)) return expanded;
}
