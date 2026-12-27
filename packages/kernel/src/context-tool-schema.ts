import { z } from 'zod';
import { TOOL_CALL_VARIANTS, withoutReadCopy } from './tool-registry.js';

export function projectToolContextSchema(allowed: ReadonlyArray<string>) {
  return userToolContextSchema(allowed.filter((name) => name.startsWith('project.')));
}

export function workspaceToolContextSchema(allowed: ReadonlyArray<string>, offerCopy = false) {
  return userToolContextSchema(
    allowed.filter((name) => name.startsWith('workspace.')),
    offerCopy,
  );
}

export function userToolContextSchema(allowed: ReadonlyArray<string>, offerCopy = false) {
  // Same variant list the per-tool native projection uses; see tool-registry.ts.
  const variants = TOOL_CALL_VARIANTS.filter((variant) => allowed.includes(variant.name)).map(
    (variant) => variant.schema,
  );
  // Zod annotates generated schemas with hidden library metadata. Convert this
  // trusted library output to plain JSON before our stricter canonical encoder.
  if (!variants.length) return null;
  const oneOf = JSON.parse(JSON.stringify(variants.map((option) => z.toJSONSchema(option)))) as {
    properties: { name: { const: string }; arguments: Record<string, unknown> };
  }[];
  if (!offerCopy || !allowed.includes('workspace.read')) {
    const variant = oneOf.find((v) => v.properties.name.const === 'workspace.edit');
    if (variant) variant.properties.arguments = withoutReadCopy(variant.properties.arguments);
  }
  return { oneOf } as Record<string, unknown>;
}
