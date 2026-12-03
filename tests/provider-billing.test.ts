import { describe, expect, it } from 'vitest';
import {
  createPriceProfile,
  estimateReservation,
  settleUsage,
  type UsageSample,
} from '../packages/providers/src/billing.js';

function profile(provider: 'openai' | 'anthropic' | 'google' = 'openai') {
  const names = {
    openai: 'openai-responses-text-v1',
    anthropic: 'anthropic-messages-text-v1',
    google: 'google-generate-content-text-v1',
  };
  const rate = (numerator: number) => ({ numerator, denominator: 1 });
  return {
    id: 'synthetic-tariff',
    revision: 1,
    provider,
    model: 'test-model',
    usageProfile: names[provider],
    currency: 'USD',
    unit: 'microUSD',
    requestShape: 'text-single-standard-no-tools-v1',
    rates: {
      input: rate(2_000_000),
      cachedInput: rate(500_000),
      output: rate(6_000_000),
      cacheWriteShort: rate(provider === 'google' ? 0 : 3_000_000),
      cacheWriteLong: rate(provider === 'google' ? 0 : 4_000_000),
    },
    fixedRequestMicroUsd: 0,
    inputTokenCeiling: 100,
    outputTokenCeiling: 15,
    provenance: { kind: 'test-fixture', reference: 'synthetic values, not live provider prices' },
  };
}
function usage(provider: 'openai' | 'anthropic' | 'google'): any {
  if (provider === 'openai')
    return {
      input_tokens: 100,
      output_tokens: 10,
      total_tokens: 110,
      input_tokens_details: {
        cached_tokens: 20,
        cache_write_tokens: 30,
        cache_write_tokens_details: { ttl_30m_tokens: 10, ttl_12h_tokens: 20 },
      },
      output_tokens_details: { reasoning_tokens: 7 },
    };
  if (provider === 'anthropic')
    return {
      input_tokens: 50,
      output_tokens: 10,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 30,
      cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
      output_tokens_details: { thinking_tokens: 7 },
      server_tool_use: null,
      service_tier: 'standard',
      speed: 'standard',
      inference_geo: null,
    };
  return {
    promptTokenCount: 100,
    cachedContentTokenCount: 20,
    candidatesTokenCount: 10,
    thoughtsTokenCount: 5,
    toolUsePromptTokenCount: 0,
    totalTokenCount: 115,
  };
}
function sample(
  provider: UsageSample['provider'] = 'openai',
  nativeUsage = usage(provider),
): UsageSample {
  return {
    provider,
    model: 'test-model',
    terminal: true,
    requestShape: 'text-single-standard-no-tools-v1',
    nativeUsage,
  };
}

