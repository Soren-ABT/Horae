import { matchesRecordedShape, recordedSignatures } from './text-tool-signatures.js';
import { createHash } from 'node:crypto';
import { DelegateToolCallSchema } from '../../contracts/src/subagent.js';
import { z } from 'zod';
import type { ActivityKind } from '../../contracts/src/activity.js';
import { findCapability, type CapabilityRisk } from '../../contracts/src/capabilities.js';
import { canonicalJson } from '../../contracts/src/index.js';
import { BrowserToolCallSchema } from '../../contracts/src/browser.js';
import { WebSearchToolCallSchema } from '../../contracts/src/web-search.js';
import { McpCallToolSchema, McpCatalogToolSchema } from '../../contracts/src/mcp-tool.js';
import { EvidenceToolCallSchema } from '../../contracts/src/evidence-view.js';
import { KnowledgeToolCallSchema } from '../../contracts/src/knowledge.js';
import { ObjectToolCallSchema } from '../../contracts/src/objects.js';
import { ProjectToolCallSchema } from '../../contracts/src/project.js';
import { ResearchToolCallSchema } from '../../contracts/src/research.js';
import {
  WorkspaceRunToolSchema,
  WorkspaceLogToolSchema,
} from '../../contracts/src/user-execution.js';
import { WorkspaceToolCallSchema } from '../../contracts/src/workspace.js';
import { activityKindFor } from '../../contracts/src/tool-presentation.js';
import { KnowledgeTargetSchema } from '../../contracts/src/attachments.js';
import { nativeToolWireName } from '../../providers/src/native-conversation.js';

/**
 * One definition per tool, projected into the provider-native tool list.
 *
 * The previous surface advertised a single `horae_tool` function whose `call`
 * argument was a `oneOf` over every granted tool. That forced the model to pick
 * a union branch before naming anything, made "unknown tool" indistinguishable
 * from "not granted", gave no per-tool description to select on, and left the
 * kernel without the per-tool facts (risk, concurrency, timeout, presentation)
 * later batches schedule and render with.
 *
 * There is exactly one source of truth per tool:
 *
 * - the call shape is the same zod schema that validates the recorded request;
 * - the risk and the one-line summary come from the capability catalog;
 * - the presentation kind is the same value the activity stream renders.
 *
 * `toolSchemaHash` hashes this projection, so editing a description or an
 * argument changes what the model saw and invalidates every manifest keyed by
 * the previous value.
 */

/** How a tool may run beside its siblings (H-02 consumes this declaration). */
export const TOOL_CONCURRENCIES = ['read', 'write', 'exclusive'] as const;
export type ToolConcurrency = (typeof TOOL_CONCURRENCIES)[number];

export interface NativeToolSchema {
  readonly name: string;
  readonly description: string;
  /** JSON schema of the `arguments` object only, never of the name envelope. */
  readonly parameters: Readonly<Record<string, unknown>>;
}

export interface ToolDefinition extends NativeToolSchema {
  readonly risk: CapabilityRisk;
  readonly concurrency: ToolConcurrency;
  readonly timeoutMs: number;
  /** The row kind the single presentation projection derives from this tool. */
  readonly presentation: ActivityKind;
}

const TIMEOUTS: Readonly<Record<string, number>> = Object.freeze({
  'agent.delegate': 300_000,
  'workspace.edit': 60_000,
  'workspace.run': 300_000,
  'procedures.apply': 300_000,
  'objects.transform': 300_000,
  'browser.control': 120_000,
  'mcp.call': 120_000,
  'objects.assess': 60_000,
});

/** Read-only work may share a batch; effects stay exclusive with themselves. */
function concurrencyOf(name: string, risk: CapabilityRisk): ToolConcurrency {
  if (
    [
      'workspace.run',
      'procedures.apply',
      'objects.transform',
      'browser.control',
      'mcp.catalog',
    ].includes(name)
  )
    return 'exclusive';
  if (name === 'objects.assess') return 'write';
  if (risk === 'READ') return 'read';
  if (risk === 'WRITE') return 'write';
  return 'exclusive';
}

