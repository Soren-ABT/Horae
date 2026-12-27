import { createHash } from 'node:crypto';
import type { ToolResultPruning } from '../../contracts/src/context-runtime.js';
import type { PriceProfile } from '../../contracts/src/pricing.js';
import type { NativeExchange } from '../../providers/src/native-conversation.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import { COMPACTION_LIMITS, pruneToolResult, type CompactionLimits } from './compaction.js';

export type ToolResultLimits = Pick<
  CompactionLimits,
  'toolResultBytes' | 'headBytes' | 'tailBytes'
>;

/** Ordered by fidelity. Leave room for the artifact pointer and the omitted-range notice. */
export const PRESSURE_LIMITS: readonly ToolResultLimits[] = [
  { toolResultBytes: 8 * 1024, headBytes: 3 * 1024, tailBytes: 1024 },
  { toolResultBytes: 2 * 1024, headBytes: 768, tailBytes: 256 },
];

export function projectToolResults(input: {
  exchange: NativeExchange & { pointers: Record<string, string> };
  sourceOperationId: string;
  priceProfileHash: string;
  priceProfile?: PriceProfile | undefined;
  artifacts: ArtifactStore;
  pruning: ToolResultPruning[];
  limits?: ToolResultLimits | undefined;
}): NativeExchange {
  const { exchange, artifacts, priceProfile, pruning, limits = COMPACTION_LIMITS } = input;
  return {
    user: exchange.user,
    completion: exchange.completion,
    results: exchange.results.map((result) => {
      const originalBytes = Buffer.byteLength(result.content);
      if (originalBytes <= limits.toolResultBytes) return result;
      const originalArtifactHash =
        exchange.pointers[result.callId] ?? artifacts.put(result.content).hash;
      const replacement = pruneToolResult(result.content, {
        artifactHash: originalArtifactHash,
        limits,
      });
      const { offsetBytes, lengthBytes } = replacement.ranges[0]!;
      const inputTokensBefore = Buffer.byteLength(JSON.stringify(result.content));
      const inputTokensAfter = Buffer.byteLength(JSON.stringify(replacement.content));
      const inputTokensSaved = inputTokensBefore - inputTokensAfter;
      const rate = priceProfile?.unit === 'microUSD' ? priceProfile.rates.input : null;
      const saved = rate
        ? Number(
            (BigInt(inputTokensSaved) * BigInt(rate.numerator)) /
              (BigInt(rate.denominator) * 1_000_000n),
          )
        : null;
      pruning.push({
        sourceOperationId: input.sourceOperationId,
        providerCallId: result.callId,
        originalArtifactHash,
        replacementDigest: createHash('sha256').update(replacement.content).digest('hex'),
        originalBytes,
        replacementBytes: Buffer.byteLength(replacement.content),
        headBytes: offsetBytes,
        tailBytes: originalBytes - offsetBytes - lengthBytes,
        estimate: {
          method: 'utf8-json-string-v1',
          inputTokensBefore,
          inputTokensAfter,
          inputTokensSaved,
          inputMicroUsdSaved: Number.isSafeInteger(saved) ? saved : null,
          priceProfileHash: input.priceProfileHash,
        },
      });
      return { ...result, content: replacement.content };
    }),
  };
}
