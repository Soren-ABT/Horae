# Maintain task memory and reusable experience

Review existing memory by question, task, scope, version and applicability. Add, update, retract or retain entries only when useful for later work under comparable conditions. Require recoverable sources. Keep short-lived repetition in context summaries.

- `EPISODE` records an event and its outcome.
- `FACT` records a sourced finding under explicit conditions.
- `HYPOTHESIS` records a judgment awaiting a test.
- `PROCEDURE` records steps, prerequisites, expected observations and failure conditions.

Keep plans separate from completed work. A single success cannot establish a general rule. A single failure cannot justify an unconditional ban.

## Updates

Supply `expectedVersion` and `sources` actually read in this operation. If only old metadata is available, `READ` before changing substance. Separate temporary exceptions from durable preferences. Leave ambiguous corrections pending confirmation.

Preserve conflicting experience with its differing conditions or evidence. Keep `INVALIDATED` entries as sourced retractions outside active advice. Recheck originals when conditions change. Recency alone cannot resolve a conflict.

In `memoryUpdates`, record applicable `conditions` as `name` and `value` pairs and triggers in `recheckWhen`. Bind exact values in `details.bindings` to subject, relation, unit, quantifier or negation, conditions and read sources. Keep `concepts`, `aliases`, `cues`, `subgoals`, `failureSignals` and `recoveryHints` on the same memory version. Distinguish `eventTime` from `recordedAt`. A past date cannot establish completion when `occurrence` is `PLANNED`. Omitted conditions, triggers and `details` persist on update. Use `clearFields` to remove them.

## Recall and acceptance

`MEMORY_QUERY` accepts the question, reported conditions and `sourceHashes`. Set `intent` to `METHOD`, `FACT`, `CASE` or `COUNTEREXAMPLE`. `LEXICAL` uses exact values and concepts. `HYBRID` uses the frozen embedding model and incurs cost. `includeArchived` recovers infrequent cases. Exclude mismatched conditions and flag unknown ones for review.

For a new question, show at most two cross-project cards initially. Check conditions before expanding with `SOURCE`. Bind methods to current inputs. Answers from other projects do not establish facts here. Apply explicit task requirements first, then task exceptions, project conventions and personal defaults.

In `experienceProposals`, only `PROPOSE` a valid current-scope `memoryId` and `memoryVersion`. Existing root/user paths handle `ACCEPT`, `REJECT` and `RETIRE`, including human acceptance rules for `FACT`.

Distinguish exposure (`MemoryExposure`), declared adoption (`memoryApplications`), ignored advice, follow-up reads, user corrections and final outcomes. Use tool and verification receipts for results. Frequency and inclusion confer no credit. Count one underlying observation once across summaries and workers. A local `PASS` cannot establish integrated behavior.

Maintenance uses its event cutoff, source versions and budget. Never start a solving run. Merge by incremental patch, retaining key counterexamples, old versions and unresolved conditions.

## Procedures

`details.procedureHash` links an executable package. Read its card before `procedures.read`. Executors bind current objects, structured parameters and environment with `procedures.apply`. Actual runs use `objects.transform` or `workspace.run`. General publication requires an independent later task and negative checks.

`PROPOSE` may include up to four `ProcedureDefinition` packages in `procedureProposals`. Include current read `sourceHashes`, an environment hash (`environmentHash`), input/output contracts, structured parameters, checks and fixed code. Propose only `CANDIDATE` versions. Never execute or publish them. The kernel records returned versions in `context-publication.procedureReceipts`. Executors must read the exact version before testing current inputs. Recheck sources if the same revision invalidates a cited memory version.
