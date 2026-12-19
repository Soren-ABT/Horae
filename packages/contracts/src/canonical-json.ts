export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export class HoraeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: JsonValue,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'HoraeError';
  }
}

/**
 * Canonical JSON for command identities. Rejects values JSON.stringify silently
 * drops/coerces, so two semantically different invalid inputs cannot share a hash.
 * This is our version-1 serialization, not an assertion of RFC 8785 compliance.
 */
export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();
  function encode(current: unknown, depth: number): string {
    if (depth > 64) throw new HoraeError('INVALID_JSON', 'JSON nesting exceeds 64 levels');
    if (current === null) return 'null';
    if (typeof current === 'string' || typeof current === 'boolean') return JSON.stringify(current);
    if (typeof current === 'number') {
      if (!Number.isFinite(current))
        throw new HoraeError('INVALID_JSON', 'JSON numbers must be finite');
      return JSON.stringify(current);
    }
    if (typeof current !== 'object') throw new HoraeError('INVALID_JSON', 'Unsupported JSON value');
    if (ancestors.has(current)) throw new HoraeError('INVALID_JSON', 'Cyclic JSON value');
    ancestors.add(current);
    try {
      if (Array.isArray(current)) {
        if (
          Object.getOwnPropertyNames(current).length !== current.length + 1 ||
          Object.getOwnPropertySymbols(current).length
        ) {
          throw new HoraeError(
            'INVALID_JSON',
            'Arrays must be dense and contain no extra properties',
          );
        }
        const items: string[] = [];
        for (let i = 0; i < current.length; i += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(current, String(i));
          if (!descriptor || !('value' in descriptor) || !descriptor.enumerable)
            throw new HoraeError(
              'INVALID_JSON',
              'JSON accessors and hidden properties are forbidden',
            );
          items.push(encode(descriptor.value, depth + 1));
        }
        return `[${items.join(',')}]`;
      }
      const prototype: unknown = Object.getPrototypeOf(current);
      if (
        (prototype !== Object.prototype && prototype !== null) ||
        Object.getOwnPropertySymbols(current).length
      ) {
        throw new HoraeError('INVALID_JSON', 'Expected a plain JSON object');
      }
      const entries = Object.getOwnPropertyNames(current)
        .sort()
        .map((key) => {
          const descriptor = Object.getOwnPropertyDescriptor(current, key);
          if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
            throw new HoraeError(
              'INVALID_JSON',
              'JSON accessors and hidden properties are forbidden',
            );
          }
          return `${JSON.stringify(key)}:${encode(descriptor.value, depth + 1)}`;
        });
      return `{${entries.join(',')}}`;
    } finally {
      ancestors.delete(current);
    }
  }
  return encode(value, 0);
}
