import { HoraeError } from '../../contracts/src/index.js';
import { reasoningAlternatives } from '../../contracts/src/reasoning-pool.js';
import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import { estimateReservation } from '../../providers/src/billing.js';
import type { ReasoningHost } from './reasoning-state.js';

/** Route only affordable candidates. Availability and account capacity still belong to the router. */
export function complementaryReasoningSlot(
  host: Pick<ReasoningHost, 'reasoningPool' | 'poolSlot'>,
  taskId: string,
  scopeId: string,
  workUnitId: string,
  first: CollaborationSlot,
  maxSeatCost: number,
) {
  const pool = host.reasoningPool?.(taskId);
  if (!pool) return null;
  for (const candidate of reasoningAlternatives(pool, first)) {
    if (
      candidate.slot.priceProfile.unit !== first.priceProfile.unit ||
      estimateReservation(candidate.slot.priceProfile).reserveMicroUsd > maxSeatCost
    )
      continue;
    try {
      const slot = host.poolSlot?.(taskId, scopeId, workUnitId, candidate.modelEntryId);
      if (slot) return { slot, modelEntryId: candidate.modelEntryId };
    } catch (error) {
      if (
        !(error instanceof HoraeError) ||
        ![
          'LOCKED_MODEL_UNAVAILABLE',
          'ROLE_POOL_UNAVAILABLE',
          'RESOURCE_REVOKED',
          'MODEL_ACCOUNT_BUSY',
        ].includes(error.code)
      )
        throw error;
    }
  }
  return null;
}
