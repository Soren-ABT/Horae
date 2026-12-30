import { createHash } from 'node:crypto';
import { memoryPolicyWithoutApplications } from './context-memory-policy.js';

type Row = Record<string, unknown>;
type Schema = {
  $ref?: string;
  $defs: Record<string, Schema>;
  type?: string;
  const?: string | number;
  default?: string;
  enum?: string[];
  items: Schema;
  properties: Record<string, Schema>;
  required?: string[];
  anyOf?: Schema[];
  oneOf?: Schema[];
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
};

// A deliberately closed vocabulary. Only the exact three host declarations
// below may enter this formatter. New validators, extra keywords or even an
// unfamiliar field order retain JSON Schema until independently round-tripped.
const reviewed = 'ece1b945e6e705e6a25c3a2e8446b83d05f903d3eba3e4b627734e84b2e03fd2';
const quote = (s: string) => "'" + s + "'";

// Both pinned sets fix all string and array minima at 0 or 1, and every
// enum default is the first option. Keep the previous syntax for exact replay.
function bounds(compact: boolean) {
  const text = (min: number, max: number) =>
    compact ? (min ? 'String' : 'String0_') + max : 'Text<' + min + ',' + max + '>';
  const list = (element: string, min: number, max: number) =>
    compact
      ? (min ? 'NonEmpty' : 'List') + max + '<' + element + '>'
      : 'List<' + element + ',' + min + ',' + max + '>';
  const names = {
    Identifier: text(1, 160),
    Name: text(1, 128),
    Detail: text(1, 512),
    Terms: list('Detail', 0, 16),
    Hints: list('Detail', 0, 8),
  };
  const references = new Map(Object.entries(names).map(([name, body]) => [body, name]));
  const named = (body: string) => references.get(body) ?? body;
  return { names, text, list, named, compact };
}
const bounded = bounds(true);
const legacy = bounds(false);

function item(s: Schema, style: ReturnType<typeof bounds>, defs = s.$defs): string {
  const type = (v: Schema) => item(v, style, defs);
  if (s.$ref) {
    const name = s.$ref.slice('#/$defs/'.length);
    if (name === 'dateTime') return 'DateTime';
    if (name === 'pairs') return 'Conditions';
    return type(defs[name]!);
  }
  if (s.const !== undefined) return typeof s.const === 'number' ? String(s.const) : quote(s.const);
  if (s.default !== undefined) {
    const { default: value, ...rest } = s;
    if (style.compact && rest.enum?.[0] === value) return 'Default<' + type(rest) + '>';
    return 'Default<' + type(rest) + ',' + quote(value) + '>';
  }
  if (s.type === 'object') {
    const keys = new Set(s.required);
    const fields = [...keys, ...Object.keys(s.properties).filter((k) => !keys.has(k))];
    return (
      '{' +
      fields.map((k) => k + (keys.has(k) ? '' : '?') + ':' + type(s.properties[k]!)).join(';') +
      '}'
    );
  }
  if (s.enum) return s.enum.map(quote).join('|');
  if (s.type === 'string')
    return s.pattern ? 'Hash' : style.named(style.text(s.minLength ?? 0, s.maxLength!));
  if (s.type === 'array')
    return style.named(style.list(type(s.items), s.minItems ?? 0, s.maxItems!));
  if (s.type === 'number' && s.maximum !== undefined)
    return 'Range<' + s.minimum + ',' + s.maximum + '>';
  // The two oneOf unions are disjoint by literal kind or action.
  return s.type ?? (s.anyOf ?? s.oneOf!).map(type).join('|');
}

function render(
  [memory, actions, procedure]: [Schema, Schema, Schema],
  style: ReturnType<typeof bounds>,
) {
  // Both callers pin the entire original schema, including the UTC regex.
  // Preserve the type and date-time format. A different grammar stays inline.
  const { pattern: _, ...dateTime } = memory.$defs.dateTime!;
  return {
    notation: style.compact
      ? 'Closed JSON items (TypeScript). ? optional. StringN 1..N chars, String0_N allows empty. ListN<T> 0..N, NonEmptyN<T> 1..N items. Range inclusive. Default uses first option if omitted. Unique trimmed condition names.'
      : 'Closed JSON items in TypeScript. ? optional. Text<min,max> chars, List<T,min,max> items, Range<min,max> numbers inclusive. Omitted Default<T,v> uses v. Keep trimmed condition names unique.',
    Hash: style.compact ? 'string /^[a-f0-9]{64}$/' : { pattern: '^[a-f0-9]{64}$', type: 'string' },
    DateTime: style.compact
      ? 'ASCII UTC date-time string YYYY-MM-DDTHH:mm:ss[.digits]Z. Proleptic Gregorian 0000-9999, HH 00-23, mm/ss 00-59, fraction 1+ digits.'
      : {
          ...dateTime,
          utc: 'YYYY-MM-DDTHH:mm:ss[.digits]Z',
          calendar: 'Proleptic Gregorian 0000-9999',
          hours: '00-23',
          minutesAndSeconds: '00-59',
          digits: 'ASCII only. Optional fraction requires one or more digits.',
        },
    ...style.names,
    Conditions: item(memory.$defs.pairs!, style),
    memoryUpdates: item(memory, style),
    experienceActions: item(actions, style),
    procedureProposals: item(procedure, style),
  };
}

let declarations: ReturnType<typeof render> | undefined;

// This describes optional items in the initial model-facing Chat message
// only. Nothing here decodes model answers, filters tools or changes grants.
export function proposalItemTypes(base: Row): Row {
  if (
    'optionalProposalItemTypes' in base ||
    base.memoryPolicy !== memoryPolicyWithoutApplications ||
    base.availableMemoryApplicationSchema !== false ||
    base.availableMemoryFeedbackSchema !== false
  )
    return base;
  const {
    availableMemoryUpdateSchema: memory,
    availableExperienceActionSchema: actions,
    availableProcedureProposalSchema: procedures,
    ...rest
  } = base;
  const schemas = [memory, actions, procedures];
  const data = JSON.stringify(schemas);
  if (createHash('sha256').update(data).digest('hex') !== reviewed) return base;
  declarations ??= render(JSON.parse(data), bounded);
  return { ...rest, optionalProposalItemTypes: structuredClone(declarations) };
}

// A standalone recall has a different source boundary. Do not infer an
// empty memory context from retired tasks. Retain every application,
// feedback and experience action, including ACCEPT and REJECT.
const complete = 'ae47e24e18a0f35e5c20c6c860744c2b28e41aa46e3e0e1f922c4dfbe34c85ba';
export function completeProposalTypes(base: Row, spelling: 'legacy' | 'bounded') {
  const json = JSON.stringify([
    base.availableMemoryUpdateSchema,
    base.availableExperienceActionSchema,
    base.availableProcedureProposalSchema,
    base.availableMemoryApplicationSchema,
    base.availableMemoryFeedbackSchema,
  ]);
  if (createHash('sha256').update(json).digest('hex') !== complete) return;
  const [memory, actions, procedure, application, feedback] = JSON.parse(json) as [
    Schema,
    Schema,
    Schema,
    Schema,
    Schema,
  ];
  if (JSON.stringify(application.properties.conditions) === JSON.stringify(memory.$defs.pairs))
    application.properties.conditions = { $ref: '#/$defs/pairs' } as Schema;
  const style = spelling === 'bounded' ? bounded : legacy;
  return {
    ...render([memory, actions, procedure], style),
    memoryApplications: item(application, style),
    memoryFeedback: item(feedback, style),
  };
}