describe('versioned microUSD calculation, not provider invoices', () => {
  it('accepts the installed Google SDK standard tier literal and rejects premium tiers', () => {
    expect(
      settleUsage(
        profile('google'),
        sample('google', { ...usage('google'), serviceTier: 'standard' }),
      ).status,
    ).toBe('KNOWN');
    for (const serviceTier of ['priority', 'flex', 'STANDARD'])
      expect(
        settleUsage(profile('google'), sample('google', { ...usage('google'), serviceTier }))
          .status,
      ).toBe('UNKNOWN');
  });
  it('detaches and deeply freezes profiles, and hashes exact configuration revisions', () => {
    const input = profile();
    const frozen = createPriceProfile(input);
    input.rates.input.numerator = 0;
    expect(frozen.rates.input.numerator).toBe(2_000_000);
    expect(Object.isFrozen(frozen.rates.input)).toBe(true);
    expect(() => {
      (frozen.rates.input as any).numerator = 0;
    }).toThrow();
    expect(estimateReservation(frozen).profileHash).not.toBe(
      estimateReservation({ ...frozen, revision: 2 }).profileHash,
    );
  });
  it('uses the most expensive input category and never self-attests a monetary bound', () => {
    const result = estimateReservation(profile());
    expect(result).toMatchObject({
      reserveMicroUsd: 490,
      unit: 'microUSD',
      guarantee: 'internal-allocation',
      externalValidationRequired: true,
    });
    expect(() => createPriceProfile({ ...profile(), provenUpperBound: true })).toThrow();
    expect(
      estimateReservation({
        ...profile(),
        provenance: { kind: 'documented-tariff', reference: 'claimed-by-caller' },
      }).guarantee,
    ).toBe('internal-allocation');
  });
  it.each(['openai', 'anthropic', 'google'] as const)(
    'prices %s native usage without cached/reasoning double counting',
    (provider) => {
      const result = settleUsage(profile(provider), sample(provider));
      expect(result).toMatchObject({
        status: 'KNOWN',
        costMicroUsd: provider === 'google' ? 260 : 280,
        source: 'reported-usage-price-estimate',
        exceedsDeclaredTokenCeiling: false,
      });
      if (result.status === 'KNOWN')
        expect(result.tokens.output).toBe(provider === 'google' ? '15' : '10');
    },
  );
  it('rounds the rational total once, retaining fractional rates and a fixed request fee', () => {
    const input = profile();
    input.rates.input = { numerator: 1_000_000, denominator: 3 };
    input.rates.output = { numerator: 1_000_000, denominator: 3 };
    input.fixedRequestMicroUsd = 2;
    const nativeUsage = {
      input_tokens: 1,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 1,
      total_tokens: 2,
    };
    expect(settleUsage(input, sample('openai', nativeUsage))).toMatchObject({
      status: 'KNOWN',
      costMicroUsd: 3,
    });
  });
  it.each(['openai', 'anthropic', 'google'] as const)(
    'never settles provisional or missing %s usage',
    (provider) => {
      expect(
        settleUsage(profile(provider), { ...sample(provider), terminal: false }),
      ).toMatchObject({ status: 'UNKNOWN', costMicroUsd: null, reason: 'NON_TERMINAL' });
      expect(settleUsage(profile(provider), sample(provider, null))).toMatchObject({
        status: 'UNKNOWN',
        costMicroUsd: null,
      });
    },
  );
  it.each([undefined, null, -1, 1.2, Number.MAX_SAFE_INTEGER + 1, NaN])(
    'keeps invalid/missing cache count %s unknown',
    (invalid) => {
      const raw = usage('openai');
      raw.input_tokens_details.cached_tokens = invalid;
      expect(settleUsage(profile(), sample('openai', raw))).toMatchObject({
        status: 'UNKNOWN',
        reason: 'MISSING_OR_INVALID_USAGE',
      });
    },
  );
  it.each(['openai', 'anthropic'] as const)(
    'requires explicit TTL counts for %s cache writes',
    (provider) => {
      const raw = usage(provider);
      if (provider === 'openai') raw.input_tokens_details.cache_write_tokens_details = null;
      else raw.cache_creation = null;
      expect(settleUsage(profile(provider), sample(provider, raw))).toMatchObject({
        status: 'UNKNOWN',
        reason: 'AMBIGUOUS_CACHE_TTL',
      });
    },
  );
  it('rejects inconsistent OpenAI subsets and totals rather than producing negative charges', () => {
    for (const change of [
      (raw: any) => {
        raw.input_tokens_details.cached_tokens = 99;
      },
      (raw: any) => {
        raw.input_tokens_details.cache_write_tokens_details.ttl_12h_tokens = 21;
      },
      (raw: any) => {
        raw.total_tokens = 109;
      },
      (raw: any) => {
        raw.output_tokens_details.reasoning_tokens = 11;
      },
    ]) {
      const raw = usage('openai');
      change(raw);
      expect(settleUsage(profile(), sample('openai', raw))).toMatchObject({
        status: 'UNKNOWN',
        reason: 'INCONSISTENT_USAGE',
      });
    }
  });
  it('does not infer missing Gemini thoughts or tool counts from the aggregate total', () => {
    for (const field of [
      'thoughtsTokenCount',
      'toolUsePromptTokenCount',
      'cachedContentTokenCount',
    ]) {
      const raw = usage('google');
      delete raw[field];
      expect(settleUsage(profile('google'), sample('google', raw))).toMatchObject({
        status: 'UNKNOWN',
        reason: 'MISSING_OR_INVALID_USAGE',
      });
    }
    const raw = usage('google');
    raw.totalTokenCount = 110;
    expect(settleUsage(profile('google'), sample('google', raw))).toMatchObject({
      status: 'UNKNOWN',
      reason: 'INCONSISTENT_USAGE',
    });
  });
  it('allows absent observational reasoning breakdown when the inclusive output total is known', () => {
    for (const provider of ['openai', 'anthropic'] as const) {
      const raw = usage(provider);
      raw.output_tokens_details = null;
      expect(settleUsage(profile(provider), sample(provider, raw))).toMatchObject({
        status: 'KNOWN',
        costMicroUsd: 280,
      });
    }
  });
  it('requires supplied Gemini modality details to agree with the corresponding aggregate', () => {
    const raw = { ...usage('google'), promptTokensDetails: [{ modality: 'TEXT', tokenCount: 99 }] };
    expect(settleUsage(profile('google'), sample('google', raw))).toMatchObject({
      status: 'UNKNOWN',
      reason: 'INCONSISTENT_USAGE',
    });
    raw.promptTokensDetails[0]!.tokenCount = 100;
    expect(settleUsage(profile('google'), sample('google', raw))).toMatchObject({
      status: 'KNOWN',
      costMicroUsd: 260,
    });
  });
  it('rejects unmodeled dimensions, hosted tools, media and nonstandard service tiers', () => {
    const cases: Array<[UsageSample['provider'], any]> = [
      ['openai', { ...usage('openai'), unmodeled_fee: 0 }],
      ['anthropic', { ...usage('anthropic'), service_tier: 'batch' }],
      ['anthropic', { ...usage('anthropic'), speed: 'fast' }],
      ['anthropic', { ...usage('anthropic'), inference_geo: 'us' }],
      [
        'anthropic',
        {
          ...usage('anthropic'),
          server_tool_use: { web_search_requests: 1, web_fetch_requests: 0 },
        },
      ],
      ['google', { ...usage('google'), toolUsePromptTokenCount: 1 }],
      [
        'google',
        { ...usage('google'), candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 10 }] },
      ],
    ];
    for (const [provider, raw] of cases)
      expect(settleUsage(profile(provider), sample(provider, raw))).toMatchObject({
        status: 'UNKNOWN',
        reason: 'UNSUPPORTED_DIMENSION',
      });
  });
  it('rejects a profile/sample binding mismatch and incompatible pricing schema', () => {
    expect(settleUsage(profile(), { ...sample(), model: 'other' })).toMatchObject({
      status: 'UNKNOWN',
      reason: 'PROFILE_MISMATCH',
    });
    expect(settleUsage(profile(), { ...sample(), requestShape: 'multimodal' })).toMatchObject({
      status: 'UNKNOWN',
      reason: 'PROFILE_MISMATCH',
    });
    expect(() => createPriceProfile({ ...profile(), provider: 'google' })).toThrow();
    expect(() => createPriceProfile({ ...profile(), unit: 'USD' })).toThrow();
    expect(() =>
      createPriceProfile({
        ...profile(),
        rates: { ...profile().rates, input: { numerator: 1, denominator: 0 } },
      }),
    ).toThrow();
  });
  it('preserves observed over-bound cost rather than clipping it to the declared ceiling', () => {
    const input = { ...profile(), inputTokenCeiling: 1, outputTokenCeiling: 1 };
    const result = settleUsage(input, sample());
    expect(result).toMatchObject({
      status: 'KNOWN',
      costMicroUsd: 280,
      exceedsDeclaredTokenCeiling: true,
    });
    expect(estimateReservation(input).reserveMicroUsd).toBe(10);
  });
  it('uses BigInt before conversion and returns exact diagnostics if the ledger cannot represent cost', () => {
    const input = profile();
    input.rates.input.numerator = Number.MAX_SAFE_INTEGER;
    input.inputTokenCeiling = Number.MAX_SAFE_INTEGER;
    expect(() => estimateReservation(input)).toThrow('AMOUNT_OUT_OF_RANGE');
    const raw = {
      input_tokens: Number.MAX_SAFE_INTEGER,
      output_tokens: 0,
      total_tokens: Number.MAX_SAFE_INTEGER,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    };
    const result = settleUsage(input, sample('openai', raw));
    expect(result).toMatchObject({
      status: 'UNKNOWN',
      costMicroUsd: null,
      reason: 'AMOUNT_OUT_OF_RANGE',
    });
    if (result.status === 'UNKNOWN') {
      const exact = (BigInt(Number.MAX_SAFE_INTEGER) ** 2n + 999_999n) / 1_000_000n;
      expect(result.exactCalculatedMicroUsd).toBe(exact.toString());
    }
  });
  it('accepts the exact ledger limit without floating-point loss', () => {
    const input = profile();
    for (const rate of Object.values(input.rates)) rate.numerator = 0;
    input.fixedRequestMicroUsd = 1_000_000_000_000;
    expect(estimateReservation(input).reserveMicroUsd).toBe(1_000_000_000_000);
    expect(settleUsage(input, sample())).toMatchObject({
      status: 'KNOWN',
      costMicroUsd: 1_000_000_000_000,
    });
    input.rates.input.numerator = 1;
    expect(() => estimateReservation(input)).toThrow('AMOUNT_OUT_OF_RANGE');
    expect(settleUsage(input, sample())).toMatchObject({
      status: 'UNKNOWN',
      exactCalculatedMicroUsd: '1000000000001',
    });
  });
});
