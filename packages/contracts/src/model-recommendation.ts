import type { ApiConnectionRecord } from './model-resources.js';

type Endpoint = Pick<ApiConnectionRecord, 'provider' | 'endpoint' | 'backend'>;

export function isDeepSeekAnthropic(connection: Endpoint) {
  return (
    connection.provider === 'anthropic' &&
    !connection.backend &&
    URL.parse(connection.endpoint)?.href.replace(/\/$/u, '') ===
      'https://api.deepseek.com/anthropic'
  );
}

/** Suggested settings, never a capability probe or an override of saved values. */
export function modelRecommendation(connection: Endpoint, model: string) {
  if (!isDeepSeekAnthropic(connection)) return;
  if (!['deepseek-flash', 'deepseek-v4-pro'].includes(model.trim())) return;
  return {
    capabilities: { contextTokens: 1_048_576, nativeTools: true },
    maxOutputTokens: 32_768,
  };
}
