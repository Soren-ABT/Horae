import { ManagerReplySchema } from '../../contracts/src/context-management.js';
import { readingReportArtifactRetention } from './retention-context-reading.js';
import { contextRetrievalArtifactRetention } from './retention-context-retrieval.js';
import { compactionArtifactRetention } from './retention-context-compaction.js';
import { referencedArtifacts, retentionResult } from './retention-user-common.js';
import { managerContextArtifactRetention } from './retention-context-packet.js';

function managerProposal(raw: unknown) {
  const value = ManagerReplySchema.parse(raw);
  return retentionResult(
    referencedArtifacts(value, [
      ['reads.*.expectedArtifactHash', 'opaque'],
      ['summaries.*.replacesSummaryHash', 'opaque'],
      ['memoryUpdates.*.expectedVersion', 'task-memory-version'],
      ['memoryUpdates.*.sources.*.artifactHash', 'opaque'],
      ['memoryUpdates.*.details.procedureHash', 'procedure-definition'],
      ['memoryUpdates.*.details.bindings.*.sourceHashes.*', 'opaque'],
      ['memoryUpdates.*.details.preference.statedBySourceHash', 'opaque'],
      ['procedureProposals.*.sourceHashes.*', 'opaque'],
      ['experienceProposals.*.sourceRefs.*.artifactHash', 'opaque'],
      ['experienceProposals.*.sourceVersion', 'memory-source'],
      ['readingAnalyses.*.artifactHash', 'opaque'],
    ]),
  );
}
export function contextArtifactRetentionPolicy(format: string, raw: unknown) {
  return (
    (format === 'context-manager-proposal' ? managerProposal(raw) : undefined) ??
    managerContextArtifactRetention(format, raw) ??
    readingReportArtifactRetention(format, raw) ??
    contextRetrievalArtifactRetention(format, raw) ??
    compactionArtifactRetention(format, raw)
  );
}
