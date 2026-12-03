import { z } from 'zod';
import { ReasoningReportInputSchema } from '../../contracts/src/reasoning-assist.js';
import { DialogueReportSchema } from '../../contracts/src/reasoning-dialogue.js';
import { KnowledgeBindingSchema } from '../../contracts/src/knowledge.js';
import { Count, Hash, Id, Text, result, link } from './retention-execution-types.js';
import {
  reasoningEdges as edges,
  reasoningCheckReferences,
  reasoningHandoffReferences,
} from './retention-reasoning-references.js';
import { reasoningContextRetentionPolicy } from './retention-reasoning-context.js';
import * as S from './retention-reasoning-schemas.js';

const NamedText = z.strictObject({ id: Id, text: Text });
const HistoryEntry = z.strictObject({
  id: Id,
  kind: z.enum(['message', 'tool', 'attachment', 'report', 'material', 'scope']),
  artifactHash: Hash.nullable(),
  label: Text,
  sequence: z.number().finite().nullable(),
  role: z.enum(['user', 'assistant']).optional(),
  associationId: Id.optional(),
  originalArtifactHash: Hash.optional(),
  knowledge: z.strictObject({ binding: KnowledgeBindingSchema, documentId: Id }).optional(),
  scopedToolId: Id.optional(),
});
const DialogueHistory = z.strictObject({
  version: z.literal(1),
  taskId: Id,
  authorizationVersion: Count,
  ruleFingerprint: Hash,
  root: z.strictObject({
    goal: Text,
    hardConstraints: z.array(NamedText),
    acceptanceCriteria: z.array(NamedText),
  }),
  entries: z.array(HistoryEntry),
  materials: z.array(HistoryEntry),
  project: z
    .strictObject({
      manifestHash: Hash,
      workspaceId: Id.optional(),
      snapshotId: Id.optional(),
    })
    .nullable(),
  scope: z.strictObject({ id: Id, planId: Id, epoch: Count, packetHash: Hash }).optional(),
  importGaps: z.array(
    z.strictObject({
      state: z.enum(['COMPLETE', 'PARTIAL']),
      omittedToolBlocks: Count,
      missingParents: Count,
      omittedAttachments: Count,
    }),
  ),
});

export function reasoningArtifactRetentionPolicy(format: string, raw: unknown) {
  if (format === 'reasoning-dialogue-history') {
    const value = DialogueHistory.parse(raw);
    return result([
      ...edges(value.project?.manifestHash, 'project-manifest', 'project.manifestHash'),
      ...edges(value.scope?.packetHash, 'opaque', 'scope.packetHash'),
      ...(['entries', 'materials'] as const).flatMap((field) =>
        value[field].flatMap((entry, index) => [
          ...edges(
            entry.artifactHash,
            entry.kind === 'report'
              ? 'reasoning-dialogue-report'
              : entry.kind === 'tool'
                ? 'user-tool-result'
                : 'opaque',
            `${field}[${index}].artifactHash`,
          ),
          ...edges(entry.originalArtifactHash, 'opaque', `${field}[${index}].originalArtifactHash`),
          ...edges(
            entry.knowledge?.binding.generationHash,
            'knowledge-generation',
            `${field}[${index}].knowledge.binding.generationHash`,
          ),
        ]),
      ),
    ]);
  }
  if (format === 'reasoning-dialogue-report') {
    const value = DialogueReportSchema.parse(raw);
    return result([
      ...(value.unreviewedInputs ?? []).flatMap((entry, index) =>
        edges(entry.artifactHash, 'opaque', `unreviewedInputs[${index}].artifactHash`),
      ),
      ...edges(value.verification?.artifactHash, 'model-output', 'verification.artifactHash'),
      ...value.snapshots.flatMap((snapshot, index) =>
        edges(
          snapshot.snapshotHash,
          'reasoning-dialogue-history',
          `snapshots[${index}].snapshotHash`,
        ),
      ),
      ...value.points.flatMap((point, index) =>
        edges(point.artifactHash, 'model-output', `points[${index}].artifactHash`),
      ),
      ...value.replies.flatMap((reply, index) =>
        edges(reply.artifactHash, 'model-output', `replies[${index}].artifactHash`),
      ),
    ]);
  }
  if (format === 'reasoning-report') {
    ReasoningReportInputSchema.parse(raw);
    return result();
  }
  if (format === 'reasoning-config') {
    const value = S.Config.parse(raw);
    const target =
      value.target.kind === 'ROOT'
        ? []
        : edges(
            value.target.artifactHash,
            value.target.kind === 'CANDIDATE' ? 'model-output' : 'opaque',
            'target.artifactHash',
          );
    return {
      ...result(target),
      snapshots: [{ kind: 'user-root', id: value.taskId, value: value.root, path: 'root' }],
    };
  }
  if (format === 'reasoning-execution-config') {
    S.ExecutionPlanBody.parse(raw);
    return result();
  }
  if (format === 'reasoning-check') return reasoningCheckReferences(S.CheckBody.parse(raw));
  if (format === 'reasoning-handoff') return reasoningHandoffReferences(S.HandoffBody.parse(raw));
  if (format === 'reasoning-adoption') {
    const value = S.AdoptionBody.parse(raw);
    return result([], [], link('reasoning-handoff', value.handoffId, 'handoffId'));
  }
  if (format === 'reasoning-disposition') {
    const value = S.DispositionBody.parse(raw);
    return result(edges(value.reportArtifactHash, 'reasoning-report', 'reportArtifactHash'));
  }
  if (format === 'reasoning-auto-trigger') {
    const value = S.TriggerArtifact.parse(raw);
    return result(
      value.sourceArtifactHashes.flatMap((hash, index) =>
        edges(hash, 'model-output', `sourceArtifactHashes[${index}]`),
      ),
    );
  }
  if (format === 'reasoning-policy') {
    S.PolicyBody.parse(raw);
    return result();
  }
  return reasoningContextRetentionPolicy(format, raw);
}
