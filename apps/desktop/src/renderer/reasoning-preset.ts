import type { RunPresetVersion } from '../../../../packages/contracts/src/navigation.js';
import type { ReasoningExecutionDraft } from './reasoning-draft.js';

/** A saved reasoning setup routes a local unit; it never creates or replaces a root task. */
export function reasoningExecutionFromPreset(
  preset: RunPresetVersion,
): ReasoningExecutionDraft | null {
  if (preset.purpose !== 'REASONING') return null;
  const slot = (value: RunPresetVersion['primary']) => ({
    connectionId: value.modelBinding.connectionId,
    connectionRevision: value.modelBinding.connectionRevision,
    priceProfile: value.priceProfile,
    maxOutputTokens: value.maxOutputTokens,
  });
  if (preset.collaboration.kind === 'SINGLE' || preset.collaboration.kind === 'PAIRED')
    return { kind: 'SINGLE', model: slot(preset.primary) };
  return null;
}
