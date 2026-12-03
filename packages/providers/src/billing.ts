import { createHash } from 'node:crypto';
import { canonicalJson, MAX_BUDGET_UNITS } from '../../contracts/src/index.js';
import {
  PriceProfileSchema,
  type ParsedMonetaryProfile,
  type MonetaryPriceProfile,
  type ReadonlyDeep,
  type PriceProfile,
} from '../../contracts/src/pricing.js';
export { PriceProfileSchema, type PriceProfile } from '../../contracts/src/pricing.js';

function freeze<T extends object>(value: T): ReadonlyDeep<T> {
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') freeze(child);
  }
  return Object.freeze(value) as ReadonlyDeep<T>;
}
export function createPriceProfile(input: unknown): PriceProfile {
  return freeze(PriceProfileSchema.parse(input));
}
function hash(profile: PriceProfile): string {
  return createHash('sha256').update(canonicalJson(profile)).digest('hex');
}

type Fraction = { numerator: bigint; denominator: bigint };
function add(a: Fraction, b: Fraction): Fraction {
  return {
    numerator: a.numerator * b.denominator + b.numerator * a.denominator,
    denominator: a.denominator * b.denominator,
  };
}
function charge(tokens: bigint, rate: MonetaryPriceProfile['rates']['input']): Fraction {
  return {
    numerator: tokens * BigInt(rate.numerator),
    denominator: BigInt(rate.denominator) * 1_000_000n,
  };
}
function ceil(value: Fraction): bigint {
  return (value.numerator + value.denominator - 1n) / value.denominator;
}
function maxRate(rates: ReadonlyArray<MonetaryPriceProfile['rates']['input']>) {
  return rates.reduce((maximum, rate) =>
    BigInt(rate.numerator) * BigInt(maximum.denominator) >
    BigInt(maximum.numerator) * BigInt(rate.denominator)
      ? rate
      : maximum,
  );
}

export function estimateReservation(input: unknown): {
  reserveMicroUsd: number;
  profileHash: string;
  unit: 'microUSD' | 'modelCalls';
  guarantee: 'internal-allocation';
  externalValidationRequired: true;
  provenance: PriceProfile['provenance'];
} {
  const profile = createPriceProfile(input);
  if (profile.unit === 'modelCalls')
    return {
      reserveMicroUsd: 1,
      profileHash: hash(profile),
      unit: 'modelCalls',
      guarantee: 'internal-allocation',
      externalValidationRequired: true,
      provenance: profile.provenance,
    };
  const inputRate = maxRate([
    profile.rates.input,
    profile.rates.cachedInput,
    profile.rates.cacheWriteShort,
    profile.rates.cacheWriteLong,
  ]);
  const amount =
    ceil(
      add(
        charge(BigInt(profile.inputTokenCeiling), inputRate),
        charge(BigInt(profile.outputTokenCeiling), profile.rates.output),
      ),
    ) + BigInt(profile.fixedRequestMicroUsd);
  if (amount > BigInt(MAX_BUDGET_UNITS)) throw new Error('AMOUNT_OUT_OF_RANGE');
  // A caller-supplied ceiling/model/source string cannot attest a provider billing bound.
  return {
    reserveMicroUsd: Number(amount),
    profileHash: hash(profile),
    unit: 'microUSD',
    guarantee: 'internal-allocation',
    externalValidationRequired: true,
    provenance: profile.provenance,
  };
}