/**
 * Every call shape the kernel can execute, in one place.
 *
 * `userToolContextSchema` builds the legacy `oneOf` envelope from this same list,
 * so the wrapper and the native tools can never drift apart.
 */
export const TOOL_CALL_VARIANTS: ReadonlyArray<{ name: string; schema: z.ZodType }> = Object.freeze(
  [
    ...ProjectToolCallSchema.options,
    ...WorkspaceToolCallSchema.options,
    WorkspaceRunToolSchema,
    WorkspaceLogToolSchema,
    ...KnowledgeToolCallSchema.options,
    ...ResearchToolCallSchema.options,
    ...EvidenceToolCallSchema.options,
    ...ObjectToolCallSchema.options,
    BrowserToolCallSchema,
    WebSearchToolCallSchema,
    McpCatalogToolSchema,
    McpCallToolSchema,
    DelegateToolCallSchema,
  ].map((schema) => ({ name: nameOfVariant(schema), schema })),
);

interface CallEnvelope {
  properties?: Record<string, unknown>;
}

/** `{name: {const}, arguments: {...}}` without depending on internal zod fields. */
function splitCallEnvelope(variant: z.ZodType): { name: string; parameters: unknown } {
  const envelope = z.toJSONSchema(variant) as unknown as CallEnvelope;
  const properties = envelope.properties ?? {};
  const name = (properties.name as { const?: unknown } | undefined)?.const;
  const parameters = properties.arguments;
  if (typeof name !== 'string' || !parameters || typeof parameters !== 'object')
    throw new Error('TOOL_VARIANT_WITHOUT_NAME_OR_ARGUMENTS');
  return { name, parameters };
}

function nameOfVariant(variant: z.ZodType): string {
  return splitCallEnvelope(variant).name;
}

function definitionOf(name: string, variant: z.ZodType): ToolDefinition {
  const { parameters } = splitCallEnvelope(variant);
  const capability = findCapability(name);
  if (!capability) throw new Error(`TOOL_WITHOUT_CAPABILITY:${name}`);
  return Object.freeze({
    name,
    description: capability.summary,
    parameters: parameters as Record<string, unknown>,
    risk: capability.risk,
    concurrency: concurrencyOf(name, capability.risk),
    timeoutMs: TIMEOUTS[name] ?? 30_000,
    presentation: activityKindFor(name),
  });
}

const DEFINITIONS: ReadonlyMap<string, ToolDefinition> = new Map(
  TOOL_CALL_VARIANTS.map(({ name, schema }) => {
    const definition = definitionOf(name, schema);
    return [definition.name, definition] as const;
  }),
);
const NAMES_BY_WIRE_NAME = new Map(
  [...DEFINITIONS.keys()].map((name) => [nativeToolWireName(name), name]),
);
if (
  NAMES_BY_WIRE_NAME.size !== DEFINITIONS.size ||
  [...NAMES_BY_WIRE_NAME.keys()].some(
    (name) => name === 'horae_tool' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name),
  )
)
  throw new Error('INVALID_NATIVE_TOOL_NAMES');

/** Every model-executable tool, including backend-only capabilities. */
export const MODEL_TOOL_NAMES: readonly string[] = Object.freeze([...DEFINITIONS.keys()].sort());

/**
 * The existing desktop presentation catalog is a compatibility surface. New
 * backend capabilities do not silently require a renderer label or component.
 * Model declarations and manifests use DEFINITIONS, not this catalog.
 */
export const TOOL_NAMES: readonly string[] = Object.freeze(
  MODEL_TOOL_NAMES.filter((name) => name !== 'agent.delegate'),
);

export function toolDefinition(name: string): ToolDefinition | undefined {
  return DEFINITIONS.get(name);
}

export function logicalNativeToolName(wireName: string): string {
  return NAMES_BY_WIRE_NAME.get(wireName) ?? wireName;
}

