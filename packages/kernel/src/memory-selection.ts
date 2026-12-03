import type {
  MemoryConditions,
  MemoryDetails,
  MemorySelectionQuery,
} from '../../contracts/src/context-memory.js';
import { lexicalTokens } from '../../knowledge/src/text-blocks.js';

export function memoryUtility(
  entry: {
    content: string;
    conditions?: MemoryConditions;
    sources?: Array<{ artifactHash: string }>;
    sourceRefs?: Array<{ artifactHash: string }>;
    state?: string;
    details?: MemoryDetails;
  },
  query: MemorySelectionQuery,
) {
  const observed = new Map((query.conditions ?? []).map((c) => [c.name, c.value]));
  const conflicts = (entry.conditions ?? []).filter(
    (c) => observed.has(c.name) && observed.get(c.name) !== c.value,
  );
  const unknown = (entry.conditions ?? []).filter((c) => !observed.has(c.name));
  const terms = new Set(lexicalTokens(query.query));
  const words = new Set(
    lexicalTokens(
      [
        entry.content,
        ...(entry.details?.concepts ?? []),
        ...(entry.details?.aliases ?? []),
        ...(entry.details?.cues ?? []),
        ...(entry.details?.subgoals ?? []),
        ...(entry.details?.failureSignals ?? []),
        JSON.stringify(entry.details?.bindings ?? []),
      ].join(' '),
    ),
  );
  const matches = [...terms].filter((t) => words.has(t)).length;
  const sourceMatches = (entry.sources ?? entry.sourceRefs ?? []).filter((r) =>
    query.sourceHashes?.includes(r.artifactHash),
  ).length;
  return {
    relevance: matches + sourceMatches,
    status:
      entry.state === 'INVALIDATED'
        ? 'INVALIDATED'
        : conflicts.length
          ? 'CONDITION_MISMATCH'
          : unknown.length
            ? 'CONDITION_UNKNOWN'
            : 'APPLICABLE_TO_REPORTED_CONDITIONS',
    score: conflicts.length
      ? -10000
      : matches * 4 + sourceMatches * 8 + (entry.conditions?.length ?? 0) - unknown.length * 2,
    conflicts,
    unknown,
    authority:
      'Applicability to supplied conditions; not independent evidence that conditions hold.',
  };
}
