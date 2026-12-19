import { z } from 'zod';
export const TOOL_SURFACE_PROTOCOL =
  'For a tool request, send one JSON object as the whole assistant message. Put the public explanation inside its message string and the requested function inside its tool field. ' +
  'Use this shape with the advertised name and its required arguments: {"version":1,"kind":"tool","message":"purpose","frontier":{"summary":"state","nextSteps":[],"unresolved":[]},"tool":{"name":"<advertised tool>","arguments":{}}}. ' +
  'Wait for the recorded result before describing what happened. ' +
  'Use only the tools advertised in this request. tools.discover expands granted tools in the following request; it never grants access. ' +
  'DIRECT advertises direct tools; PROGRAM uses workspace.run and the existing broker for object primitives. Return candidate JSON only after reading actual source content.';
export const ToolSurfaceSchema = z.strictObject({
  version: z.literal(1),
  mode: z.enum(['DIRECT', 'DISCOVER', 'PROGRAM']),
  capabilityHash: z.string().regex(/^[a-f0-9]{64}$/),
  surfaceHash: z.string().regex(/^[a-f0-9]{64}$/),
  grantedTools: z.array(z.string()).max(32),
  advertisedTools: z.array(z.string()).max(32),
});
export type ToolSurface = z.infer<typeof ToolSurfaceSchema>;
