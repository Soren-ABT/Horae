import { z } from 'zod';
import { canonicalJson } from '../../contracts/src/index.js';
import { MemoryUpdateSchema } from '../../contracts/src/context-runtime.js';
import { ProcedureDefinitionSchema } from '../../contracts/src/procedures.js';
import { ExperienceActionSchema } from '../../contracts/src/runtime-learning.js';
import { codingLearningSchemas, initialLearningGuidance } from './coding-chat-learning.js';
import { completeProposalTypes, proposalItemTypes } from './coding-proposal-types.js';
import {
  MemoryApplicationInputSchema,
  MemoryFeedbackInputSchema,
} from '../../contracts/src/memory-learning.js';
import { isDeepStrictEqual } from 'node:util';
import { memoryPolicy } from './context-memory-policy.js';

type Row = Record<string, unknown>;
const record = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);

// Only known, standalone host declarations use local JSON Schema references.
// Never search arbitrary packet data for schema-like objects.
const memory = {
  dateTime: ['details.validFrom', 'details.validUntil'],
  pairs: ['conditions', 'details.bindings.[].conditions'],
  list16: ['details.aliases', 'details.concepts', 'details.cues'],
  list8: ['details.failureSignals', 'details.recoveryHints', 'details.subgoals', 'recheckWhen'],
};
const procedure = { pairs: ['conditions', 'exclusions'] };

function field(root: Row, path: string) {
  let node: unknown = root;
  const parts = path.split('.');
  const key = parts.pop()!;
  for (const name of parts) {
    if (!record(node)) return;
    if (name === '[]') node = node.items;
    else if (record(node.properties)) node = node.properties[name];
    else return;
  }
  if (!record(node) || !record(node.properties)) return;
  const value = node.properties[key];
  if (record(value)) return { parent: node.properties, key, value };
}

// A string const or an enumeration consisting solely of strings already
// rejects every non-string. Visit schema positions only. Default values,
// annotations and literal examples are data even when they resemble schemas.
function implicitStrings(node: unknown) {
  if (!record(node)) return;
  if (
    node.type === 'string' &&
    (typeof node.const === 'string' ||
      (Array.isArray(node.enum) &&
        node.enum.length &&
        node.enum.every((x) => typeof x === 'string')))
  )
    delete node.type;
  for (const map of [node.properties, node.$defs])
    if (record(map)) for (const item of Object.values(map)) implicitStrings(item);
  for (const branches of [node.anyOf, node.oneOf, node.allOf])
    if (Array.isArray(branches)) for (const item of branches) implicitStrings(item);
  implicitStrings(node.items);
  implicitStrings(node.additionalProperties);
}

// Generate once from the actual validators. A different declaration, schema
// dialect, nested scope, existing reference or diverging pair is left inline.
function projection(type: z.ZodType, groups: Record<string, string[]>) {
  const original = canonicalJson(JSON.parse(JSON.stringify(z.toJSONSchema(type))));
  const { $schema, ...root } = JSON.parse(original);
  if (
    $schema !== 'https://json-schema.org/draft/2020-12/schema' ||
    /"\$[^"]*":/.test(JSON.stringify(root))
  )
    return;
  const definitions: Row = {};
  for (const [name, paths] of Object.entries(groups)) {
    for (const path of paths) {
      const item = field(root, path);
      if (!item) return;
      definitions[name] ??= item.value;
      if (JSON.stringify(item.value) !== JSON.stringify(definitions[name])) return;
      item.parent[item.key] = { $ref: '#/$defs/' + name };
    }
  }
  const packed = {
    $schema,
    ...root,
    ...(Object.keys(definitions).length && { $defs: definitions }),
  };
  const chat = structuredClone(packed);
  implicitStrings(chat);
  if (Buffer.byteLength(JSON.stringify(chat)) < Buffer.byteLength(original))
    return { original, packed, chat };
}

let projections: Record<string, ReturnType<typeof projection>> | undefined;
export function codingSchemas(base: Row, chat = false) {
  if (
    !base.availableMemoryUpdateSchema &&
    !base.availableProcedureProposalSchema &&
    !(chat && base.availableExperienceActionSchema)
  )
    return base;
  projections ??= {
    availableMemoryUpdateSchema: projection(MemoryUpdateSchema, memory),
    availableProcedureProposalSchema: projection(ProcedureDefinitionSchema, procedure),
    availableExperienceActionSchema: projection(ExperienceActionSchema, {}),
  };
  const next = { ...base };
  for (const [field, schema] of Object.entries(projections)) {
    if (!chat && field === 'availableExperienceActionSchema') continue;
    if (schema && JSON.stringify(base[field]) === schema.original)
      next[field] = structuredClone(chat ? schema.chat : schema.packed);
  }
  return next;
}