export interface UsageSample {
  provider: PriceProfile['provider'];
  model: string;
  requestShape: string;
  /** Trusted collector must establish terminality from native protocol, never from spool EOF. */
  terminal: boolean;
  nativeUsage: unknown;
}
export type { BillingUnknownReason, BillingResult } from '../../contracts/src/pricing.js';
import type { BillingUnknownReason, BillingResult } from '../../contracts/src/pricing.js';
class UsageProblem extends Error {
  constructor(readonly reason: BillingUnknownReason) {
    super(reason);
  }
}
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new UsageProblem('MISSING_OR_INVALID_USAGE');
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some((key) => !keys.includes(key)))
    throw new UsageProblem('UNSUPPORTED_DIMENSION');
  return result;
}
function count(value: unknown): bigint {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new UsageProblem('MISSING_OR_INVALID_USAGE');
  return BigInt(value);
}
function requireEqual(a: bigint, b: bigint): void {
  if (a !== b) throw new UsageProblem('INCONSISTENT_USAGE');
}
function requireSubset(subset: bigint, total: bigint): void {
  if (subset > total) throw new UsageProblem('INCONSISTENT_USAGE');
}
function optionalSubset(value: unknown, key: string, total: bigint): void {
  if (value === undefined || value === null) return; // Inclusive total remains authoritative.
  requireSubset(count(object(value, [key])[key]), total);
}
type Tokens = Record<keyof ParsedMonetaryProfile['rates'], bigint>;
function usageTokens(profile: MonetaryPriceProfile, raw: unknown): Tokens {
  if (profile.usageProfile === 'openai-embeddings-v1') {
    const usage = object(raw, ['prompt_tokens', 'total_tokens']);
    const input = count(usage.prompt_tokens);
    requireEqual(input, count(usage.total_tokens));
    return { input, output: 0n, cachedInput: 0n, cacheWriteShort: 0n, cacheWriteLong: 0n };
  }
  if (profile.provider === 'openai') {
    const usage = object(raw, [
      'input_tokens',
      'input_tokens_details',
      'output_tokens',
      'output_tokens_details',
      'total_tokens',
    ]);
    const input = count(usage.input_tokens);
    const output = count(usage.output_tokens);
    requireEqual(count(usage.total_tokens), input + output);
    optionalSubset(usage.output_tokens_details, 'reasoning_tokens', output);
    const details = object(usage.input_tokens_details, [
      'cached_tokens',
      'cache_write_tokens',
      'cache_write_tokens_details',
    ]);
    const cached = count(details.cached_tokens);
    const written = count(details.cache_write_tokens);
    requireSubset(cached + written, input);
    let short = 0n;
    let long = 0n;
    if (written > 0n || details.cache_write_tokens_details != null) {
      if (details.cache_write_tokens_details == null) throw new UsageProblem('AMBIGUOUS_CACHE_TTL');
      const ttl = object(details.cache_write_tokens_details, ['ttl_30m_tokens', 'ttl_12h_tokens']);
      short = count(ttl.ttl_30m_tokens);
      long = count(ttl.ttl_12h_tokens);
      requireEqual(short + long, written);
    }
    return {
      input: input - cached - written,
      cachedInput: cached,
      output,
      cacheWriteShort: short,
      cacheWriteLong: long,
    };
  }
  if (profile.provider === 'anthropic') {
    const usage = object(raw, [
      'input_tokens',
      'output_tokens',
      'cache_creation_input_tokens',
      'cache_read_input_tokens',
      'cache_creation',
      'output_tokens_details',
      'server_tool_use',
      'service_tier',
      'speed',
      'inference_geo',
    ]);
    // Only standard text requests are in this profile; unknown/nonstandard routing is not priced.
    if (usage.service_tier !== 'standard' || usage.speed !== 'standard')
      throw new UsageProblem('UNSUPPORTED_DIMENSION');
    // Region-specific tariffs are outside this version's standard/default request profile.
    if (usage.inference_geo !== undefined && usage.inference_geo !== null)
      throw new UsageProblem('UNSUPPORTED_DIMENSION');
    if (usage.server_tool_use != null) {
      const tools = object(usage.server_tool_use, ['web_fetch_requests', 'web_search_requests']);
      if (count(tools.web_fetch_requests) !== 0n || count(tools.web_search_requests) !== 0n)
        throw new UsageProblem('UNSUPPORTED_DIMENSION');
    }
    const input = count(usage.input_tokens);
    const output = count(usage.output_tokens);
    optionalSubset(usage.output_tokens_details, 'thinking_tokens', output);
    const cached = count(usage.cache_read_input_tokens);
    const written = count(usage.cache_creation_input_tokens);
    let short = 0n;
    let long = 0n;
    if (written > 0n || usage.cache_creation != null) {
      if (usage.cache_creation == null) throw new UsageProblem('AMBIGUOUS_CACHE_TTL');
      const ttl = object(usage.cache_creation, [
        'ephemeral_5m_input_tokens',
        'ephemeral_1h_input_tokens',
      ]);
      short = count(ttl.ephemeral_5m_input_tokens);
      long = count(ttl.ephemeral_1h_input_tokens);
      requireEqual(short + long, written);
    }
    return { input, cachedInput: cached, output, cacheWriteShort: short, cacheWriteLong: long };
  }
  const usage = object(raw, [
    'promptTokenCount',
    'cachedContentTokenCount',
    'candidatesTokenCount',
    'thoughtsTokenCount',
    'toolUsePromptTokenCount',
    'totalTokenCount',
    'promptTokensDetails',
    'cacheTokensDetails',
    'candidatesTokensDetails',
    'toolUsePromptTokensDetails',
    'trafficType',
    'serviceTier',
  ]);
  const modalityTotals = new Map<string, bigint>();
  for (const field of [
    'promptTokensDetails',
    'cacheTokensDetails',
    'candidatesTokensDetails',
    'toolUsePromptTokensDetails',
  ]) {
    if (usage[field] === undefined) continue;
    if (!Array.isArray(usage[field])) throw new UsageProblem('MISSING_OR_INVALID_USAGE');
    let total = 0n;
    for (const entry of usage[field]) {
      const modality = object(entry, ['modality', 'tokenCount']);
      if (modality.modality !== 'TEXT') throw new UsageProblem('UNSUPPORTED_DIMENSION');
      total += count(modality.tokenCount);
    }
    modalityTotals.set(field, total);
  }
  if (usage.trafficType !== undefined && usage.trafficType !== 'ON_DEMAND')
    throw new UsageProblem('UNSUPPORTED_DIMENSION');
  if (usage.serviceTier !== undefined && usage.serviceTier !== 'standard')
    throw new UsageProblem('UNSUPPORTED_DIMENSION');
  const input = count(usage.promptTokenCount);
  const cached = count(usage.cachedContentTokenCount);
  const candidates = count(usage.candidatesTokenCount);
  const thoughts = count(usage.thoughtsTokenCount);
  const tools = count(usage.toolUsePromptTokenCount);
  if (tools !== 0n) throw new UsageProblem('UNSUPPORTED_DIMENSION');
  requireSubset(cached, input);
  requireEqual(count(usage.totalTokenCount), input + candidates + thoughts + tools);
  for (const [field, total] of [
    ['promptTokensDetails', input],
    ['cacheTokensDetails', cached],
    ['candidatesTokensDetails', candidates],
    ['toolUsePromptTokensDetails', tools],
  ] as const) {
    const detail = modalityTotals.get(field);
    if (detail !== undefined) requireEqual(detail, total);
  }
  return {
    input: input - cached,
    cachedInput: cached,
    output: candidates + thoughts,
    cacheWriteShort: 0n,
    cacheWriteLong: 0n,
  };
}

