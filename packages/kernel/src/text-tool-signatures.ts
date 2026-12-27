// A compact view of host-generated declarations for text-only models.
// No string in this projection is parsed into an executable tool schema.
interface Schema {
  type?: string;
  const?: unknown;
  enum?: unknown[];
  oneOf?: Schema[];
  anyOf?: Schema[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  $ref?: string;
}
function range(min: number | undefined, max: number | undefined) {
  if (min === undefined && max === undefined) return '';
  return '[' + (min ?? '') + '..' + (max ?? '') + ']';
}
function shape(s: Schema): string {
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join('|');
  const union = s.oneOf ?? s.anyOf;
  if (union) return union.map(shape).join('|');
  if (s.$ref) return JSON.stringify(s);
  switch (s.type) {
    case 'string':
      if (s.pattern === '^[a-f0-9]{64}$') return 'sha256';
      return 'string' + range(s.minLength, s.maxLength) + (s.pattern ? ' /' + s.pattern + '/' : '');
    case 'number':
    case 'integer':
      return s.type + range(s.minimum, s.maximum);
    case 'array':
      return 'Array<' + (s.items ? shape(s.items) : 'value') + '>' + range(s.minItems, s.maxItems);
    case 'object': {
      const fields = Object.entries(s.properties ?? {}).map(
        ([name, field]) => name + (s.required?.includes(name) ? '' : '?') + ':' + shape(field),
      );
      if (s.additionalProperties)
        fields.push(
          '[key]:' + (s.additionalProperties === true ? 'value' : shape(s.additionalProperties)),
        );
      return '{' + fields.join(',') + '}';
    }
    default:
      return s.type ?? 'value';
  }
}

const format = 'arguments-v1';
const description =
  'JSON argument shapes by tool. ? optional, [min..max] bounds size or value, sha256 = 64 lowercase hex digits. Send values, never type names.';

export function textToolHints(schema: Record<string, unknown> | null) {
  const options = (schema as Schema | null)?.oneOf;
  if (!options?.length) return schema;
  const signatures: Record<string, string> = {};
  for (const option of options) {
    const name = option.properties?.name?.const;
    const args = option.properties?.arguments;
    if (
      typeof name !== 'string' ||
      !args ||
      JSON.stringify(args).includes('"$ref"') ||
      name in signatures
    )
      return schema;
    signatures[name] = shape(args);
  }
  return { format, description, signatures };
}

export function recordedSignatures(envelope: unknown): Record<string, string> | undefined {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return;
  const e = envelope as Record<string, unknown>;
  if (e.format !== format || typeof e.description !== 'string' || Object.keys(e).length !== 3)
    return;
  const map = e.signatures;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return;
  const entries = Object.entries(map);
  if (!entries.length || !entries.every(([name, hint]) => name && typeof hint === 'string' && hint))
    return;
  return map as Record<string, string>;
}

// A stale or shortened signature must never infer a newly available edit operation.
export function matchesRecordedShape(
  hint: string | undefined,
  parameters: Record<string, unknown>,
) {
  return !!hint && hint === shape(parameters);
}
