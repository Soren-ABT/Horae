import { z } from 'zod';
import { toolResultFormat, userToolArtifactRetention } from './retention-user-tools.js';
import { userKnowledgeArtifactRetention } from './retention-user-knowledge.js';
import { userResearchArtifactRetention } from './retention-user-research.js';
import { evidenceArtifactRetentionPolicy } from './retention-execution-evidence.js';
import { effectsArtifactRetentionPolicy } from './retention-execution-effects.js';
import { result } from './retention-execution-types.js';

/** Approval refusal is actor-local metadata; an allowed effect uses its complete family schema. */
export function scopeToolArtifactRetentionPolicy(format: string, raw: unknown) {
  if (!format.startsWith('scope-tool-result:')) return undefined;
  const family = toolResultFormat({ name: format.slice('scope-tool-result:'.length) });
  const refusal = z
    .strictObject({
      status: z.literal('INVALID_REQUEST'),
      scannedBytes: z.literal(0),
      payload: z.strictObject({
        kind: z.literal('error'),
        code: z.string().min(1),
        message: z.string(),
      }),
    })
    .safeParse(raw);
  if (refusal.success) return result();
  return (
    userToolArtifactRetention(family, raw) ??
    userKnowledgeArtifactRetention(family, raw) ??
    userResearchArtifactRetention(family, raw) ??
    evidenceArtifactRetentionPolicy(family, raw) ??
    effectsArtifactRetentionPolicy(family, raw) ??
    result([], ['UNSUPPORTED_SCOPE_TOOL_RESULT:' + family])
  );
}
