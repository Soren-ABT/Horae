import { z } from 'zod';
import { FrontierSchema } from '../../contracts/src/index.js';
import { AgentMdManifestSchema } from '../../contracts/src/agent-md.js';
import {
  ReasoningConsumerSchema,
  ReasoningTargetSchema,
} from '../../contracts/src/reasoning-assist.js';
import { BilateralDialogueMarkerSchema } from '../../contracts/src/reasoning-dialogue.js';
import { ClusterTaskPacketSchema } from '../../contracts/src/cluster.js';
import { clusterArtifactRetentionPolicy } from './retention-execution-cluster.js';
import { Hash, Id, Count, Text, result } from './retention-execution-types.js';
import { reasoningEdges as edges } from './retention-reasoning-references.js';
import * as S from './retention-reasoning-schemas.js';
import { ReasoningHistoryWindowSchema } from './reasoning-history-window.js';

const FullRef = S.ArtifactRef.extend({ content: Text });
const HistoryBase = { stageId: Id, turnId: Id, artifactHash: Hash, epoch: Count, ordinal: Count };
const History = z.union([
  z.strictObject({
    ...HistoryBase,
    executionKind: z.literal('BILATERAL_DIALOGUE'),
    dialogue: BilateralDialogueMarkerSchema,
  }),
  z.strictObject({
    ...HistoryBase,
    executionKind: z.literal('SINGLE'),
    kind: z.enum(['progress', 'needs_input', 'candidate', 'recall', 'tool']),
  }),
  z.strictObject({
    ...HistoryBase,
    phase: z.enum(['SOLVE', 'CRITIQUE', 'SYNTHESIZE']),
    round: Count,
    role: z.enum(['SOLVER', 'CRITIC', 'SYNTHESIS']),
  }),
]);
const RecallPage = z.strictObject({
  stageId: Id,
  turnId: Id,
  artifactHash: Hash,
  offsetBytes: Count,
  endOffsetBytes: Count,
  totalBytes: Count,
  nextOffsetBytes: Count.nullable(),
  complete: z.boolean(),
  contentHash: Hash,
  content: Text,
  authority: z.literal('untrusted-historical-model-proposal'),
});
const ExecutionContext = S.ExecutionMarker.extend({
  rounds: Count,
  modelSource: z.strictObject({
    provider: Text,
    model: Text,
    connectionId: Id,
    connectionRevision: Count,
  }),
  candidate: FullRef.nullable(),
  review: FullRef.nullable(),
  initialCandidate: FullRef.nullable(),
});
const UnitContext = z.strictObject({
  singlePass: z.literal(true).optional(),
  localStageHistory: z.array(History).optional(),
  localHistoryWindow: ReasoningHistoryWindowSchema.optional(),
  localStageRecallPages: z.array(RecallPage).optional(),
  execution: ExecutionContext.optional(),
  taskId: Id,
  origin: z.enum(['MANUAL', 'AUTO']),
  consumer: ReasoningConsumerSchema.optional(),
  workUnitId: Id,
  epoch: Count,
  question: Text,
  target: ReasoningTargetSchema,
  targetContent: Text.nullable(),
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  frontier: FrontierSchema.nullable(),
  candidate: FullRef.nullable(),
  checks: z.array(S.Check),
  userMessages: z.array(S.UserMessage),
  sourceRunId: Id,
  readOnly: z.literal(true),
});
const AdviceContext = z.strictObject({
  taskId: Id,
  consumer: ReasoningConsumerSchema.optional(),
  workUnitId: Id,
  workUnitEpoch: Count,
  triggerId: Id,
  reportArtifactHash: Hash,
  reportContent: Text,
  candidateTurnId: Id,
  candidateArtifactHash: Hash,
  candidateContent: Text,
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  assurance: z.literal('UNVERIFIED_ADVISORY'),
  checkCoverage: z.literal('NONE'),
});
function unitContextReferences(value: z.infer<typeof UnitContext>) {
  return [
    ...(value.target.kind === 'ROOT'
      ? []
      : edges(
          value.target.artifactHash,
          value.target.kind === 'CANDIDATE' ? 'model-output' : 'opaque',
          'target.artifactHash',
        )),
    ...edges(value.candidate?.artifactHash, 'model-output', 'candidate.artifactHash'),
    ...edges(
      value.execution?.configArtifactHash,
      'reasoning-execution-config',
      'execution.configArtifactHash',
    ),
    ...edges(
      value.execution?.candidate?.artifactHash,
      'model-output',
      'execution.candidate.artifactHash',
    ),
    ...edges(
      value.execution?.review?.artifactHash,
      'model-output',
      'execution.review.artifactHash',
    ),
    ...edges(
      value.execution?.initialCandidate?.artifactHash,
      'model-output',
      'execution.initialCandidate.artifactHash',
    ),
    ...value.checks.flatMap((check, index) =>
      edges(check.artifactHash, 'reasoning-check', `checks[${index}].artifactHash`),
    ),
    ...value.userMessages.flatMap((message, index) =>
      edges(message.artifactHash, 'opaque', `userMessages[${index}].artifactHash`),
    ),
    ...(value.localHistoryWindow?.inputs ?? []).flatMap((input, index) =>
      edges(input.artifactHash, 'opaque', `localHistoryWindow.inputs[${index}].artifactHash`),
    ),
    ...(value.localHistoryWindow?.inputPages ?? []).flatMap((page, index) =>
      edges(page.artifactHash, 'opaque', `localHistoryWindow.inputPages[${index}].artifactHash`),
    ),
    ...(value.localHistoryWindow?.stages ?? []).flatMap((stage, index) =>
      edges(stage.artifactHash, 'model-output', `localHistoryWindow.stages[${index}].artifactHash`),
    ),
    ...(value.localStageHistory ?? []).flatMap((stage, index) => [
      ...edges(stage.artifactHash, 'model-output', `localStageHistory[${index}].artifactHash`),
      ...edges(
        'dialogue' in stage ? stage.dialogue.snapshotHash : undefined,
        'reasoning-dialogue-history',
        `localStageHistory[${index}].dialogue.snapshotHash`,
      ),
    ]),
    ...(value.localStageRecallPages ?? []).flatMap((stage, index) =>
      edges(stage.artifactHash, 'model-output', `localStageRecallPages[${index}].artifactHash`),
    ),
  ];
}
function adviceReferences(value: z.infer<typeof AdviceContext>) {
  return [
    ...edges(value.reportArtifactHash, 'reasoning-report', 'reportArtifactHash'),
    ...edges(value.candidateArtifactHash, 'model-output', 'candidateArtifactHash'),
  ];
}
const Packet = z.strictObject({
  version: z.literal(1),
  agentMd: z.unknown().optional(),
  taskId: Id,
  consumer: ReasoningConsumerSchema,
  readOnly: z.literal(true),
  task: ClusterTaskPacketSchema,
  frontier: FrontierSchema.nullable(),
  reasoning: UnitContext.optional(),
  advisory: AdviceContext.nullable().optional(),
});
export function reasoningContextRetentionPolicy(format: string, raw: unknown) {
  if (format !== 'user-context' || !raw || typeof raw !== 'object') return undefined;
  const prompt = (raw as Record<string, unknown>).prompt;
  if (typeof prompt !== 'string') return undefined;
  const marker = prompt.match(
    /BEGIN_SCOPED_REASONING_PACKET\n([\s\S]*?)\nEND_SCOPED_REASONING_PACKET/,
  );
  if (!marker) return undefined;
  const value = z
    .strictObject({
      prompt: Text,
      manifest: z.strictObject({
        promptHash: Hash,
        agentMd: AgentMdManifestSchema.optional(),
        consumer: ReasoningConsumerSchema,
        reasoning: UnitContext.optional(),
        reasoningAutoAdvisory: AdviceContext.nullable().optional(),
      }),
      packet: Packet.optional(),
    })
    .parse(raw);
  const packet = Packet.parse(value.packet ?? JSON.parse(marker[1]!));
  const task = clusterArtifactRetentionPolicy('cluster-packet', packet.task)!;
  return result(
    [
      ...task.edges,
      ...(value.manifest.agentMd?.sources ?? []).flatMap((ref, i) =>
        edges(ref.hash, 'opaque', `manifest.agentMd.sources[${i}].hash`),
      ),
      ...(packet.reasoning ? unitContextReferences(packet.reasoning) : []),
      ...(packet.advisory ? adviceReferences(packet.advisory) : []),
      ...(value.manifest.reasoning ? unitContextReferences(value.manifest.reasoning) : []),
      ...(value.manifest.reasoningAutoAdvisory
        ? adviceReferences(value.manifest.reasoningAutoAdvisory)
        : []),
    ],
    task.blockers,
    task.records,
  );
}
