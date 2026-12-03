import { canonicalJson, HoraeError, type JsonValue } from '../../contracts/src/index.js';
import {
  WorkflowDefinitionSchema,
  type WorkflowDefinition,
  type WorkflowDefinitionRecord,
} from '../../contracts/src/workflow.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { dependencyOrder } from './dependency-order.js';

export const WORKFLOW_DEFINITION_BYTES = 256 * 1024;
export const WORKFLOW_INPUT_BYTES = 192 * 1024;
const placeholder = /\{\{\s*(params|steps)\.([A-Za-z][A-Za-z0-9_-]*)\s*\}\}/gu;
type WorkflowArguments = Record<string, JsonValue>;

function fail(code: string): never {
  throw new HoraeError(code, code);
}

function parameterType(value: JsonValue) {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

export function validateWorkflow(definition: WorkflowDefinition): void {
  if (Buffer.byteLength(canonicalJson(definition)) > WORKFLOW_DEFINITION_BYTES)
    fail('WORKFLOW_DEFINITION_LIMIT');
  const all = dependencyOrder(definition.steps);
  if (!all.some((node) => node.id === definition.output)) fail('WORKFLOW_OUTPUT_MISSING');
  const names = new Set(definition.parameters.map((param) => param.name));
  if (names.size !== definition.parameters.length) fail('WORKFLOW_DUPLICATE_PARAMETER');
  for (const param of definition.parameters)
    if (param.default !== undefined && parameterType(param.default) !== param.type)
      fail('WORKFLOW_PARAMETER_TYPE');
  for (const node of all) {
    if (new Set(node.dependencies).size !== node.dependencies.length)
      fail('WORKFLOW_DUPLICATE_DEPENDENCY');
    if (node.kind !== 'agent') continue;
    if (!!node.options.projectId !== (node.options.projectRevision !== undefined))
      fail('WORKFLOW_PROJECT_REVISION_REQUIRED');
    for (const [_, space, key] of node.prompt.matchAll(placeholder))
      if (!(space === 'params' ? names.has(key!) : node.dependencies.includes(key!)))
        fail('WORKFLOW_TEMPLATE_REFERENCE');
  }
}

export function workflowArguments(
  definition: WorkflowDefinition,
  input: WorkflowArguments,
): WorkflowArguments {
  const parameters = new Map(definition.parameters.map((param) => [param.name, param]));
  if (Object.keys(input).some((key) => !parameters.has(key))) fail('WORKFLOW_PARAMETER_UNKNOWN');
  const args: WorkflowArguments = {};
  for (const param of parameters.values()) {
    const value = Object.hasOwn(input, param.name) ? input[param.name] : param.default;
    if (value === undefined) fail('WORKFLOW_PARAMETER_REQUIRED');
    if (parameterType(value) !== param.type) fail('WORKFLOW_PARAMETER_TYPE');
    Object.defineProperty(args, param.name, { value, enumerable: true });
  }
  if (Buffer.byteLength(canonicalJson(args)) > 48 * 1024) fail('WORKFLOW_PARAMETER_LIMIT');
  return args;
}

export function buildWorkflowScriptInput(
  parameters: WorkflowArguments,
  dependencies: WorkflowArguments,
) {
  const input = { params: parameters, steps: dependencies };
  if (Buffer.byteLength(canonicalJson(input)) > WORKFLOW_INPUT_BYTES)
    fail('WORKFLOW_STEP_INPUT_LIMIT');
  return input;
}

export function renderWorkflowPrompt(
  prompt: string,
  input: ReturnType<typeof buildWorkflowScriptInput>,
) {
  const result = prompt.replace(placeholder, (_match, space: 'params' | 'steps', key: string) => {
    const value = input[space][key];
    return typeof value === 'string' ? value : canonicalJson(value);
  });
  if (!result.trim() || result.length > 32768 || Buffer.byteLength(result) > 65536)
    fail('WORKFLOW_AGENT_PROMPT_LIMIT');
  return result;
}

export function readWorkflowDefinition(
  artifacts: Pick<ArtifactStore, 'read'>,
  hash: string,
): WorkflowDefinition {
  return WorkflowDefinitionSchema.parse(
    JSON.parse(artifacts.read(hash, WORKFLOW_DEFINITION_BYTES).toString('utf8')),
  );
}

export function currentWorkflowDefinition(store: Store, id: string, expectedRevision?: number) {
  const record = store.getRecord<WorkflowDefinitionRecord>('workflow-definition', id);
  if (!record) fail('WORKFLOW_DEFINITION_NOT_FOUND');
  if (expectedRevision !== undefined && record.revision !== expectedRevision)
    fail('WORKFLOW_REVISION_CONFLICT');
  return record;
}