// Reviewing a pending experience requires its proposal id and exact hash
// to have CONTENT exposure in this operation. Proposing from a new task note
// and retiring by exact version remain possible even in a clean context.
export function initialCodingSchemas(base: Row, messages: unknown, clear?: boolean): Row {
  const available = codingLearningSchemas(base, clear);
  const projected = codingSchemas(available, true);
  const schema = projected.availableExperienceActionSchema;
  if (
    available === base ||
    schema === base.availableExperienceActionSchema ||
    !record(schema) ||
    !Array.isArray(schema.oneOf) ||
    !Array.isArray(messages) ||
    messages.length ||
    !Array.isArray(base.projectToolObservations) ||
    base.projectToolObservations.length ||
    ['artifacts', 'userSupplements', 'stageRecallPages'].some(
      (k) => k in base && (!Array.isArray(base[k]) || base[k].length),
    )
  )
    return projected;
  // Only codingSchemas can create this fresh schema, from the exact Zod
  // declaration. Future arms and custom declarations stay visible.
  const arms = schema.oneOf;
  if (
    JSON.stringify(arms.map((a) => a?.properties?.action?.const)) ===
    '["PROPOSE","ACCEPT","REJECT","RETIRE"]'
  )
    schema.oneOf = [arms[0], arms[3]];
  const initial = base.memoryPolicy === memoryPolicy ? proposalItemTypes(projected) : projected;
  // Only the complete, known empty lists admitted by codingLearningSchemas
  // can use this view. It says nothing about memory outside this packet.
  if (initial === projected || !record(base.taskMemory) || !record(base.projectMemory))
    return initial;
  const { authority, projectId, newObservations } = base.projectMemory;
  return initialLearningGuidance({
    ...initial,
    taskMemory: { authority: base.taskMemory.authority, emptyInPacket: true },
    projectMemory: { authority, projectId, newObservations, emptyInPacket: true },
  });
}

// Validate both directions against the host's own closed schemas. Do not
// accept a type expression supplied by a user, tool or historical exchange.
function buildTemplate() {
  const schema = (type: z.ZodType) =>
    JSON.parse(canonicalJson(JSON.parse(JSON.stringify(z.toJSONSchema(type)))));
  const declarations = codingSchemas(
    {
      availableMemoryUpdateSchema: schema(MemoryUpdateSchema),
      availableExperienceActionSchema: schema(ExperienceActionSchema),
      availableProcedureProposalSchema: schema(ProcedureDefinitionSchema),
      availableMemoryApplicationSchema: schema(MemoryApplicationInputSchema),
      availableMemoryFeedbackSchema: schema(MemoryFeedbackInputSchema),
    },
    true,
  );
  return {
    declarations,
    legacy: completeProposalTypes(declarations, 'legacy'),
    bounded: completeProposalTypes(declarations, 'bounded'),
  };
}
let template: ReturnType<typeof buildTemplate> | undefined;

export function recallSchemas(base: Row, spelling: 'legacy' | 'bounded' = 'legacy'): Row {
  const projected = codingSchemas(base, true);
  if (base.memoryPolicy !== memoryPolicy || 'optionalProposalItemTypes' in base) return projected;
  const known = (template ??= buildTemplate());
  const { declarations } = known;
  const types = known[spelling];
  if (
    !types ||
    Object.keys(declarations).some(
      (k) => JSON.stringify(projected[k]) !== JSON.stringify(declarations[k]),
    )
  )
    return projected;
  const view: Row = Object.create(null);
  for (const [key, value] of Object.entries(projected)) {
    if (Object.hasOwn(declarations, key)) view.optionalProposalItemTypes ??= structuredClone(types);
    else view[key] = value;
  }
  return view;
}
export function restoreRecallSchemas(base: Row): Row | undefined {
  if (!('optionalProposalItemTypes' in base)) return base;
  const { declarations, legacy, bounded } = (template ??= buildTemplate());
  const { optionalProposalItemTypes, ...rest } = base;
  if (
    !legacy ||
    !bounded ||
    base.memoryPolicy !== memoryPolicy ||
    (!isDeepStrictEqual(optionalProposalItemTypes, bounded) &&
      !isDeepStrictEqual(optionalProposalItemTypes, legacy)) ||
    Object.keys(declarations).some((k) => k in rest)
  )
    return;
  return { ...rest, ...structuredClone(declarations) };
}
