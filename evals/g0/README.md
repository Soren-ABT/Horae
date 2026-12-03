# G0 deterministic task packs

These four small, fixed packs test the runtime's evidence boundary. They are **mock protocol fixtures**, not demonstrations of an LLM coding, conducting research, proving new mathematics, or changing a real filesystem. They require no API keys, external services, arbitrary code execution, or host shell access.

The exported packs are in `packages/verification/src/task-packs.ts`. Hand-authored candidate examples are separate from the trusted checker gold in `gold.ts`; candidates cannot replace the registry or supply a successful verdict. `mockProposal` returns labelled fixture content only. `checkArtifact` returns `PASS`, `FAIL`, `INCONCLUSIVE`, or `HARNESS_ERROR`. A `PASS` remains a checker result: only the kernel may accept it after checking task/input versions, artifact integrity, coverage, and current ownership.

| Pack      | Fixed obligation                                                                 | Valid example                                                 | Invalid example                                  | Insufficient example                        |
| --------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------- |
| coding    | Preserve legacy cases and cover v2 prefix, empty and invalid-item cases          | All five result rows match the independent frozen table       | A required legacy case is absent                 | Two valid rows, explicitly partial          |
| research  | Report the frozen paired comparison accurately, including an unfavorable outcome | Means 13 and 12, delta -1, claim limited to the frozen sample | Reversed delta and unsupported superiority claim | Two observations and no summary             |
| reasoning | Certify sum(1..n) = n(n+1)/2 for nonnegative integer n                           | Base n=0 and permitted induction polynomial identity          | Matching but wrong polynomial coefficients       | Base only, no induction step                |
| general   | Preserve source, archive old note and add summary in the fixture snapshot        | All three final-state obligations                             | Protected source absent                          | Summary remains missing, explicitly partial |

## Frozen protocols

Coding accepts a **behavior table**, not executable source. Legacy array input preserves items. V2 accepts `{items, prefix}` and adds the prefix to each item. Expected status/body pairs are fixed for `legacy-empty`, `legacy-one`, `v2-prefix`, `v2-empty`, and `invalid-items`. Passing this fixture says nothing about a repository's actual implementation; G1 must run independent build/test verification in an isolated environment.

Research uses protocol `paired-score-comparison-v1` and dataset `frozen-four-pairs-v1`. Baseline scores are `[10,12,14,16]`; candidate scores are `[9,11,13,15]` for matched IDs `a,b,c,d`. The independent checker recomputes means and delta and checks raw observations against the frozen source. A negative outcome is a successful report. Statistical significance, population generalization, and scientific novelty are outside this fixture's claim.

Reasoning checks a deliberately narrow certificate grammar. The base is `S(0)=0`. Assuming the theorem at n, twice the next sum has coefficients `[1,3,2]` for `n(n+1)+2(n+1)`, equal to `(n+1)(n+2)`. The domain and induction hypothesis cannot change. This is not a general proof assistant; open argument without the fixed step remains inconclusive.

General checks a candidate snapshot containing source, old-note, and summary records. It does not claim to observe actual filesystem state. Real final-environment evidence in G1 must be produced by a trusted adapter, not supplied as a model assertion.

## Error and acceptance boundaries

- Known false, missing-required, duplicate, extra-field, or contradictory evidence yields `FAIL`. Explicitly incomplete but noncontradictory evidence yields `INCONCLUSIVE`.
- Unknown checker, invalid UTF-8/JSON, oversized artifact, or unexpected checker exception yields `HARNESS_ERROR`; none can become `PASS`.
- No artifact is evaluated as executable code. Payload fields such as `status: PASS`, `completed`, or `code` are rejected.
- Staleness, late owners, missing/corrupted stored artifacts, cancellation, and receipt-to-task binding are kernel/storage integration checks. These content checkers cannot establish those properties.
- The fixtures are public development cases. They are not hidden test data or evidence of held-out model performance.

`tests/verification.test.ts` checks all four statuses, legitimate negative research outcomes, data substitution, legacy regressions, proof-assumption changes, protected-state violations, and forged self-evaluation. Running the suite is required before reporting these checks as passed.
