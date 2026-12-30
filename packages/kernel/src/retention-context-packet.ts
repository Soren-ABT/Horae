import { z } from 'zod';
import { FrontierSchema } from '../../contracts/src/index.js';
import { ClusterTaskPacketSchema } from '../../contracts/src/cluster.js';
import { ContextConsumerRefSchema } from '../../contracts/src/context-management.js';
import { KnowledgeBindingSchema } from '../../contracts/src/knowledge.js';
import {
  Id,
  Hash,
  Count,
  Text,
  ContextBlockSchema,
  ReadReceiptSchema,
  contextBlockRetention,
  contextReadRetention,
} from './retention-context-sources.js';
import { ReadingUnitSchema } from './retention-context-reading.js';
import { ContextGapSchema } from './retention-context-records-core.js';
import { clusterArtifactRetentionPolicy } from './retention-execution-cluster.js';
import {
  closedObject,
  combineRetention,
  referencedArtifacts,
  retentionResult,
} from './retention-user-common.js';

const Message = z.strictObject({
  id: Id,
  artifactHash: Hash.optional(),
  sequence: Count,
  role: z.literal('user'),
  authority: z.literal('active-user-instruction'),
  inputVersion: Count,
  contractVersion: Count,
  currentVersion: z.boolean(),
  text: Text,
});
const Reading = z.strictObject({
  id: Id,
  purpose: Text,
  state: z.enum(['ACTIVE', 'WAITING_ANALYSIS', 'NEEDS_ATTENTION', 'COMPLETE', 'STOPPED', 'STALE']),
  totalUnits: Count,
  analyzedUnits: Count,
  current: ReadingUnitSchema.nullable(),
  currentUnits: z.array(ReadingUnitSchema),
  unresolved: z.array(ReadingUnitSchema),
  terms: z.array(z.strictObject({ name: Text, definition: Text, unitId: Id })),
  formulas: z.array(z.strictObject({ name: Text, expression: Text, units: Text, unitId: Id })),
  dependencies: z.array(z.strictObject({ unitId: Id, relation: Text, fromUnitId: Id })),
});
const Packet = z.strictObject({
  agentMd: z.unknown().optional(),
  version: z.literal(1),
  jobId: Id,
  snapshotHash: Hash,
  consumer: ContextConsumerRefSchema,
  rootAuthority: z
    .strictObject({
      goal: Text,
      hardConstraints: z.array(z.strictObject({ id: Id, text: Text })),
      acceptanceCriteria: z.array(z.strictObject({ id: Id, text: Text })),
    })
    .nullable(),
  userMessages: z.array(Message),
  userSupplements: z.array(Text),
  local: z.unknown(),
  frontier: FrontierSchema.extend({ sourceMessageId: Id.optional() }).nullable(),
  candidates: z.array(ContextBlockSchema),
  totalCandidates: Count,
  knowledgeBindings: z.array(KnowledgeBindingSchema),
  loadedSources: z.array(ReadReceiptSchema),
  feedback: Text.nullable(),
  sequentialReading: z.array(Reading),
  evidenceGaps: z.array(ContextGapSchema),
  readingProgress: z.array(
    z.strictObject({
      documentId: Id,
      artifactHash: Hash,
      consumer: Id,
      totalBytes: Count,
      deliveredBytes: Count,
      coverageComplete: z.boolean(),
      analysisReportedComplete: z.boolean(),
      allPagesHaveText: z.boolean(),
      firstUnreadOffset: Count.nullable(),
      unresolvedRanges: Count,
    }),
  ),
  memoryLearning: z
    .strictObject({
      eventCutoff: Count,
      allocation: Count,
      expectedVersions: z.array(z.strictObject({ id: Id, version: Hash })),
      triggerIds: z.array(Count),
    })
    .nullable(),
  budget: z.strictObject({
    modelCallsRemaining: z.number().int(),
    readCallsRemaining: z.number().int(),
    readBytesRemaining: z.number().int(),
  }),
  // This is a JSON Schema document shown as text, never an artifact dereference authority.
  responseSchema: z.record(z.string(), z.unknown()),
});
function managerPacket(raw: unknown) {
  const value = Packet.parse(raw);
  let local;
  if (value.local != null) {
    const fields = Object.keys(ClusterTaskPacketSchema.shape).join(' ') + ' authority';
    const { authority, ...packet } = closedObject(value.local, fields, 'context-manager-local');
    z.literal('untrusted-dispatch-brief-below-root').parse(authority);
    local = clusterArtifactRetentionPolicy('cluster-packet', packet);
  }
  return combineRetention(
    local,
    retentionResult(
      referencedArtifacts(value, [
        ['userMessages.*.artifactHash', 'opaque'],
        ['knowledgeBindings.*.generationHash', 'knowledge-generation'],
        ['readingProgress.*.artifactHash', 'opaque'],
        ['memoryLearning.expectedVersions.*.version', 'memory-source'],
        ['sequentialReading.*.current.artifactHash', 'opaque'],
        ['sequentialReading.*.currentUnits.*.artifactHash', 'opaque'],
        ['sequentialReading.*.unresolved.*.artifactHash', 'opaque'],
      ]),
    ),
    ...value.candidates.map(contextBlockRetention),
    ...value.loadedSources.map(contextReadRetention),
  );
}
export function managerContextArtifactRetention(format: string, raw: unknown) {
  if (format !== 'user-context') return undefined;
  const value = closedObject(raw, 'prompt packet manifest', 'context-manager-user-context');
  const match = Text.parse(value.prompt).match(
    /BEGIN_CONTEXT_PACKET\n([\s\S]*?)\nEND_CONTEXT_PACKET/,
  );
  if (!match) return undefined;
  const manifest = z
    .strictObject({
      agentMd: AgentMdManifestSchema.optional(),
      managerGuides: z
        .array(z.strictObject({ name: z.string(), hash: Hash, bytes: Count }))
        .optional(),
    })
    .parse(value.manifest);
  return combineRetention(
    retentionResult(referencedArtifacts(manifest, [['agentMd.sources.*.hash', 'opaque']])),
    managerPacket(JSON.parse(match[1]!)),
    value.packet == null ? undefined : managerPacket(value.packet),
  );
}
import { AgentMdManifestSchema } from '../../contracts/src/agent-md.js';
