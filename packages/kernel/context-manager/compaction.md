# Compact and restore context

Determine whether the problem is capacity, repeated tool output or a mistaken approach. Remove recoverable, low-value bodies first. Retain valid native history. Propose `REBASE` only when the working state needs rebuilding.

A continuation summary should let the consumer resume correctly. Include the goal and progress, variables, units, quantifiers, formulas and exact sources, confirmed findings, hypotheses and unverified judgments, conflicts and counterexamples, failed approaches and their failure conditions, next action and originals to reread. Concision and keywords alone cannot establish completeness.

Keep prose short. Preserve exact content with `exactBlockIds`. Cite only actual receipts in `sourceReads`. Preserve tool effects, unfinished work and retractions.

Keep `restoreBlockIds` or another resolvable reference for each important removed item. If units, conditions or derivation links were lost, trace the summary to the smallest relevant original range, reread it and repair only the affected part.

- `REBASE` requires a `continuationSummaryId` in this reply's `selection` and restoration references. The kernel checks pending tools, native pairs, versions and budget, then creates a session. Reply text cannot reset this state.
- `CLEAR` lists obsolete optional `blockIds` and `restoreBlockIds`. The kernel keeps recovery locations and retires complete paired history containing those bodies. Never clear required material or select a cleared original in the same reply.

For repairs, include `replacesSummaryHash`, `repairGapId` and actual reread `sourceReads` in `summaries`. The kernel records both versions and ranges. A repair report cannot certify quality. Keep a gap for unresolved uncertainty.
