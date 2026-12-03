/** Public problem contract, independent of model execution and checker answers. */
export const MODEL_REASONING_CRITERION = Object.freeze({
  id: 'induction-certificate',
  description:
    'Verify the nonnegative-integer sum theorem using a base case and an exact induction polynomial certificate.',
  checkerId: 'fixture.reasoning-induction',
});
export function reasoningCertificatePrompt(): string {
  return [
    'Prove that the sum of integers from 1 through n equals n*(n+1)/2 for every nonnegative integer n.',
    'Return one JSON object only, without Markdown, commentary, tools, or self-evaluation.',
    'Required object fields: fixture="reasoning-induction/v1", stage="complete", claim="sum_1_to_n", domain="nonnegative_integers", base, step, assumptions.',
    'base contains n, lhs, rhs for n=0 (the empty sum). Derive their numeric values.',
    'step contains lhsCoefficients and rhsCoefficients, each an array of three integers in descending order n^2, n, constant.',
    'For lhsCoefficients, expand 2*(S(n)+(n+1)) using the induction hypothesis 2*S(n)=n*(n+1).',
    'For rhsCoefficients, expand (n+1)*(n+2). Derive both coefficient arrays independently.',
    'assumptions must list exactly "induction_hypothesis". A separate checker will verify the certificate.',
  ].join('\n');
}
