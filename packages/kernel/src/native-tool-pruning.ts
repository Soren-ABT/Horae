import { createHash } from 'node:crypto';
import type { ToolResultPruning } from '../../contracts/src/context-runtime.js';
import type { PriceProfile } from '../../contracts/src/pricing.js';
import type { NativeExchange } from '../../providers/src/native-conversation.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import { COMPACTION_LIMITS, pruneToolResult } from './compaction.js';

export function projectToolResults(input: {
  exchange: NativeExchange & { pointers: Record<string, string> };
  sourceOperationId: string;
  priceProfileHash: string;
  priceProfile?: PriceProfile | undefined;
  artifacts: ArtifactStore;
  pruning: ToolResultPruning[];
}): NativeExchange {
  const { exchange, artifacts, priceProfile, pruning } = input;
  return {
    user: exchange.user,
    completion: exchange.completion,
    results: exchange.results.map((result) => {
      const originalBytes = Buffer.byteLength(result.content);
      if (originalBytes <= COMPACTION_LIMITS.toolResultBytes) return result;
      const originalArtifactHash =
        exchange.pointers[result.callId] ?? artifacts.put(result.content).hash;
      const replacement = pruneToolResult(result.content, { artifactHash: originalArtifactHash });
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