/** Pure calculation. Caller must persist and authenticate the native usage/terminal evidence. */
export function settleUsage(input: unknown, sample: UsageSample): BillingResult {
  const profile = createPriceProfile(input);
  const profileHash = hash(profile);
  const unknown = (reason: BillingUnknownReason): BillingResult => ({
    status: 'UNKNOWN',
    costMicroUsd: null,
    reason,
    profileHash,
  });
  if (sample.terminal !== true) return unknown('NON_TERMINAL');
  if (
    sample.provider !== profile.provider ||
    sample.model !== profile.model ||
    sample.requestShape !== profile.requestShape
  )
    return unknown('PROFILE_MISMATCH');
  if (profile.unit === 'modelCalls')
    return {
      status: 'UNPRICED',
      costMicroUsd: null,
      reason: 'PRICE_NOT_CONFIGURED',
      unit: 'modelCalls',
      profileHash,
    };
  try {
    const tokens = usageTokens(profile, sample.nativeUsage);
    const keys = Object.keys(tokens) as Array<keyof Tokens>;
    const amount = ceil(
      keys.reduce((sum, key) => add(sum, charge(tokens[key], profile.rates[key])), {
        numerator: BigInt(profile.fixedRequestMicroUsd),
        denominator: 1n,
      }),
    );
    if (amount > BigInt(MAX_BUDGET_UNITS))
      return {
        status: 'UNKNOWN',
        costMicroUsd: null,
        reason: 'AMOUNT_OUT_OF_RANGE',
        profileHash,
        exactCalculatedMicroUsd: amount.toString(),
      };
    const inputTokens =
      tokens.input + tokens.cachedInput + tokens.cacheWriteShort + tokens.cacheWriteLong;
    return {
      status: 'KNOWN',
      costMicroUsd: Number(amount),
      source: 'reported-usage-price-estimate',
      profileHash,
      unit: 'microUSD',
      tokens: Object.fromEntries(keys.map((key) => [key, tokens[key].toString()])) as Record<
        keyof Tokens,
        string
      >,
      exceedsDeclaredTokenCeiling:
        inputTokens > BigInt(profile.inputTokenCeiling) ||
        tokens.output > BigInt(profile.outputTokenCeiling),
    };
  } catch (error) {
    if (error instanceof UsageProblem) return unknown(error.reason);
    throw error;
  }
}
