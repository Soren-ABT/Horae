import { z } from 'zod';
import { TOOL_CALL_VARIANTS } from './tool-registry.js';

export function projectToolContextSchema(allowed: ReadonlyArray<string>) {
  return userToolContextSchema(allowed.filter((name) => name.startsWith('project.')));
}

export function workspaceToolContextSchema(allowed: ReadonlyArray<string>) {
  return userToolContextSchema(allowed.filter((name) => name.startsWith('workspace.')));
}

export function userToolContextSchema(allowed: ReadonlyArray<string>) {
  // Same variant list the per-tool native projection uses; see tool-registry.ts.
  const variants = TOOL_CALL_VARIANTS.filter((variant) => allowed.includes(variant.name)).map(
    (variant) => variant.schema,
  );
  // Zod annotates generated schemas with hidden library metadata. Convert this
  // trusted library output to plain JSON before our stricter canonical encoder.
  return variants.length
    ? (JSON.parse(
        JSON.stringify({ oneOf: variants.map((option) => z.toJSONSchema(option)) }),
      ) as Record<string, unknown>)
    : null;
}
