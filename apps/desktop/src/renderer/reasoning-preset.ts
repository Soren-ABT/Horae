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
  if (preset.collaboration.kind === 'SINGLE')
    return { kind: 'SINGLE', model: slot(preset.primary) };
  if (preset.collaboration.kind !== 'PAIRED' || preset.collaboration.rounds > 4) return null;
  return {
    kind: 'SEQUENTIAL_REVIEW',
    solver: slot(preset.primary),
    critic: slot(preset.collaboration.reviewer),
    synthesis: { reuse: 'SOLVER' },
    rounds: preset.collaboration.rounds,
    note: `推理配置：${preset.name} · v${preset.revision}`,
  };
}
