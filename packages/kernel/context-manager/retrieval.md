# Retrieve evidence for a specific gap

State the question and affected decision. Identify missing sources, counterexamples or conditions, conflicts or incomplete coverage.

Start with known IDs, references or pages. Otherwise search bound collections. Inspect returned text, qualifiers, versions and surrounding conditions. Expand sections, nearby text, headers and footnotes as needed. Titles alone cannot answer the question.

When a hit reports `unmatchedIdentifiers`, the displayed bytes lack those exact codes or versions. Check the requested identifier in the original before using the hit. If it remains unsupported, report that gap. Neighboring passages are separate reads. Confirm that a proposed step or value applies to the requested item and version.

After each search, compare the question, evidence and proposed answer. Identify supported claims, remaining gaps, counterexamples and duplicates of one original. A returned passage establishes only that passage's coverage.

Target an ambiguity, missing condition, counterexample, alternative explanation or location. Avoid paraphrasing the same query. Stop at the `stopCondition`, when no new information emerges or when the budget runs out. Return a gap to the executor if computation or experiments are needed. Evidence sufficiency is advisory.

## Search and gap tracking

Page through a truncated `CANDIDATE_LIST` using `offset`. Use `HISTORY_LIST` for consumer history. Specify `collectionId` when multiple collections are bound.

`KNOWLEDGE_SEARCH` returns exact passages, containing blocks and `relatedBlockIds`. Offsets count UTF-8 bytes within each `artifactHash`. Read parent headings, adjacent text and headers before summarizing them. Follow related blocks for counterexamples or qualifications.

Start with `KNOWLEDGE_SEARCH.mode=LEXICAL` for names, numbers, versions and literal terms. It needs no embedding model. For a gap involving paraphrases, `KNOWLEDGE_SEARCH.mode=HYBRID` can use a configured embedding service. The first query can send the authorized document blocks to that service and incur indexing charges. Respect the user's limits on cost and data sharing.

Check the returned `mode` and `fallbackReason` before reporting a semantic search. Rerank actual passages in `selection` priority order. Relevance scores cannot establish research conclusions.

Tag searches with `gapId` when useful. Open gaps in `PROPOSE.gaps`. Use `gapUpdates` to report `COVERED`, `INFORMATION_EXHAUSTED`, `BUDGET_EXHAUSTED`, `EXECUTOR_REQUIRED` or `OPEN`. Cite actual `sourceReadIds` for `COVERED`. Gap closure is a model report. Acceptance is separate.

## Complete reading and visual review

Read in document, page and paragraph order. Track unread ranges and those needing visual review. A top-k search cannot replace full reading. Preserve truncation or failure status and continue via `nextOffset` or the original reference.

Use `readingAnalyses` only for original ranges delivered in this input. Include `artifactHash`, `offsetBytes`, `lengthBytes`, `status` (`ANALYZED`, `UNRESOLVED` or `NEEDS_VISUAL`) and a specific `note`. Record delivery and analysis separately. Use `NEEDS_VISUAL` for tables, formulas or missing text layers requiring inspection.

Get the authorized catalog with `KNOWLEDGE_LIST`. In `PROPOSE.readingPlans`, use `START` with `collectionId`, `documentId`, `visual` (`AUTO` or `ALL_PAGES`) and `purpose`. The kernel schedules and delivers sequential batches. `sequentialReading.currentUnits` lists every `unitId` for the batch's `planId`, up to eight text units. Visual pages run separately. `current` points to the first unit.

Report each unit's analysis, term definitions, formulas, units and links to earlier arguments in `unitAnalyses`. Never skip unanalyzed units. Preserve `NEEDS_VISUAL` and `UNRESOLVED` issues for rereading via `readingPlans` with `RESUME`. `STOP` records a halt only. `readingProgress.firstUnreadOffset` tracks text delivery. `sequentialReading` tracks unit progress. Neither substitutes for the other.

For `PDF_PAGE`, `LAYOUT` returns physical pages and layout metadata. `VISION` renders the original PDF page and sends its image to the vision API. Treat the transcript as sourced model output, distinct from original text and independent verification. Flag uncertain figures, formulas, cross-page headers and footnotes. Use `ALL_PAGES` to inspect every page.
