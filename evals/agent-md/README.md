# AgentMD evaluation

## Check selection locally

Run these commands from the repository root. The package command builds first. The Node commands reuse that build.

```sh
pnpm eval:agent-md
node scripts/eval-agent-md.mjs --baseline zh
node scripts/eval-agent-md.mjs --baseline ./other-handbook.md --out ./selection-report.json
```

The default run never opens a user database or a provider connection. It checks the active selector and packet projection against both handbooks. The 80 combinations of mode, role and tool access check routing and personal reply scope. Another 18 scenarios exercise edit versus explanation, polishing versus source verification, changed revisions, blocked checks, duplicate failures, stale or conflicting evidence, recovery and reference lookup. Each report includes failed assertions, source hashes and encoded packet sizes. A failed candidate assertion exits with status 1.

The default control is the earlier handbook in [baseline.md](baseline.md). It predates state signals, so it can fail today's routing expectations. Both arms use the **current runtime**, the same generated tool appendix and [the same synthetic preferences](personal.md). Supply only the handbook body for a custom baseline. The candidate is built from [the factory source](../../packages/kernel/agent-defaults/AGENTS.md).

Use `--baseline zh` for a narrower language comparison. This checks that the Chinese fixture and English candidate have identical section IDs and rule conditions, and requires both arms to pass the routing suite. A person still needs to review translation fidelity. The generated tool appendix stays constant in both languages. Selector assertions and packet bytes alone cannot establish better model behavior.

## Run a model pilot explicitly

New model trials accept the same three domains as ordinary user tasks, `general`, `coding` and `research`. The offline selector also checks `reasoning` for legacy replay. A reasoning role can receive its own instructions within a task.

Use a dedicated, idle Horae data directory with the requested model entries already provisioned and enabled. Preparation writes experimental tasks, immutable originals, build and protocol records, and evaluation policies into that directory. It leaves the AgentMD profile and model preferences unchanged. The CLI never accepts API keys. Provide credentials through a trusted local adapter only when intentionally executing trials.

```sh
node scripts/eval-agent-md.mjs --prepare-only --baseline zh --id preview --data-dir ./private-evaluation --models model-a,model-b --calls-per-task 4 --elapsed-ms 30000
node scripts/eval-agent-md.mjs --run --baseline zh --id language-run --data-dir ./private-evaluation --models model-a,model-b --calls-per-task 4 --elapsed-ms 30000 --execution-module ./local-adapter.mjs --out ./paired-results.json
```

Replace the example IDs and paths with the local ones. Each invocation reserves a fresh experiment ID per model. `--prepare-only` creates a dry run with no provider calls. `--run` creates a separate suite and can incur charges. The adapter must export `executionOptions({modelEntryId})` and return the fourth argument of [runTaskSuite](../../packages/control/src/evaluation-task-suite.ts). See the [offline transport test](../../tests/evaluation-agent-md.test.ts) for an implementation using synthetic responses. The CLI stops with status 2 on pending work and preserves the affected trial IDs.

Each model runs one pair per card. The maximum number of calls is twice the card count times the model count times `--calls-per-task`. `--elapsed-ms` limits each trial. The runner uses SINGLE, pinned model entries and equal resource snapshots within each pair. It alternates which handbook runs first. The control and candidate policies differ only by name. The task receives its handbook through the run binding, and each delivered trial must contain a matching context receipt from the main agent.

## Interpret the result

[quality.json](quality.json) contains public examples for exact JSON grading, including related positive and negative controls. Supply a private array of the same shape with `--cards path.json`. Keep related variants in the same group and the same split. Include both development and confirmation groups with unique case IDs. The pilot uses development cases before the confirmation split. The examples are visible and small, so a successful run provides preliminary evidence only. Direct coding questions in the examples cannot establish real repository repair performance.

Inspect each model separately. The paired difference and its interval summarize the confirmation groups. The report also breaks down observed models, modes, outcomes, calls per successful delivery, elapsed time, instruction bytes and loaded sections. Unpriced or incomplete totals remain null. Failures link back to an attempt and propose a follow-up control. Changed sections identify differences observed against a successful counterpart. They do not establish the cause of failure.

Review suggestions manually. Replace one suspected chapter, rerun the failing case and its negative control, and reserve fresh independent groups before making a broader quality claim. AgentMD reports carry `MANUAL_REVIEW_ONLY` and never activate a default or modify personal instructions.
