import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type {
  ModelExecutionRecord,
  RealModelBinding,
} from '../../contracts/src/model-execution.js';
import { ModelRequestArtifactSchema } from '../../contracts/src/model-execution.js';
import type { EvaluationReport } from '../../contracts/src/runtime-learning.js';
import type { EvaluationTrialReceipt } from './evaluation-trials.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { contextParts } from './context-candidates.js';
import { ModelResourceAuthority } from './model-resources.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
export const RoleCalibrationInputSchema = z.strictObject({
  reportHash: z.string().regex(/^[a-f0-9]{64}$/),
  taskFamily: z.string().min(1).max(128),
  role: z.enum(['EXECUTOR', 'COMMANDER', 'REASONING', 'CONTEXT']),
  modelKey: z.string().regex(/^[a-f0-9]{64}$/),
  toolsHash: z.string().regex(/^[a-f0-9]{64}$/),
  surfaceHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  capabilityHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  contextPolicyHash: z.string().regex(/^[a-f0-9]{64}$/),
  maxOutputTokens: z.number().int().positive(),
});
export function capabilityModelKey(binding: RealModelBinding) {
  return hash({
    provider: binding.provider,
    model: binding.model,
    parameters: binding.parameters ?? null,
    adapterProfile: binding.adapterProfile,
  });
}
export function executionRoleFacts(
  store: Store,
  artifacts: ArtifactStore,
  task: Task,
  execution: ModelExecutionRecord,
) {
  let names: string[] | null = null;
  let surfaceHash: string | null = null;
  let capabilityHash: string | null = null;
  try {
    const { packet } = contextParts(
      JSON.parse(artifacts.read(execution.contextArtifactHash!).toString('utf8')),
    );
    if (packet.toolSurface) {
      surfaceHash = packet.toolSurface.surfaceHash;
      capabilityHash = packet.toolSurface.capabilityHash;
      names = packet.toolSurface.grantedTools;
      if (execution.binding.adapterProfile === 'native-client-tools-v1') {
        surfaceHash = null;
        const { request } = ModelRequestArtifactSchema.parse(
          JSON.parse(artifacts.read(execution.requestArtifactHash).toString('utf8')),
        );
        if (request.native) {
          const { provider, body } = request.native;
          const config = body.config as { tools?: unknown } | undefined;
          const declarations = provider === 'google' ? config?.tools : body.tools;
          surfaceHash = hash({
            provider,
            mode: packet.toolSurface.mode,
            declarations: declarations ?? [],
          });
        }
      }
    } else if (Array.isArray(packet.allowedTools)) names = packet.allowedTools;
    else {
      const collect = (v: unknown): string[] => {
        if (!v || typeof v !== 'object') return [];
        const node = v as Record<string, any>;
        return [
          ...(typeof node.properties?.name?.const === 'string' ? [node.properties.name.const] : []),
          ...Object.values(node).flatMap(collect),
        ];
      };
      names = collect(packet.availableToolCallSchema);
    }
  } catch {
    /* A legacy receipt with unknown tool conditions cannot calibrate routing. */
  }
  const role = execution.contextJobId
    ? 'CONTEXT'
    : execution.consumer?.workUnitId
      ? 'REASONING'
      : execution.consumer?.scopeId
        ? 'EXECUTOR'
        : execution.originRuntime?.architecture === 'ULTRA'
          ? 'COMMANDER'
          : 'EXECUTOR';
  const contextPolicyHash = execution.consumer?.runId
    ? (store.getRecord<{ policyHash: string }>('runtime-run-policy', execution.consumer.runId)
        ?.policyHash ?? null)
    : null;
  return {
    taskFamily: task.mode,
    role,
    modelKey: capabilityModelKey(execution.binding),
    toolsHash: names === null ? null : hash([...new Set(names)].sort()),
    surfaceHash,
    capabilityHash,
    contextPolicyHash,
    maxOutputTokens: execution.maxOutputTokens,
  };
}
/** Confirmed task-level evidence is conditional on role, tools, effort and frozen context policy. */
export class RoleCalibrationAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  confirm(raw: unknown) {
    const input = RoleCalibrationInputSchema.parse(raw),
      report = this.store.getRecord<EvaluationReport>('evaluation-report', input.reportHash);
    if (
      !report ||
      canonicalJson(report) !== this.artifacts.read(input.reportHash).toString('utf8') ||
      !report.runBound ||
      report.purpose !== 'MODEL_QUALITY' ||
      report.split !== 'CONFIRMATION' ||
      !report.eligibleForDefault ||
      !report.protocolPassed ||
      report.criticalRegressions.length ||
      report.lower95 <= 0
    )
      throw new HoraeError(
        'ROLE_CALIBRATION_UNCONFIRMED',
        'Use a real independently confirmed report that passed the existing quality gate',
      );
    const outcomes = report.outcomes.filter((o) => o.policyHash === report.candidateHash);
    const receipts = outcomes.map((o) =>
      this.store.getRecord<EvaluationTrialReceipt>('evaluation-trial-receipt', o.receiptHash),
    );
    const { reportHash, ...conditions } = input;
    if (
      !receipts.length ||
      receipts.some(
        (r) =>
          !r ||
          !r.models.some((m) => m.roleFacts?.role === input.role) ||
          r.models
            .filter((m) => m.roleFacts?.role === input.role)
            .some((m) => {
              const {
                surfaceHash: recordedSurface,
                capabilityHash: recordedCapability,
                ...facts
              } = m.roleFacts!;
              const surfaceHash = recordedSurface ?? null,
                capabilityHash = recordedCapability ?? null;
              return (
                canonicalJson({
                  ...facts,
                  ...(input.surfaceHash ? { surfaceHash } : {}),
                  ...(input.capabilityHash ? { capabilityHash } : {}),
                }) !== canonicalJson(conditions) ||
                (surfaceHash !== null &&
                  (input.surfaceHash === undefined || input.capabilityHash === undefined))
              );
            }),
      )
    )
      throw new HoraeError(
        'ROLE_CALIBRATION_CONDITIONS',
        'Every confirmation trial must record this exact model, effort, role, tool and context condition',
      );
    const value = {
      ...input,
      samples: new Set(receipts.map((r) => r!.trial.id)).size,
      failures: outcomes
        .filter((o) => o.status !== 'PASS')
        .map((o) => ({ caseId: o.caseId, status: o.status })),
      outcomeLevel: 'TASK_CONDITIONAL' as const,
      lower95: report.lower95,
      confirmed: true,
    };
    const version = this.artifacts.put(canonicalJson(value)).hash;
    this.store.putRecord('role-calibration', version, { ...value, version });
    return { ...value, version };
  }
  suggestions(task: Task) {
    const resources = new ModelResourceAuthority(this.store, this.artifacts).snapshot(task.id),
      policyHash = new HarnessPolicyAuthority(this.store, this.artifacts).current(task.id).hash;
    const confirmed = this.store
      .listRecords<
        z.infer<typeof RoleCalibrationInputSchema> & {
          samples: number;
          failures: unknown[];
          confirmed: boolean;
          version: string;
        }
      >('role-calibration')
      .filter(
        (p) => p.confirmed && p.taskFamily === task.mode && p.contextPolicyHash === policyHash,
      );
    return (resources?.pools ?? []).flatMap((pool) =>
      pool.members.flatMap((m) =>
        confirmed
          .filter(
            (p) =>
              p.modelKey === capabilityModelKey(m.slot.modelBinding) &&
              p.maxOutputTokens === m.slot.maxOutputTokens &&
              (p.role === pool.role ||
                (p.role === 'EXECUTOR' &&
                  ['LARGE_EXECUTOR', 'SMALL_EXECUTOR'].includes(pool.role))),
          )
          .map((p) => ({
            modelEntryId: m.modelEntryId,
            pool: pool.role,
            ...p,
            instruction:
              'Conditional advice only: match toolsHash and surfaceHash to the planned request; explicit model locks take precedence. An unknown tool surface cannot calibrate a v6 request.',
          })),
      ),
    );
  }
}
