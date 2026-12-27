import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import type { NativeToolDeclaration } from '../../providers/src/native-conversation.js';
import { record } from './coding-chat-packets.js';

// Only the complete six-operation Chat declaration, with both kinds of
// receipt pins, can enter this projection. Pin both directions independently
// of key order and the registry version used to reopen an earlier request.
const inline = '5ed1a5dc2993abc53e2be426261d1b891bbe37a8c50ab87086bf6e67c3c23e31';
const shared = '689c380f9a683e314a486a420f82a80b37b530753eb3feea2b83afd710011b13';

type Branch = {
  properties: { path: object; expectedHash: { type: string } };
  required?: string[];
};
type Layout = {
  properties: {
    edits: {
      items: {
        oneOf: Branch[];
        properties?: { op: object; path: object; expectedHash: { oneOf: { type: string }[] } };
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

// oneOf still closes each operation and types each of its properties.
// The containing object requires all three common fields. Its hash union
// intersects the branch type, so only create permits null.
export function chatEditTool(tool: NativeToolDeclaration) {
  if (tool.name !== 'workspace.edit' || !matches(tool.parameters, inline)) return tool;
  const parameters = structuredClone(tool.parameters) as Layout;
  const { edits } = parameters.properties;
  const { oneOf } = edits.items;
  const { path, expectedHash } = oneOf[1]!.properties;
  const required = ['op', 'path', 'expectedHash'];
  edits.items = {
    type: 'object',
    properties: {
      op: { type: 'string' },
      path,
      expectedHash: { oneOf: [{ type: 'null' }, expectedHash] },
    },
    required,
    oneOf,
  };
  for (const row of oneOf) {
    row.properties.path = { type: 'string' };
    if (row.properties.expectedHash.type === 'string')
      row.properties.expectedHash = { type: 'string' };
    row.required = row.required!.slice(required.length);
    if (!row.required.length) delete row.required;
  }
  if (!matches(parameters, shared)) return tool;
  const description =
    tool.description === 'One edit per path per call.'
      ? 'Batch independent paths. One edit per path per call, each with op, path and expectedHash.'
      : tool.description;
  return { ...tool, description, parameters };
}

export function expandedChatEdit(parameters: unknown) {
  if (!record(parameters) || !record(parameters.properties)) return parameters;
  const edits = parameters.properties.edits;
  if (!record(edits) || !record(edits.items) || !('properties' in edits.items)) return parameters;
  if (!matches(parameters, shared)) return;
  const expanded = structuredClone(parameters) as Layout;
  const { items } = expanded.properties.edits;
  const { path, expectedHash } = items.properties!;
  for (const row of items.oneOf) {
    row.properties.path = path;
    if (row.properties.expectedHash.type === 'string')
      row.properties.expectedHash = expectedHash.oneOf[1]!;
    row.required = [...items.required!, ...(row.required ?? [])];
  }
  expanded.properties.edits.items = { oneOf: items.oneOf };
  if (matches(expanded, inline)) return expanded;
}
