import { z } from 'zod';

/** Explicit, bounded generation settings; credentials and transport never belong here. */
export const ModelParametersSchema = z.strictObject({
  temperature: z.number().finite().min(0).max(2).optional(),
  topP: z.number().finite().min(0).max(1).optional(),
  topK: z.number().int().min(1).max(1_000_000).optional(),
  thinking: z.enum(['enabled', 'disabled', 'adaptive']).optional(),
  thinkingBudgetTokens: z.number().int().min(1024).max(1_000_000).optional(),
  reasoningEffort: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  requestReasoningSummary: z.boolean().optional(),
});
export type ModelParameters = z.infer<typeof ModelParametersSchema>;

export function resolveModelParameters(
  defaults: ModelParameters | undefined,
  overrides: ModelParameters | undefined,
): ModelParameters {
  const result = { ...defaults, ...overrides };
  if (overrides?.thinking && overrides.thinking !== 'enabled') delete result.thinkingBudgetTokens;
  return ModelParametersSchema.parse(result);
}

export function modelParameterIssue(
  provider: 'openai' | 'anthropic' | 'google',
  parameters: ModelParameters | undefined,
): string | null {
  const value = parameters ?? {};
  if (provider !== 'openai' && value.requestReasoningSummary !== undefined)
    return 'Reasoning summary requests require OpenAI Responses.';
  if (provider === 'openai') {
    if (value.topK !== undefined) return 'OpenAI Responses does not support Top-K.';
    if (value.thinking !== undefined || value.thinkingBudgetTokens !== undefined)
      return 'Use reasoning effort for OpenAI Responses.';
    if (value.reasoningEffort === 'max') return 'Use xhigh rather than max for OpenAI Responses.';
  }
  if (provider === 'anthropic') {
    if (value.reasoningEffort === 'minimal' || value.reasoningEffort === 'xhigh')
      return 'Anthropic effort must be low, medium, high or max.';
    if (value.thinkingBudgetTokens !== undefined && value.thinking !== 'enabled')
      return 'A thinking token budget requires enabled thinking.';
  }
  if (provider === 'google') {
    if (value.reasoningEffort !== undefined || value.thinking === 'adaptive')
      return 'These thinking options are not available for this Google adapter.';
    if (value.thinkingBudgetTokens !== undefined && value.thinking !== 'enabled')
      return 'A thinking token budget requires enabled thinking.';
  }
  return null;
}
