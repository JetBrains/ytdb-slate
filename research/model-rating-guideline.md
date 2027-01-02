# Model rating guideline

Reassess ratings by hand every month. Use the same steps to add a model, add a thinking level or handle a price change. Start with the latest dated record, the public sources and the Pi version pinned in `package.json`. A maintainer approves each changed rating before any project file changes.

A **variant** is one model at one exact thinking level. A rating has two parts. **Capability** estimates benchmark performance on Slate's scale from 1 to 100. A benchmark is a standard test. **Cost** estimates US dollars per finished benchmark task, including a run that fails the test. A **category** groups variants for work that needs a given level of judgment. A **benchmark edition** is a release of a benchmark with its own tasks and scoring method. A **source family** supplies one set of estimates or one vote even if it contains more than one edition.

## 1. Set the scope

Record the date and the models in scope. Check that each candidate is the newest model of its class. Record its exact provider and Pi model identifier. Check which levels that provider and model support in the pinned Pi version. Use only exact level matches. On CursorBench, map `None` to `off` and `Extra High` to `xhigh`. Do not use a result at one level for another level.

## 2. Collect and credit the sources

Use current sources that still add models. Record the publisher, edition, publication date, retrieval date, link, setup and cost basis. A setup includes the program that runs the model and gives it tools. Do not compare raw scores across editions of a benchmark. Map each edition separately before combining estimates.

