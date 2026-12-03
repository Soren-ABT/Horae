import { z } from 'zod';
import {
  WorkPlanInputSchema,
  NextActionSchema,
  WorkContractResponseSchema,
  CompositionReportSchema,
} from '../../contracts/src/delegation.js';
import { ScopeObjectGrantSchema } from './scope-object-grants.js';
import { TaskPlanSchema } from '../../contracts/src/task-plan.js';
import { Count, Hash, Id, Text, link, refs, result } from './retention-execution-types.js';

const PlanBody = WorkPlanInputSchema.extend({
  taskId: Id,
  generation: Count,
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  operationId: Id,
});
const PlanRecord = PlanBody.extend({ version: Hash, createdSequence: Count });
const ActionChoices = z.strictObject({
  rule: Text,
  choices: z.array(
    z.strictObject({
      id: Id,
      action: Text,
      expectedObservation: Text,
      discriminates: z.array(Text),
      estimatedCalls: Count,
      applicable: z.boolean(),
    }),
  ),
  procedureVersions: z.array(Hash),
  recommended: Id.nullable(),
  competingPremises: z.array(Text),
  unresolvedObligations: z.array(Text),
  attribution: Text,
});
const ActionSnapshot = ActionChoices.extend({
  hash: Hash,
  taskId: Id,
  scopeId: Id.nullable(),
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
});
const WorkDecision = NextActionSchema.extend({
  createdSequence: Count.optional(),
  proposalDigest: Hash.optional(),
  choiceContext: ActionSnapshot.nullable().optional(),
  taskId: Id,
  scopeId: Id.nullable(),
  operationId: Id,
  planVersion: Hash.nullable(),
  actualAction: Text,
  matches: z.boolean(),
  outcome: z.enum([
    'PENDING',
    'CANDIDATE_RECORDED',
    'EXECUTION_FAILED',
    'TOOLS_SETTLED',
    'NO_COMPLETED_ACTION_RECEIPT',
  ]),
  toolResults: z
    .array(
      z.strictObject({
        id: Id,
        state: Text,
        resultHash: Hash.nullable(),
        receiptHash: Hash.nullable(),
      }),
    )
    .optional(),
  candidateIds: z.array(Id).optional(),
  workStates: z.array(z.strictObject({ id: Id, state: Text, reason: Text.nullable() })).optional(),
  observationHashes: z.array(Hash).optional(),
  newObservationHashes: z.array(Hash).optional(),
  decisionChanged: z.boolean().nullable().optional(),
  causalImprovement: z.literal('REQUIRES_CONTROLLED_HELDOUT_COMPARISON').optional(),
  finalDelivery: z
    .array(z.strictObject({ candidateId: Id.optional(), outputHash: Hash.nullable() }))
    .optional(),
});
const Validation = z.strictObject({
  taskId: Id,
  operationId: Id,
  reportHash: Hash,
  jobId: Id,
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  checkerHash: Hash,
  checkerPath: Text,
  checkerVersion: Text,
  definitionHash: Hash,
  workspaceRevisionHash: Hash.nullable(),
  dossierHash: Hash.nullable(),
  id: Id,
  kind: z.enum(['CHECK', 'MEASUREMENT']),
  status: z.enum(['PASS', 'FAIL', 'INCONCLUSIVE']),
  diagnostic: Text,
  failureInput: Text.nullable(),
  value: z.number().nullable(),
  uncertainty: z.number().nullable(),
  observationKeys: z.array(Text),
  inputBound: z.boolean().optional(),
});
function planEdges(value: z.infer<typeof PlanBody>) {
  return [
    ...refs(value.expectedVersion, 'work-plan', 'expectedVersion'),
    ...value.inputs.flatMap((item, i) =>
      refs(item.artifactHash, 'opaque', `inputs[${i}].artifactHash`),
    ),
    ...value.works.flatMap((work, i) =>
      work.inputVersions.flatMap((item, j) =>
        refs(item.artifactHash, 'opaque', `works[${i}].inputVersions[${j}].artifactHash`),
      ),
    ),
    ...value.premises.flatMap((item, i) =>
      item.witnessHashes.flatMap((hash, j) =>
        refs(hash, 'opaque', `premises[${i}].witnessHashes[${j}]`),
      ),
    ),
    ...value.composition.flatMap((item, i) =>
      refs(item.checkerHash, 'opaque', `composition[${i}].checkerHash`),
    ),
    ...refs(value.objective?.checkerHash, 'opaque', 'objective.checkerHash'),
  ];
}
function actionEdges(value: z.infer<typeof ActionChoices>) {
  return value.procedureVersions.flatMap((hash, index) =>
    refs(hash, 'procedure-definition', `procedureVersions[${index}]`),
  );
}
export function planningRecordRetentionPolicy(kind: string, _id: string, raw: unknown) {
  switch (kind) {
    case 'task-plan': {
      const plan = TaskPlanSchema.parse(raw);
      return result(
        [],
        [],
        [...link('task', plan.taskId, 'taskId'), ...link('user-run', plan.runId, 'runId')],
      );
    }
    case 'work-plan':
    case 'work-plan-current': {
      const value = PlanRecord.parse(raw);
      return result([...refs(value.version, 'work-plan', 'version'), ...planEdges(value)]);
    }
    case 'task-work-clock':
      z.strictObject({
        startedAt: Count,
        observedAt: Count,
        deadlineAt: Count.nullable(),
        remainingMs: Count.nullable(),
      }).parse(raw);
      return result();
    case 'work-contract-response': {
      const value = WorkContractResponseSchema.extend({
        taskId: Id,
        scopeId: Id,
        epoch: Count,
        operationId: Id,
      }).parse(raw);
      return result(refs(value.packetHash, 'cluster-packet', 'packetHash'));
    }
    case 'work-action-snapshot': {
      const value = ActionSnapshot.parse(raw);
      return result([...refs(value.hash, 'work-actions', 'hash'), ...actionEdges(value)]);
    }
    case 'work-decision': {
      const value = WorkDecision.parse(raw);
      return result([
        ...refs(value.planVersion, 'work-plan', 'planVersion'),
        ...refs(value.choiceContext?.hash, 'work-actions', 'choiceContext.hash'),
        ...(value.choiceContext ? actionEdges(value.choiceContext) : []),
        ...(value.toolResults ?? []).flatMap((tool, index) => [
          ...refs(tool.resultHash, 'user-tool-result', `toolResults[${index}].resultHash`),
          ...refs(tool.receiptHash, 'user-tool-receipt', `toolResults[${index}].receiptHash`),
        ]),
        ...(value.observationHashes ?? []).flatMap((hash, index) =>
          refs(hash, 'opaque', `observationHashes[${index}]`),
        ),
        ...(value.newObservationHashes ?? []).flatMap((hash, index) =>
          refs(hash, 'opaque', `newObservationHashes[${index}]`),
        ),
        ...(value.finalDelivery ?? []).flatMap((delivery, index) =>
          refs(delivery.outputHash, 'model-output', `finalDelivery[${index}].outputHash`),
        ),
      ]);
    }
    case 'work-disclosure': {
      const value = z
        .strictObject({
          taskId: Id,
          scopeId: Id,
          operationId: Id,
          hashes: z.array(Hash),
          reason: Text,
        })
        .parse(raw);
      return result(
        value.hashes.flatMap((hash, index) => refs(hash, 'opaque', `hashes[${index}]`)),
      );
    }
    case 'integration-assembly': {
      const value = z
        .strictObject({
          taskId: Id,
          workspaceRevisionHash: Hash,
          inputManifestHash: Hash,
          scopeId: Id,
          candidateArtifactHash: Hash,
          sequence: Count,
          inputVersion: Count,
          contractVersion: Count,
          authorizationVersion: Count,
        })
        .parse(raw);
      return result([
        ...refs(value.workspaceRevisionHash, 'workspace-revision', 'workspaceRevisionHash'),
        ...refs(value.inputManifestHash, 'project-manifest', 'inputManifestHash'),
        ...refs(value.candidateArtifactHash, 'work-proposal', 'candidateArtifactHash'),
      ]);
    }
    case 'composition-validation': {
      const value = Validation.parse(raw);
      return result(
        [
          ...refs(value.reportHash, 'composition-report', 'reportHash'),
          ...refs(value.checkerHash, 'opaque', 'checkerHash'),
          ...refs(value.workspaceRevisionHash, 'workspace-revision', 'workspaceRevisionHash'),
          ...refs(value.dossierHash, 'research-dossier', 'dossierHash'),
        ],
        [],
        link('execution-job', value.jobId, 'jobId'),
      );
    }
    case 'scope-object-grant': {
      const value = ScopeObjectGrantSchema.parse(raw);
      return result([
        ...refs(
          value.object.version,
          value.object.kind === 'candidate' ? 'work-proposal' : 'opaque',
          'object.version',
        ),
        ...refs(value.candidateHash, 'work-proposal', 'candidateHash'),
      ]);
    }
    default:
      return undefined;
  }
}
export function planningArtifactRetentionPolicy(format: string, raw: unknown) {
  if (format === 'work-plan') return result(planEdges(PlanBody.parse(raw)));
  if (format === 'work-actions') return result(actionEdges(ActionChoices.parse(raw)));
  if (format === 'composition-report') {
    const value = CompositionReportSchema.parse(raw);
    return result([
      ...refs(value.workspaceRevisionHash, 'workspace-revision', 'workspaceRevisionHash'),
      ...refs(value.dossierHash, 'research-dossier', 'dossierHash'),
      ...value.inputs.flatMap((item, index) =>
        refs(item.artifactHash, 'opaque', `inputs[${index}].artifactHash`),
      ),
    ]);
  }
  return undefined;
}