/** Granted names that this build can actually execute, sorted. */
export function toolDefinitions(names: readonly string[]): readonly ToolDefinition[] {
  return [...new Set(names)]
    .sort()
    .map((name) => DEFINITIONS.get(name))
    .filter((definition): definition is ToolDefinition => !!definition);
}

const { $schema, ...knowledgeTargetParameters } = z.toJSONSchema(KnowledgeTargetSchema);

// Called only with locally generated schemas. An ordinary edit never advertises a copy.
export function withoutReadCopy(parameters: Record<string, unknown>) {
  const normal = structuredClone(parameters) as {
    properties: { edits: { items: { oneOf: { properties: { op: { const: string } } }[] } } };
  };
  const variants = normal.properties.edits.items;
  variants.oneOf = variants.oneOf.filter((v) => v.properties.op.const !== 'copy');
  return normal;
}

/** A tool name alone cannot upgrade an issued workspace request. Only inspect
 * the discriminant of this tool's own edit variants in the frozen envelope. */
export function workspaceEditDeclaration(
  envelope: unknown,
  operation: 'append' | 'patch' | 'copy',
): 'offered' | 'legacy' | undefined {
  const compact = recordedSignatures(envelope);
  if (compact) {
    const parameters = DEFINITIONS.get('workspace.edit')?.parameters;
    if (!parameters) return;
    if (!matchesRecordedShape(compact['workspace.edit'], parameters)) {
      if (!matchesRecordedShape(compact['workspace.edit'], withoutReadCopy(parameters))) return;
      return operation === 'copy' ? 'legacy' : 'offered';
    }
    // Only consult the corresponding host schema. Never interpret prompt text as a permission.
    const properties = parameters.properties as
      | { edits?: { items?: { oneOf?: { properties?: { op?: { const?: string } } }[] } } }
      | undefined;
    if (properties?.edits?.items?.oneOf?.some((v) => v.properties?.op?.const === operation))
      return 'offered';
    return;
  }
  const options = (envelope as { oneOf?: unknown } | null)?.oneOf;
  if (!Array.isArray(options)) return;
  const edit = options.find((item) => item?.properties?.name?.const === 'workspace.edit');
  const variants = edit?.properties?.arguments?.properties?.edits?.items?.oneOf;
  if (!Array.isArray(variants)) return;
  const ops = new Set(variants.map((item) => item?.properties?.op?.const));
  if (ops.has(operation)) return 'offered';
  // A missing or partial schema cannot prove that a historical call was rejected.
  const expected = ['create', 'write', 'replace', 'delete'];
  if (operation !== 'append' && ops.has('append')) expected.push('append');
  if (operation === 'copy' && ops.has('patch')) expected.push('patch');
  if (variants.length === expected.length && expected.every((op) => ops.has(op))) return 'legacy';
}

/** The native call carries metadata alongside the tool's own arguments. */
export function nativeToolSchemas(
  names: readonly string[],
  coordination?: unknown,
  issuedEnvelope?: unknown,
): readonly NativeToolSchema[] {
  return toolDefinitions(names).map(({ name, description, parameters }) => {
    const properties: Record<string, unknown> = {
      ...(parameters.properties as Record<string, unknown> | undefined),
      ...(name.startsWith('knowledge.') ? { knowledgeTarget: knowledgeTargetParameters } : {}),
      ...(coordination ? { coordination } : {}),
    };
    if (name === 'workspace.edit') {
      // Project only trusted registry parameters. Never splice schema fragments from a prompt
      // into a native declaration or mutate the registry shared by other turns.
      const edits = structuredClone(properties.edits) as {
        items: { oneOf: { properties: { op: { const: string } } }[] };
      };
      edits.items.oneOf = edits.items.oneOf.filter((item) => {
        const op = item.properties.op.const;
        return op === 'copy'
          ? names.includes('workspace.read') &&
              workspaceEditDeclaration(issuedEnvelope, op) === 'offered'
          : issuedEnvelope === undefined ||
              (op !== 'append' && op !== 'patch') ||
              workspaceEditDeclaration(issuedEnvelope, op) === 'offered';
      });
      properties.edits = edits;
    }
    return { name, description, parameters: { ...parameters, properties } };
  });
}

