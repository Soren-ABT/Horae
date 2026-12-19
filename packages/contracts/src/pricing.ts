import { z } from 'zod';
import { DEFAULT_MODEL_CONTEXT_TOKENS, MAX_BUDGET_UNITS } from './limits.js';

/** No built-in prices. Every rate is rational microUSD per one million tokens. */
const Integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const Rate = z.strictObject({ numerator: Integer, denominator: Integer.min(1) });
const Rates = z.strictObject({
  input: Rate,
  cachedInput: Rate,
  output: Rate,
  cacheWriteShort: Rate,
  cacheWriteLong: Rate,
});
export const MonetaryPriceProfileSchema = z
  .strictObject({
    id: z.string().min(1).max(128),
    revision: Integer.min(1),
    provider: z.enum(['openai', 'anthropic', 'google']),
    model: z.string().min(1).max(200),
    usageProfile: z.enum([
      'openai-responses-text-v1',
      'anthropic-messages-text-v1',
      'google-generate-content-text-v1',
      'openai-embeddings-v1',
    ]),
    currency: z.literal('USD'),
    unit: z.literal('microUSD'),
    requestShape: z.enum([
      'text-single-standard-no-tools-v1',
      'native-client-tools-v1',
      'embedding-v1',
      'vision-text-v1',
    ]),
    rates: Rates,
    fixedRequestMicroUsd: Integer.max(MAX_BUDGET_UNITS),
    inputTokenCeiling: Integer,
    /** Includes all billable reasoning/output, not merely visible text. */
    outputTokenCeiling: Integer,
    provenance: z.strictObject({
      kind: z.enum(['user-configured', 'documented-tariff', 'test-fixture']),
      reference: z.string().min(1).max(2048),
    }),
  })
  .superRefine((profile, context) => {
    if (!profile.usageProfile.startsWith(profile.provider + '-'))
      context.addIssue({ code: 'custom', message: 'Provider and usage profile must match' });
    if (
      profile.provider === 'google' &&
      (profile.rates.cacheWriteShort.numerator !== 0 ||
        profile.rates.cacheWriteLong.numerator !== 0)
    )
      context.addIssue({
        code: 'custom',
        message: 'Google cache storage/write billing is unsupported',
      });
  });
/** Explicit request allowance. No monetary rate or zero-dollar claim is implied. */
export const CallProfileSchema = z
  .strictObject({
    id: MonetaryPriceProfileSchema.shape.id,
    revision: MonetaryPriceProfileSchema.shape.revision,
    provider: MonetaryPriceProfileSchema.shape.provider,
    model: MonetaryPriceProfileSchema.shape.model,
    usageProfile: MonetaryPriceProfileSchema.shape.usageProfile,
    requestShape: MonetaryPriceProfileSchema.shape.requestShape,
    inputTokenCeiling: MonetaryPriceProfileSchema.shape.inputTokenCeiling,
    outputTokenCeiling: MonetaryPriceProfileSchema.shape.outputTokenCeiling,
    provenance: MonetaryPriceProfileSchema.shape.provenance,
    unit: z.literal('modelCalls'),
  })
  .superRefine((profile, context) => {
    if (!profile.usageProfile.startsWith(profile.provider + '-'))
      context.addIssue({ code: 'custom', message: 'Provider and usage profile must match' });
  });
export const PriceProfileSchema = z.union([MonetaryPriceProfileSchema, CallProfileSchema]);
export type ParsedMonetaryProfile = z.infer<typeof MonetaryPriceProfileSchema>;
export type ParsedProfile = z.infer<typeof PriceProfileSchema>;
export type ReadonlyDeep<T> = T extends object
  ? { readonly [K in keyof T]: ReadonlyDeep<T[K]> }
  : T;
export type PriceProfile = ReadonlyDeep<ParsedProfile>;
export type MonetaryPriceProfile = ReadonlyDeep<ParsedMonetaryProfile>;
export type CallProfile = ReadonlyDeep<z.infer<typeof CallProfileSchema>>;

export function createCallProfile(input: {
  id: string;
  provider: ParsedProfile['provider'];
  model: string;
  maxOutputTokens: number;
  inputTokenCeiling?: number;
  nativeTools?: boolean;
  requestShape?: z.infer<typeof MonetaryPriceProfileSchema>['requestShape'];
}): CallProfile {
  const usage = {
    openai: 'openai-responses-text-v1',
    anthropic: 'anthropic-messages-text-v1',
    google: 'google-generate-content-text-v1',
  } as const;
  return CallProfileSchema.parse({
    id: input.id,
    revision: 1,
    provider: input.provider,
    model: input.model,
    usageProfile:
      input.requestShape === 'embedding-v1' ? 'openai-embeddings-v1' : usage[input.provider],
    unit: 'modelCalls',
    requestShape:
      input.requestShape ??
      (input.nativeTools ? 'native-client-tools-v1' : 'text-single-standard-no-tools-v1'),
    inputTokenCeiling: input.inputTokenCeiling ?? DEFAULT_MODEL_CONTEXT_TOKENS,
    outputTokenCeiling: input.maxOutputTokens,
    provenance: {
      kind: 'user-configured',
      reference: 'Request allowance; monetary price not configured',
    },
  });
}

/** Provider-native usage classification shared by persisted plans and adapters. */
export type BillingUnknownReason =
  | 'NON_TERMINAL'
  | 'PROFILE_MISMATCH'
  | 'MISSING_OR_INVALID_USAGE'
  | 'UNSUPPORTED_DIMENSION'
  | 'INCONSISTENT_USAGE'
  | 'AMBIGUOUS_CACHE_TTL'
  | 'AMOUNT_OUT_OF_RANGE';
export type BillingResult =
  | {
      status: 'KNOWN';
      costMicroUsd: number;
      source: 'reported-usage-price-estimate';
      profileHash: string;
      unit: 'microUSD';
      /** Decimal strings retain exact counters without unsafe numeric addition. */
      tokens: Record<keyof ParsedMonetaryProfile['rates'], string>;
      exceedsDeclaredTokenCeiling: boolean;
    }
  | {
      status: 'UNPRICED';
      costMicroUsd: null;
      reason: 'PRICE_NOT_CONFIGURED';
      unit: 'modelCalls';
      profileHash: string;
    }
  | {
      status: 'UNKNOWN';
      costMicroUsd: null;
      reason: BillingUnknownReason;
      profileHash: string;
      exactCalculatedMicroUsd?: string;
    };