- **C:** CursorBench, Cursor's test of coding tasks. Read it by hand. Do not collect data from the Cursor site by automated means.
- **R:** Ramp SWE-Bench, Ramp's test of software engineering tasks. Treat the Bash and Native editions as one family after separate mapping.
- **L:** LiveBench, a test of several skills. Credit [LiveBench](https://livebench.ai/) and link to it. Name the [Creative Commons Attribution 4.0 license](https://creativecommons.org/licenses/by/4.0/) and describe the transformation.
- **T:** Terminal-Bench, a test of terminal tasks. Check the terms of the board as well as the license of the benchmark repository.
- **P:** Provider results. A **provider sweep** gives scores at several levels under one edition and setup. Use a sweep for the capability and cost adjustments only within the same model. For missing results, compare only within the same provider. Independent results take priority.

The Epoch Capabilities Index gives no score for a thinking level. Do not use it to rate a level. Exclude Artificial Analysis data even when another page quotes it.

### Source-use and licensing policy

These six rules have project approval dated 2026-09-10. Project approval does not grant publisher permission.

1. Cite a publication with attribution, version, and retrieval date whatever its licence status.
2. Transcribe an individual figure as a fact. Record its source, version, and date beside the figure.
3. Copy no publisher table structure and no publisher prose into a project file.
4. Commit no downloaded data file and ship no downloaded data file.
5. Publish a computed summary with its method. Do not publish raw rows.
6. Respect a stated term of use when one exists. An absent terms page does not create a term or grant publication permission.

Keep raw rows and working tables outside the repository. A citation does not establish permission. Review copied or adapted text, table structure, raw data, trademarks and the stated conditions. If the inputs are no longer available under their terms, do not claim exact reproduction.

## 3. Check the price basis

Use standard service prices only. For each cost, record its date or price basis and every later provider price change. Include an announced change that starts before the next monthly reassessment. Test selection on both sides of its effective date.

A token is a unit of text the model processes. Keep ordinary input, cache reads, cache writes and output separate. A cache stores input for reuse. Where billing includes storage by time, keep that charge separate too. Use the rate for each charge type and request size. Keep the counts disjoint so the same input does not enter two charges.

For prices per million tokens, sum `count × rate / 1,000,000` across the charge types. Add any separate storage charge at its billing rate. If a write replaces an ordinary input charge, use the total write rate once. If it adds a surcharge, add only the surcharge to the existing charge.

For example, suppose a task writes 1,000 input tokens and produces 500 output tokens. At $2 per million for ordinary input and $10 per million for output, the cost is $0.007. At a new total write rate of $3 per million, the cost is $0.008. The new cost divided by the old cost is the price ratio.

If a count or billing split is missing, use a marked upper bound. Assign the unknown usage to the highest applicable charge that fits the known totals. For an added write surcharge with no write count, treat every eligible non-read input token as a write. When only an old bill is available, bound the new bill by multiplying it by the largest applicable new-to-old rate ratio. If the old basis does not support a finite bound, do not invent a repriced cost. Do not call an upper bound a measured bill.

For a model-wide multiplier, take the largest ratio of the boards with token counts. Round it to the nearest 0.005. Apply the multiplier to the unrounded combined cost once. Do not include the same price change in the input costs and in the multiplier.

## 4. Calculate capability

1. **Fix the scale.** Use only the 40 reference variants in the first dated record to set the CursorBench mean to 50 and population standard deviation to 15. Compute the population standard deviation as the square root of the mean squared distance from the mean. A new model does not change those targets. If CursorBench changes edition or loses reference rows, map its new scores to the mean and population standard deviation of the current Slate ratings on the shared reference variants instead.
2. **Map the editions.** For each other edition, use the variants it shares with mapped CursorBench. In the formula below, `from` is the source score set and `to` is the target score set. For the other editions, calculate both sets of statistics on the same overlaps. A board with fewer than three shared variants gives order votes only. Two points always fit a line. If the source scores have zero spread, use the board for order votes only. Average the two mapped Ramp scores when both exist. Otherwise use the one available score.

   ```text
   mapped = mean(to) + (score - mean(from)) × sd(to) / sd(from)
   ```

3. **Set the independent estimate.** For each variant take the weighted arithmetic mean, `sum(weight × mapped score) / sum(weight)`, over available independent families. Use weights C 2, R 2, L 2 and T 1. The **anchor level** is the rated level from which a provider adjustment starts. Use `high` if at least two independent families support it. Otherwise use the level with the most independent families. If several levels tie, use the highest tied level in the sweep.
4. **Add the provider estimate.** Use only sweeps with exact scores for every rated level that the model supports from `low` through `max`. Use the same levels for both standard deviations. Do not include `off` or `minimal` in this calculation. Reverse the sign of scores where lower is better. For each non-anchor level in the sweep, calculate one difference per sweep. If the sweep scores are constant, the difference is zero. Find the median after scaling each difference. With an even count, average the middle two. Add the median to the independent anchor estimate from step 3. Count this result once with weight 1 as P. Recompute the weighted mean with P, even if CursorBench is the only independent family for that level. Do not add P at the anchor.

   ```text
   difference = (level score - anchor score) × min(1, sd(mapped C levels) / sd(sweep levels))
   ```

5. **Choose orders.** An **order vote** is a family's preference between two exact variants. Within one edition, use the sign of the score difference. A tie or absent pair gives zero. For Ramp, use the sign of the sum of the two edition votes. P does not vote. An equal split between families gives no direct order. An indirect order can still apply. Process orders by decreasing absolute sum of votes, number of nonzero family votes, and absolute CursorBench score gap. Use zero for the CursorBench gap when either score is absent. Break any remaining tie by pair order in the dated table. Skip an order if a path of already accepted orders leads from its loser back to its winner.
6. **Fit and round.** Let `m` be the mean after step 4 and `x` the fitted capability. Minimize `sum((x - m)^2)` over all variants together. For each accepted order, require the winner's `x` minus the loser's `x` to be at least 2 if two or more families back the winner. Otherwise require at least 0. Round to the nearest multiple of 2 with midpoints up. Then limit values to 1 through 100.

## 5. Calculate cost

1. Divide the cost by completed runs, not by passes. For LiveBench use cost per attempted task. For Terminal-Bench use total cost divided by all trials, not by distinct tasks. Use the exact counts in the dated record or the edition metadata.
2. Use GPT-6.2 Sol `high` at $1.05 as the reference while its price and coverage hold. Reprice it if its price changes. If it leaves the sources, use another shared variant at its current Slate cost. For CursorBench and each Ramp edition, multiply a variant's cost by the reference Slate cost and divide by the same edition's reference cost. For LiveBench and Terminal-Bench use Sol `max` as the shared variant. Use the scaled CursorBench cost as its target. A copy of a reference adds no weight. In the first record, omit both Ramp copies at Sol `high` and both L and T copies at Sol `max` from the cost average. Keep their letters for capability support.
3. Use the weighted geometric mean, `exp(sum(weight × ln(cost)) / sum(weight))`. First combine the Ramp estimates with equal weights. Then combine the available independent costs with the capability weights. For P, use only full sweeps with dollar figures. Divide each sweep's level cost by its anchor cost. Take the equal-weight geometric mean of the ratios. Multiply it by the independent anchor cost. Combine this one P estimate at weight 1 with the independent estimates for the level. A sweep with scores but no dollars enters capability only.
4. Apply the price adjustment from step 3 of the procedure. Round the cost to cents with midpoints up. Record the price date. For support, list exact independent coverage in C, R, L, T order. Append P if used. Flag rows with C as their only independent family.

## 6. Handle missing results

A **comparison point** is a variant with current results that links two comparisons. If A is above B and B is above C, then A is above C. Two variants on the same side of B stay without an order. A prior or inferred rating gives way to a current exact result.

| Situation and example | Evidence to use | Rating | Mark |
| --- | --- | --- | --- |
| Current exact result. CursorBench measures a supported level. | Current eligible scores and cost evidence. | Calculate both values. | measured |
| Older model no longer appears. Its last result placed it below a comparison point that still has results. | Last published results and the current comparison point. | Keep the prior rating while it fits the order. If it no longer fits, ask the maintainer before using a different value. | kept |
| New model has no current board row. The provider places it just above the comparison point. | Same-provider evidence and a comparison point with current results. | Use the nearest two-point step beside the comparison point that fits the order. Use comparable cost evidence from the same provider. If no step fits, leave it unrated and ask the maintainer. | inferred |
| New level has no current board row. A sweep puts it above a rated level of the same model. | Exact provider results and that rated level as the comparison point. | Use the provider difference from step 4 and the cost ratio from step 5. Keep the distance based on the results. | inferred |
| A shipped estimate already comes from a conversion, such as Gemini 3.8 Flash `medium`. | The archived evidence. | Identify the existing estimate as a conversion, not a current calculation. | converted |
| No supported result, or no cost evidence. A provider gives a score but no usable cost evidence exists. | Record the gap. | Leave the level unrated. | none |

## 7. Check categories and selections

Assign each variant to the highest category whose minimum it meets. A variant below all minimums belongs to no category. User settings may set their own minimums. Those settings depend on the stable capability scale.

| Category | Default minimum | Reason |
| --- | ---: | --- |
| Auxiliary | 1 | The work needs no judgment. The scale adds no higher floor. |
| Routine | 52 | The work needs judgment. Sol `medium` sets the weakest acceptable default. |
| Demanding | 58 | One risk signal needs more capability than routine. Sol `max` meets this minimum at the lowest default cost. |
| Critical | 64 | Two risk signals or irreversible harm need a separate minimum. Opus and Astra `high` qualify. Opus `low` and Sonnet `max` do not. |

A variant is **usable** when it belongs to the active pool, the set of models allowed for selection. The Pi registry must list a provider model with the exact provider and model identifier. Pi must support the rated thinking level for that model and have credentials for it. Follow the runtime checks in [Model routing and recovery](../docs/model-routing.md). Test first choices with no remembered choice.

```text
keep usable variants in the requested category
if none remain, report an empty category
if the remembered variant remains, choose it
otherwise find the cheapest cost
keep variants at most the configured range above that cost
choose highest capability, then lowest cost
break ties by preferred provider, provider order, then configured model order
```

The default range is $0.30, including the upper end. For each nonempty set of default providers, record first choices, switch order and empty categories. For a switch, remove the chosen provider and choose again in the same category without its remembered choice. Test each minimum separately at offsets −3 through +3, each cent from $0.20 through $0.50, removal of each variant in turn and each provider's prices at ×0.8 and ×1.25. Repeat on both sides of each announced price date. Only the maintainer can decide to change a minimum or the range.

## 8. Review cautions

A caution describes repeated model behavior and what to check. Describe behavior only. Do not restrict a role or assign a category by model name. Use a family caution when the behavior applies to that family. A new model may start without cautions. Check the whole routing rule after filtering. Its limit is 19,400 portable characters and 105 lines. A portable count uses only the filename of the installed procedure path. See [prompt limits](../docs/model-routing.md#prompt-limits-and-current-choices) and `CHARACTER_LIMIT` and `LINE_LIMIT` in `extension/routing-rule.ts`.

## 9. Ask for approval and apply the change

Present this table before any project file changes. Also present the selection and sensitivity results, the proposed defaults and any caution changes.

| Variant and Pi route | Current and proposed capability, cost and category | Mark, sources and price date | Reason and effect on selection |
| --- | --- | --- | --- |

Ask the maintainer whether the model belongs in the default pool, the list used when settings do not name a pool. A new default provider can receive user content. Check which older configurations keep their default pool and which would gain the model or provider. Record the maintainer's choice.

After approval, update the affected owners:

- `extension/logical-model-definitions.ts`: `SHIPPED_VARIANT_RATINGS`, the dated source comment and credits, and the provider maps and cautions in `SHIPPED_RATED_MODELS` or `NEW_RATED_MODELS`. Check `DEFAULT_REPLACEMENT_EFFORT` for a replacement without an explicit level.
- Default names and older settings: check `DEFAULT_LOGICAL_MODEL_NAMES` and `NEW_RATED_MODELS` in the definitions. Check how `extension/logical-model-resolver.ts` uses both to resolve membership. An explicit inclusion list replaces the defaults. Without one, an addition, exclusion or provider-map replacement keeps the older default pool unless an exclusion, replacement or compressor entry refers to a new shipped model. The compressor makes a short record of worker results. A custom addition with the same name does not count as a shipped model reference. Apply additions in order and exclusions last.
- `extension/logical-model-categories.ts`: `DEFAULT_MINIMUM_RATINGS`. `extension/logical-model-resolver.ts`: default `priceRange`. When changing the scale or price basis, check the conversion anchors for older settings in the resolver.
- `docs/model-routing.md`: shipped definitions, rating and category tables, cautions, defaults, selection and credits. Check `docs/configuration.md` and `docs/safety-and-trust.md` when a provider or default changes. Remeasure the affected figures in `docs/context-budget.md` and their expectations in `verification/resolver-checks.mjs`.
- Check value fixtures in `test/logical-model-categories.test.ts`, `test/logical-model-recovery.test.ts`, `test/logical-model-runtime.test.ts`, `test/config-loading.test.ts`, `test/worker-category-dispatch.test.ts`, `test/doctrine-contract.test.ts` and `verification/resolver-checks.mjs`. Update expectations only for approved effects.
- Follow the Markdown history checks in [AGENTS.md](../AGENTS.md). Update document hashes with `node verification/update-markdown-hashes.ts <path>` for the named paths. Stage new documents before running it.

Run `npm run typecheck` and `npm test`. Run `bash verification/run-resolver-checks.sh --repo . --strict` and `bash verification/run-load-check.sh --repo .`. Run `bash verification/run-packaging-checks.sh --repo .` and `node verification/package-content-check.mjs --repo .`, each with and without `--self-test`. Run the writing checker on the changed prose. Compare the dated record against the source and the documentation tables.

## 10. Keep the dated record

Record scope, decisions, editions, links, dates, terms, credits, calculation parameters, rating marks, source letters, control counts, selections, sensitivity and limits. Record announced prices and dates. Save the reference set in the first record. Keep raw data and working tables outside the repository. If any value changes, write a new dated record and link it from the [research index](README.md). Keep earlier records. If no value changes, add a dated line to the current record.
