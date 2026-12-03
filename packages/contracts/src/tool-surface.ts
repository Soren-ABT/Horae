import { z } from 'zod';
export const TOOL_SURFACE_PROTOCOL =
  'For actual tools, invoke native horae_tool with {call:{name,arguments}} when native tools are available. ' +
  'For text-only tool requests return exactly {version:1,kind:"tool",message:"reason",frontier:{summary:"state",nextSteps:[],unresolved:[]},tool:{name:"issued tool name",arguments:{}}}. ' +
  'The native wrapper field call and textual proposal field tool are different. Every textual proposal requires version:1, kind, message and frontier. ' +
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
