import type { MonetaryPriceProfile } from '../../../../packages/contracts/src/pricing.js';

function decimal(value: string): { numerator: bigint; denominator: bigint } | null {
  if (!/^(0|[1-9]\d{0,9})(\.\d{1,12})?$/.test(value.trim())) return null;
  const [whole, fraction = ''] = value.trim().split('.');
  return { numerator: BigInt(whole! + fraction), denominator: 10n ** BigInt(fraction.length) };
}
/** Parse money without binary rounding or treating an empty/unknown amount as zero. */
export function usdToMicroUsd(value: string): number | null {
  const parts = decimal(value);
  if (!parts) return null;
  const scaled = parts.numerator * 1_000_000n;
  if (scaled % parts.denominator !== 0n) return null;
  const amount = scaled / parts.denominator;
  return amount <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(amount) : null;
}
export function usdPerMillionRate(value: string): MonetaryPriceProfile['rates']['input'] | null {
  const parts = decimal(value);
  if (!parts) return null;
  let numerator = parts.numerator * 1_000_000n;
  let denominator = parts.denominator;
  let left = numerator,
    right = denominator;
  while (right !== 0n) {
    const remainder = left % right;
    left = right;
    right = remainder;
  }
  numerator /= left;
  denominator /= left;
  if (numerator > BigInt(Number.MAX_SAFE_INTEGER) || denominator > BigInt(Number.MAX_SAFE_INTEGER))
    return null;
  return { numerator: Number(numerator), denominator: Number(denominator) };
}
