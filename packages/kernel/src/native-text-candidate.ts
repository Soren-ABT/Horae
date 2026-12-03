import { canonicalJson } from '../../contracts/src/index.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import { hasNativeDialogueFunction } from './native-dialogue-control.js';
import { offeredDialogueTextGuard } from './native-dialogue-text.js';
import { normalizeNativeReportReceipt } from './native-report-receipt.js';

/** The recorder and the settling actor must derive the same candidate from the frozen response. */
export function nativeTextCandidate(request: ProviderRequest, json: string | null): string | null {
  if (json === null) return null;
  if (json.includes('"request_reasoning"') && hasNativeDialogueFunction(request.native)) {
    const text = JSON.parse(json);
    if (text.kind === 'request_reasoning') {
      const premise = offeredDialogueTextGuard(request);
      if (!premise || text.requestReasoning?.premiseVersion !== premise) return null;
      return canonicalJson({
        version: 1,
        kind: 'progress',
        message: '双助手讨论尚未发起。',
        frontier: {
          summary: 'Call the declared dialogue function to request independent judgments.',
          nextSteps: [],
          unresolved: [],
        },
      });
    }
  }
  return normalizeNativeReportReceipt(request, json);
}