/**
 * Hash of the complete model-facing projection for these tools.
 *
 * Covers descriptions, argument schemas, risk, concurrency and timeout: any edit
 * that would change what the model is told, or how the kernel would run it,
 * changes the capability manifest hash instead of silently reusing an old one.
 */
export function toolSchemaHash(names: readonly string[]): string {
  return toolProjectionDigest(toolDefinitions(names));
}

/** Digest of an already-built projection; exported so a test can mutate a copy. */
export function toolProjectionDigest(definitions: readonly ToolDefinition[]): string {
  return createHash('sha256').update(canonicalJson(definitions)).digest('hex');
}

/**
 * Names advertised by either a legacy schema or a compact text declaration.
 *
 * Reading the recorded envelope instead of recomputing from grants keeps replay
 * honest: the names come from the prompt the model actually received.
 */
export function toolNamesFromEnvelope(envelope: unknown): string[] {
  const compact = recordedSignatures(envelope);
  if (compact) return Object.keys(compact).sort();
  const options = (envelope as { oneOf?: unknown } | null)?.oneOf;
  if (!Array.isArray(options)) return [];
  const names: string[] = [];
  for (const option of options) {
    const name = (option as { properties?: { name?: { const?: unknown } } } | null)?.properties
      ?.name?.const;
    if (typeof name === 'string') names.push(name);
  }
  return [...new Set(names)].sort();
}

/**
 * Hash of a tool surface: the mode, the legacy envelope and the per-tool schemas.
 *
 * Both the authority that issues the surface and the calibration reader that
 * describes it hash through this function, so the recorded `surfaceHash` really
 * is a hash of what was sent.
 */
export function toolSurfaceDigest(mode: string, schema: unknown, names: readonly string[]): string {
  return createHash('sha256')
    .update(canonicalJson({ mode, schema, tools: nativeToolSchemas(names, undefined, schema) }))
    .digest('hex');
}

export type NativeCallResolution =
  | { readonly kind: 'call'; readonly call: unknown }
  /** A name this build does not implement: no tool exists to run. */
  | { readonly kind: 'unknown'; readonly name: string }
  /** A real tool that this request did not advertise: a policy fact, not a typo. */
  | { readonly kind: 'not-advertised'; readonly name: string }
  | { readonly kind: 'invalid'; readonly name: string; readonly reason: string };

/** Per-tool schema, so a refusal points at the failing field of *that* tool. */
const VARIANT_BY_NAME: ReadonlyMap<string, z.ZodType> = new Map(
  TOOL_CALL_VARIANTS.map(({ name, schema }) => [name, schema] as const),
);

/**
 * Map one native call onto the recorded call shape.
 *
 * A name that exists but was not advertised in this request, an argument object
 * that fails the tool's own schema, and a name this build does not have are three
 * different facts; collapsing them is what made the old wrapper report every
 * refusal as "invalid request".
 */
export function resolveNativeCall(
  wireName: string,
  args: unknown,
  advertised: readonly string[],
): NativeCallResolution {
  const name = logicalNativeToolName(wireName);
  if (!DEFINITIONS.has(name)) return { kind: 'unknown', name };
  if (!advertised.includes(name)) return { kind: 'not-advertised', name };
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args)))
    return { kind: 'invalid', name, reason: 'Arguments must be a JSON object' };
  const input = { ...(args as Record<string, unknown> | undefined) };
  if (name.startsWith('knowledge.')) delete input.knowledgeTarget;
  const parsed = VARIANT_BY_NAME.get(name)!.safeParse({ name, arguments: input });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join('.') ?? '';
    return {
      kind: 'invalid',
      name,
      reason: [path, issue?.message ?? 'Invalid arguments'].filter(Boolean).join(': '),
    };
  }
  return { kind: 'call', call: parsed.data };
}
