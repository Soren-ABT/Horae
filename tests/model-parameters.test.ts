import { describe, expect, it } from 'vitest';
import { ModelParametersSchema } from '../packages/contracts/src/model-parameters.js';
import { ConnectionConfigSchema } from '../packages/providers/src/types.js';
import { buildRequest, createAdapter } from '../packages/providers/src/adapter.js';

const config = (provider: 'openai' | 'anthropic' | 'google', parameters?: unknown) =>
  ConnectionConfigSchema.parse({
    id: 'parameter-model',
    label: 'Configured model',
    provider,
    model: 'test-model',
    revision: 1,
    ...(parameters ? { parameters } : {}),
  });
const request = { prompt: 'Return the result.', maxOutputTokens: 8192 };

describe('explicit generation parameters travel through the native request', () => {
  it('does not let either caller input or the public adapter config alter frozen sampling', () => {
    const input = config('anthropic', { temperature: 0.2, topK: 10 });
    const adapter = createAdapter(input, { apiKey: 'OFFLINE-FAKE-KEY' });
    input.parameters!.temperature = 1.7;
    expect(() => {
      adapter.config.parameters!.temperature = 1.7;
    }).toThrow(TypeError);
    expect(buildRequest(adapter.config, request)).toMatchObject({ temperature: 0.2, top_k: 10 });
  });
  it('sends Anthropic sampling and thinking settings from the bound configuration', () => {
    expect(
      buildRequest(
        config('anthropic', {
          temperature: 0.4,
          topP: 0.9,
          topK: 20,
          thinking: 'enabled',
          thinkingBudgetTokens: 2048,
          reasoningEffort: 'high',
        }),
        request,
      ),
    ).toMatchObject({
      temperature: 0.4,
      top_p: 0.9,
      top_k: 20,
      thinking: { type: 'enabled', budget_tokens: 2048 },
      output_config: { effort: 'high' },
      max_tokens: 8192,
    });
  });
  it('maps Google sampling to its nested configuration without allowing more candidates', () => {
    expect(
      buildRequest(
        config('google', { temperature: 0, topP: 0.8, topK: 32, thinking: 'disabled' }),
        request,
      ),
    ).toMatchObject({
      config: {
        temperature: 0,
        topP: 0.8,
        topK: 32,
        thinkingConfig: { thinkingBudget: 0 },
        candidateCount: 1,
        maxOutputTokens: 8192,
      },
    });
  });
  it('maps OpenAI reasoning effort and preserves unset model defaults', () => {
    expect(
      buildRequest(config('openai', { reasoningEffort: 'high', topP: 0.95 }), request),
    ).toMatchObject({ reasoning: { effort: 'high' }, top_p: 0.95, max_output_tokens: 8192 });
    const body = buildRequest(config('anthropic'), request);
    expect(body).not.toHaveProperty('thinking');
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_k');
  });
  it('requests published summaries only for an opted-in Responses model', () => {
    const enabled = config('openai', { requestReasoningSummary: true });
    expect(buildRequest(enabled, request).reasoning).toEqual({ summary: 'auto' });
    expect(
      buildRequest(
        config('openai', { requestReasoningSummary: true, reasoningEffort: 'high' }),
        request,
      ).reasoning,
    ).toEqual({ summary: 'auto', effort: 'high' });
    expect(
      buildRequest({ ...enabled, backend: { kind: 'openai-chat' } }, request),
    ).not.toHaveProperty('reasoning');
    expect(
      buildRequest(config('openai', { requestReasoningSummary: false }), request),
    ).not.toHaveProperty('reasoning');
    expect(buildRequest(config('openai'), request)).not.toHaveProperty('reasoning');
    expect(() => config('anthropic', { requestReasoningSummary: true })).toThrow('Responses');
  });
  it('refuses unsupported protocol settings instead of silently dropping them', () => {
    expect(() => config('openai', { topK: 20 })).toThrow('Top-K');
    expect(() => config('anthropic', { thinking: 'disabled', thinkingBudgetTokens: 2048 })).toThrow(
      'enabled',
    );
    expect(() => config('google', { reasoningEffort: 'high' })).toThrow('not available');
    expect(() =>
      buildRequest(
        config('anthropic', { thinking: 'enabled', thinkingBudgetTokens: 8192 }),
        request,
      ),
    ).toThrow('smaller');
  });
  it('rejects transport, credential, output-limit and arbitrary request fields in model settings', () => {
    for (const field of ['apiKey', 'baseUrl', 'headers', 'fetch', 'maxOutputTokens', 'tools'])
      expect(ModelParametersSchema.safeParse({ [field]: 'not-authorized' }).success).toBe(false);
    expect(ModelParametersSchema.safeParse({ topK: 1.5 }).success).toBe(false);
    expect(ModelParametersSchema.safeParse({ temperature: Number.NaN }).success).toBe(false);
  });
});
