import { z } from 'zod';
import {
  ProcedureDefinitionSchema,
  ProcedureApplySchema,
  ProcedureValidationCaseSchema,
  ProcedureValidationResultSchema,
} from '../../contracts/src/procedures.js';
import { USER_RECORD_FIELDS } from './retention-user-record-fields.js';
import { contextSourceRetention } from './retention-user-context.js';
import { userMemoryReceiptRetention } from './retention-user-memory-receipts.js';
import {
  applyUserRecordRule,
  combineRetention,
  referencedArtifacts,
  retentionResult,
  type UserRecordRule,
  type UserRetentionResult,
} from './retention-user-common.js';
const Hash = z.string().regex(/^[a-f0-9]{64}$/),
  Id = z.string().min(1),
  Count = z.number().int().nonnegative();
const Body = z.strictObject({
  definition: ProcedureDefinitionSchema,
  codeHash: Hash,
  taskId: Id,
  scopeId: Id.nullable(),
  operationId: Id,
  authorizationVersion: Count,
  sourceBindings: z.array(z.unknown()).optional(),
  sourceProblemHash: Hash.optional(),
});
const ValidationBody = z.strictObject({
  taskId: Id,
  scopeId: Id.nullable(),
  authorizationVersion: Count,
  inputVersion: Count,
  contractVersion: Count,
  environmentHash: Hash.nullable(),
  problemHash: Hash,
  callHash: Hash,
  inputBindingsHash: Hash,
  sampleHash: Hash,
  validation: ProcedureValidationCaseSchema,
});
function procedureRetention(raw: unknown): UserRetentionResult {
  const value = Body.parse(raw);
  return combineRetention(
    retentionResult(
      referencedArtifacts(value, [
        ['codeHash', 'opaque'],
        ['definition.sourceHashes.*', 'opaque'],
      ]),
    ),
    ...(value.sourceBindings ?? []).map((source, index) =>
      contextSourceRetention(source, `sourceBindings[${index}]`),
    ),
  );
}
function validationCaseRetention(raw: unknown): UserRetentionResult {
  const value = ValidationBody.parse(raw);
  return retentionResult(
    referencedArtifacts(value, [
      ['validation.call.arguments.version', 'procedure-definition'],
      ['validation.call.arguments.inputs.*.version', 'opaque'],
      ['validation.call.arguments.validationCaseHash', 'procedure-validation-case'],
      ['validation.expectedArtifacts.*.artifactHash', 'opaque'],
    ]),
  );
}
function rule(
  kind: string,
  references: UserRecordRule['references'] = [],
  inspect?: UserRecordRule['inspect'],
): UserRecordRule {
  return { fields: USER_RECORD_FIELDS[kind]!, references, ...(inspect ? { inspect } : {}) };
}
const rules: Record<string, UserRecordRule> = {
  procedure: rule('procedure', [['version', 'procedure-definition']], (v) => {
    const value = Body.extend({
      version: Hash,
      state: z.enum(['CANDIDATE', 'PUBLISHED']),
      createdSequence: Count,
      validation: z
        .strictObject({ level: z.literal('INDEPENDENT_CASES_V1'), checkerHash: Hash })
        .optional(),
    }).parse(v);
    const { version, state, createdSequence, validation, ...body } = value;
    return procedureRetention(body);
  }),
  'procedure-proposal-receipt': rule('procedure-proposal-receipt', [], (v) =>
    userMemoryReceiptRetention(v.receipts, 'procedure'),
  ),
  'procedure-decline': rule('procedure-decline', [['version', 'procedure-definition']]),
  'procedure-rejection': rule('procedure-rejection', [['version', 'procedure-definition']]),
  'procedure-case-outcome': rule('procedure-case-outcome', [
    ['version', 'procedure-definition'],
    ['caseHash', 'procedure-validation-case'],
  ]),
  'procedure-application': rule(
    'procedure-application',
    [
      ['version', 'procedure-definition'],
      ['validationCaseHash', 'procedure-validation-case'],
      ['originalCall.arguments.version', 'procedure-definition'],
      ['originalCall.arguments.inputs.*.version', 'opaque'],
      ['compiledCall.arguments.inputs.*.version', 'opaque'],
    ],
    (v) => {
      ProcedureApplySchema.parse(v.originalCall);
      return retentionResult();
    },
  ),
  'procedure-validation': rule(
    'procedure-validation',
    [
      ['procedureVersion', 'procedure-definition'],
      ['outputManifestHash', 'execution-manifest'],
    ],
    (v) => {
      ProcedureValidationResultSchema.parse(v);
      return retentionResult();
    },
  ),
  'procedure-validation-case': rule(
    'procedure-validation-case',
    [['caseHash', 'procedure-validation-case']],
    (v) => validationCaseRetention(v.body),
  ),
};
export const USER_PROCEDURE_RECORD_KINDS = Object.freeze(Object.keys(rules));
export function userProcedureRecordRetention(
  kind: string,
  id: string,
  raw: unknown,
): UserRetentionResult | undefined {
  return rules[kind] ? applyUserRecordRule(kind, id, raw, rules[kind]!) : undefined;
}
export function userProcedureArtifactRetention(
  format: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (format === 'procedure-definition') return procedureRetention(raw);
  if (format === 'procedure-validation-case') return validationCaseRetention(raw);
  return undefined;
}
