import { modelRecommendation } from '../../../../../packages/contracts/src/model-recommendation.js';
import type {
  ApiConnectionSummary,
  ModelEntrySummary,
} from '../../../../../packages/contracts/src/model-resources.js';
import { defaultContextTokens, parseContextTokens } from '../context-token-fields.js';

export type ModelEditorValues = {
  contextTokens: string;
  maxOutputTokens: number;
  nativeTools: boolean;
};

// Derive untouched fields from the current ID, even when the user is still typing it.
export function modelEditorDefaults(
  connection: ApiConnectionSummary,
  model: string,
  initial: ModelEntrySummary | undefined,
  edits: Partial<ModelEditorValues>,
) {
  const preset = modelRecommendation(connection, model);
  const source = initial ?? preset;
  const values = {
    contextTokens: String(source?.capabilities.contextTokens ?? defaultContextTokens),
    maxOutputTokens: source?.maxOutputTokens ?? 8192,
    nativeTools: source?.capabilities.nativeTools ?? false,
    ...edits,
  };
  const recommended = preset && {
    contextTokens: String(preset.capabilities.contextTokens),
    maxOutputTokens: preset.maxOutputTokens,
    nativeTools: preset.capabilities.nativeTools,
  };
  const matches =
    !!preset &&
    parseContextTokens(values.contextTokens) === preset.capabilities.contextTokens &&
    values.maxOutputTokens === preset.maxOutputTokens &&
    values.nativeTools === preset.capabilities.nativeTools;
  return { ...values, recommended, matches };
}
