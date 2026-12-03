import { z } from 'zod';
import { Hash, Id, result, link } from './retention-execution-types.js';
import {
  reasoningEdges as edges,
  reasoningUnitReferences,
  reasoningCheckReferences,
  reasoningHandoffReferences,
  reasoningAdvisoryReferences,
} from './retention-reasoning-references.js';
import * as S from './retention-reasoning-schemas.js';

export const REASONING_RECORD_KINDS = [
  'reasoning-work-unit',
  'reasoning-current',
  'reasoning-execution-plan',
  'reasoning-stage',
  'reasoning-check',
  'reasoning-handoff',
  'reasoning-adoption',
  'reasoning-policy',
  'reasoning-auto-trigger',
  'reasoning-auto-advisory',
  'reasoning-auto-run',
  'reasoning-auto-evidence',
  'reasoning-yield',
  'reasoning-consumed',
] as const;
export function reasoningRecordRetentionPolicy(kind: string, _id: string, raw: unknown) {
  if (kind === 'reasoning-work-unit') return reasoningUnitReferences(S.WorkUnit.parse(raw));
  if (kind === 'reasoning-current') {
    const value = z.strictObject({ workUnitId: Id.nullable() }).parse(raw);
    return result([], [], link('reasoning-work-unit', value.workUnitId, 'workUnitId'));
  }
  if (kind === 'reasoning-execution-plan') {
    const value = S.ExecutionPlan.parse(raw);
    return result(
      edges(value.configArtifactHash, 'reasoning-execution-config', 'configArtifactHash'),
    );
  }
  if (kind === 'reasoning-stage') {
    const value = S.Stage.parse(raw);
    return result([
      ...edges(value.artifactHash, 'model-output', 'artifactHash'),
      ...edges(value.dialogue?.snapshotHash, 'reasoning-dialogue-history', 'dialogue.snapshotHash'),
      ...edges(
        value.execution?.configArtifactHash,
        'reasoning-execution-config',
        'execution.configArtifactHash',
      ),
    ]);
  }
  if (kind === 'reasoning-check') {
    const value = S.Check.extend({ taskId: Id, workUnitId: Id }).parse(raw);
    return result([
      ...edges(value.artifactHash, 'reasoning-check', 'artifactHash'),
      ...reasoningCheckReferences(value).edges,
    ]);
  }
  if (kind === 'reasoning-handoff') {
    const value = S.Handoff.parse(raw);
    return result([
      ...edges(value.artifactHash, 'reasoning-handoff', 'artifactHash'),
      ...reasoningHandoffReferences(value).edges,
    ]);
  }
  if (kind === 'reasoning-adoption') {
    const value = S.Adoption.parse(raw);
    return result(
      edges(value.artifactHash, 'reasoning-adoption', 'artifactHash'),
      [],
      link('reasoning-handoff', value.handoffId, 'handoffId'),
    );
  }
  if (kind === 'reasoning-policy') {
    const value = S.Policy.parse(raw);
    return result(edges(value.artifactHash, 'reasoning-policy', 'artifactHash'));
  }
  if (kind === 'reasoning-auto-trigger') {
    const value = S.Trigger.parse(raw);
    return result([
      ...edges(value.artifactHash, 'reasoning-auto-trigger', 'artifactHash'),
      ...value.sourceArtifactHashes.flatMap((hash, index) =>
        edges(hash, 'model-output', `sourceArtifactHashes[${index}]`),
      ),
    ]);
  }
  if (kind === 'reasoning-auto-advisory') return reasoningAdvisoryReferences(S.Advisory.parse(raw));
  if (kind === 'reasoning-auto-run' || kind === 'reasoning-auto-evidence') {
    const value = (
      kind === 'reasoning-auto-run'
        ? z.strictObject({ triggerId: Id, evidenceKey: Hash })
        : z.strictObject({ taskId: Id, triggerId: Id, runId: Id })
    ).parse(raw);
    return result([], [], link('reasoning-auto-trigger', value.triggerId, 'triggerId'));
  }
  if (kind === 'reasoning-yield') {
    const value = z
      .strictObject({
        operationId: Id,
        taskId: Id,
        workUnitId: Id,
        runId: Id,
        unusedAllocationReturned: z.literal(true),
      })
      .parse(raw);
    return result([], [], link('operation', value.operationId, 'operationId'));
  }
  if (kind === 'reasoning-consumed') {
    z.strictObject({
      taskId: Id,
      assurance: z.literal('ROOT_MODEL_DISPOSITION_NOT_PROOF').optional(),
    }).parse(raw);
    return result();
  }
  return undefined;
}
