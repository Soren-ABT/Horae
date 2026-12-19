import type { ProviderKind } from './types.js';

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function sum(...values: unknown[]) {
  let total = 0;
  for (const value of values) {
    const n = typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return;
    total += n;
  }
  return Number.isSafeInteger(total) ? total : undefined;
}

/** Display counters only. Never use these optional observations to loosen admission or billing. */
export function reportedUsage(provider: ProviderKind, raw: unknown) {
  const usage = record(raw);
  let input: number | undefined;
  let output: number | undefined;
  let reasoning: number | undefined;
  let cachedInput: number | undefined;
  switch (provider) {
    case 'anthropic':
      cachedInput = sum(usage.cache_read_input_tokens);
      input = sum(
        usage.input_tokens,
        usage.cache_read_input_tokens ?? 0,
        usage.cache_creation_input_tokens ?? 0,
      );
      output = sum(usage.output_tokens);
      reasoning = sum(
        record(usage.output_tokens_details).thinking_tokens ?? usage.reasoning_tokens,
      );
      break;
    case 'openai':
      // Cached tokens and reasoning are already subsets of the reported totals.
      input = sum(usage.input_tokens);
      cachedInput = sum(record(usage.input_tokens_details).cached_tokens);
      output = sum(usage.output_tokens);
      reasoning = sum(record(usage.output_tokens_details).reasoning_tokens);
      break;
    case 'google':
      cachedInput = sum(usage.cachedContentTokenCount);
      input = sum(usage.promptTokenCount, usage.toolUsePromptTokenCount ?? 0);
      output = sum(usage.candidatesTokenCount, usage.thoughtsTokenCount ?? 0);
      reasoning = sum(usage.thoughtsTokenCount);
      break;
  }
  if (input === undefined || output === undefined || !Number.isSafeInteger(input + output)) return;
  return {
    input,
    output,
    ...(cachedInput !== undefined && cachedInput <= input ? { cachedInput } : {}),
    ...(reasoning !== undefined && reasoning <= output ? { reasoning } : {}),
  };
}
