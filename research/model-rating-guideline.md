# Model rating guideline

Reassess ratings by hand every month. Use the same steps to add a model, add a thinking level or handle a price change. Start with the latest dated record, the public sources and the Pi version pinned in `package.json`. A maintainer approves each changed rating before any project file changes.

If a step lacks an input or gives two results, stop that step. Keep the current ratings and ask the maintainer.

A **variant** is one model at one exact thinking level. A rating has two parts. **Capability** estimates benchmark performance on Slate's scale from 1 to 100. A benchmark is a standard test. **Cost** estimates US dollars per finished benchmark task, including a run that fails the test. A **category** groups variants for work that needs a given level of judgment. A **benchmark edition** is a release of a benchmark with its own tasks and scoring method. A **source family** supplies one set of estimates or one vote even if it contains more than one edition.

## 1. Set the scope

Record the date and the models in scope. Check that each candidate is the newest model of its class. Record its exact provider and Pi model identifier. Check which levels that provider and model support in the pinned Pi version. Use only exact level matches. On CursorBench, map `None` to `off` and `Extra High` to `xhigh`. Do not use a result at one level for another level.

## 2. Collect and credit the sources

Use current sources that still add models. Record the publisher, edition, publication date, retrieval date, link, setup and price basis. A setup includes the program that runs the model and gives it tools. The **price basis** is the set of prices used to calculate a cost. Do not compare raw scores across editions of a benchmark. Map each edition separately before combining estimates.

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

For a model-wide multiplier, use the largest new-to-old ratio from rows with the counts needed to bound the affected charge. Record whether the ratio is an upper bound. Round it to the nearest 0.005. A multiplier rounded from an upper bound gives an estimate. It does not preserve the bound. Use the multiplier to convert from the old price basis to the new one. Divide by the multiplier to convert in the other direction. Section 5 applies this conversion before combining estimates.

## 4. Calculate capability

1. **Fix the scale.** Use only the 40 reference variants in the first dated record to set the CursorBench mean to 50 and population standard deviation to 15. Compute the population standard deviation as the square root of the mean squared distance from the mean. A new model does not change those targets. If CursorBench changes edition or loses reference rows, use the variants that have both a board score and a current Slate rating. Use those overlaps to map the edition to the mean and spread of the shared Slate ratings. If fewer than three shared rated variants remain, keep all current ratings and ask the maintainer.
2. **Map the editions.** For each other edition, use the variants it shares with mapped CursorBench. In the formula below, `from` is the source score set and `to` is the target score set. For the other editions, calculate both sets of statistics on the same overlaps. A board with fewer than three shared variants gives order votes only. Two points always fit a line. If the source scores have zero spread, use the board for order votes only. Average the two mapped Ramp scores when both exist. Otherwise use the one available score.

   ```text
   mapped = mean(to) + (score - mean(from)) × sd(to) / sd(from)
   ```

3. **Set the independent estimate.** For each variant take the weighted arithmetic mean, `sum(weight × mapped score) / sum(weight)`, over available independent families. Use weights C 2, R 2, L 2 and T 1. The **anchor level** is the rated level from which a provider adjustment starts. Use `high` if at least two independent families support it. Otherwise use the level with the most independent families. If several levels tie, use the highest tied level in the sweep.
4. **Add the provider estimate.** Use only sweeps with exact scores for every rated level that the model supports from `low` through `max`. Each sweep must use one edition and setup. For both standard deviations, use the same `low` through `max` levels with both a mapped CursorBench score and a sweep score. Reverse the sign of scores where lower is better. Use the anchor level from step 3.

   - **Levels with a CursorBench score.** Apply the provider adjustment to each non-anchor level in the sweep.
   - **New levels without a CursorBench score.** Use the same shared levels to scale the difference from the anchor level. Use this method for new `off` and `minimal` levels too. With fewer than three shared levels, leave the new level unrated and ask the maintainer.

   For both parts, calculate one difference per sweep with the formula below. A sweep with constant scores gives a difference of zero. Find the median after scaling each difference. With an even count, average the middle two. Add the median to the independent anchor estimate from step 3. Count this result once with weight 1 as P. Recompute the weighted mean with P, even if CursorBench is the only independent family for that level. Do not add P at the anchor.

   ```text
   difference = (level score - anchor score) × min(1, sd(mapped C levels) / sd(sweep levels))
   ```

5. **Choose orders.** An **order vote** is a family's preference between two exact variants. Within one edition, use the sign of the score difference. A tie or absent pair gives zero. For Ramp, use the sign of the sum of the two edition votes. P does not vote. An equal split between families gives no direct order. An indirect order can still apply. Sort orders by decreasing absolute sum of votes, then by decreasing number of nonzero family votes. Next use the decreasing absolute gap in raw CursorBench scores, or zero if either score is absent. Break ties by the earlier row number for the pair, then by the later row number. Use the latest dated table and put new variants after its rows. Skip an order if a path of already accepted orders leads from its loser back to its winner.
6. **Fit and round.** Let `m` be the mean after step 4 and `x` the fitted capability. Minimize `sum((x - m)^2)` over all variants together. For each accepted order, require the winner's `x` minus the loser's `x` to be at least 2 if two or more families back the winner. Otherwise require at least 0. Round to the nearest multiple of 2 with midpoints up. Then limit values to 1 through 100. Check every accepted order again. If any required gap is lost, follow the stop rule in the introduction.

## 5. Calculate cost

1. If a source reports total cost, divide it by the number of completed runs, including failures. Use a reported cost per attempt as is. For Terminal-Bench, count trials, not distinct tasks.
2. For each board, use Sol `high` as the cost reference if the board reports it. Otherwise use Sol `max` if the board reports its cost. If neither has a cost on the board, use the first variant in the dated table that has both a board cost and a current Slate cost. A board with no shared reference gives no cost estimate. For CursorBench, use the current Slate reference cost as the target. For other boards, use the unrounded scaled CursorBench cost of their reference. If CursorBench has no cost for that variant, use its current Slate cost. Count each reference cost once.
3. Set the price basis before you combine costs.
   - Handle the price basis of each board separately.
   - Use a reference target on the same price basis as the board. If the basis differs, convert the target first with the reference model’s multiplier from §3. Divide each board cost by its reference cost and multiply by that target.
   - Apply a model’s multiplier once to each scaled estimate from a board that still uses the old price. Leave estimates from boards with the new price unchanged.
   - The provider estimate starts from the adjusted anchor cost. Do not apply the multiplier again. If a provider sweep spans two price dates, stop the step under the rule in the introduction.
   - If Sol prices fall 20 percent and all boards still use old prices, scale with the old reference cost. Then apply 0.8 to the Sol estimates alone. The Opus estimate stays the same.
   - If Opus prices fall 20 percent, CursorBench shows the new price and two other boards show the old price, apply 0.8 only to the two old estimates.
4. Use the weighted geometric mean, `exp(sum(weight × ln(cost)) / sum(weight))`. Combine the two Ramp cost estimates with equal weights first. Then combine independent costs with the capability weights. Use the anchor level from §4 step 3 for the provider calculation. In each full sweep with dollar figures, divide the level cost by the anchor cost. Take the geometric mean of those ratios and multiply by the adjusted independent anchor cost. Add this provider estimate at weight 1 for non-anchor levels only.
5. Round costs to cents with midpoints up. Record the price date. List exact independent capability sources in C, R, L, T order, even if a reference cost has no weight. Append P if a provider sweep contributes to capability or cost. Flag C-only when CursorBench is the only independent capability source.

## 6. Handle missing results

A **comparison point** is a variant with current results that links two comparisons. If A is above B and B is above C, then A is above C. Two variants on the same side of B stay without an order. Equal ratings fit an order from missing results. A prior or inferred rating gives way to a current exact result.

| Situation | Evidence and action | Mark |
| --- | --- | --- |
| A board reports the exact variant. | Use current eligible scores and costs. Calculate both values. | measured |
| An older model or a single rated level loses its result. | Use the last results and a current comparison point. Keep the rating while it fits the order. Ask the maintainer before using a different value. | kept |
| A new model has no board row. | Use a same-provider comparison. Start one two-point step from the comparison point in the direction of the order. Use the nearest such step that fits all supported orders. If no step fits, leave it unrated and ask the maintainer. Multiply the comparison point's Slate cost by the new model cost divided by the comparison point cost. Take both provider costs from the same sweep and setup. Without both, leave the model unrated. | inferred |
| A new level, including `off` or `minimal`, has no board row. | Use the anchor level from §4 step 3 as the comparison point. Use the scaled provider difference from §4 and the cost ratio from §5. | inferred |
| A shipped estimate comes from an earlier rating method. | Mark it as converted, not measured. Keep its cost when prices change because its price basis is unknown. Record the change and tell the maintainer. | converted |
| No supported result or usable cost evidence. | Record the gap and leave the new variant unrated. | none |

## 7. Check categories and selections

Assign each variant to the highest category whose minimum it meets. A variant below all minimums belongs to no category. User settings may set their own minimums. Those settings depend on the stable capability scale.

| Category | Default minimum | Reason |
| --- | ---: | --- |
| Auxiliary | 1 | The work needs no judgment. The scale adds no higher floor. |
| Routine | 52 | The work needs judgment. Sol `medium` sets the weakest acceptable default. |
| Demanding | 58 | One risk signal needs more capability than routine. Sol `max` meets this minimum at the lowest default cost. |
| Critical | 64 | Two risk signals or irreversible harm need a separate minimum. Opus and Astra `high` qualify. Opus `low` and Sonnet `max` do not. |

A variant is **usable** when it belongs to the active pool, the set of models allowed for selection. The Pi registry must list a provider model with the exact provider and model identifier. Pi must support the rated thinking level for that model and have credentials for it. Follow the runtime checks in [Model routing and recovery](../docs/model-routing.md). In the dated tests, assume the listed routes and levels are available. Treat only the providers in the test set as having credentials. Start each first-choice test with no remembered choice or preferred provider.

```text
keep only usable variants whose assigned category equals the requested category
if none remain, report an empty category
if the remembered variant remains, choose it
otherwise find the cheapest cost
keep variants at most the configured range above that cost
choose highest capability, then lowest cost
break ties by preferred provider, then provider order
keep model order, then rated level order, if all keys tie
```

The default range is $0.30, including the upper end. For each nonempty set of default providers, record first choices, switch order and empty categories. For a switch, remove the chosen provider and choose again in the same category without its remembered choice. On both sides of each announced price date, vary one input at a time. Compare with the baseline for the same provider set and price date.

- Test each minimum at offsets −3 through +3. Skip values outside 1 to 100 or sets of minimums that do not rise strictly. Assign every variant again after each change.
- Test each cent from $0.20 through $0.50 for the price range.
- Remove each default variant in turn.
- Multiply each provider's Slate costs for that date by 0.8 and 1.25 in separate tests. Keep fractional cents until selection ends.

Only the maintainer can decide to change a minimum or the range.

## 8. Review cautions

A caution describes repeated model behavior and what to check. Describe behavior only. Do not restrict a role or assign a category by model name. Use a family caution when the behavior applies to that family. A new model may start without cautions.

Measure the whole routing rule with the cautions for models in the active pool. For a portable character count, replace the installed procedure path with its filename before counting. The limit is 19,400 portable characters and 105 lines. See [prompt limits](../docs/model-routing.md#prompt-limits-and-current-choices) and `CHARACTER_LIMIT` and `LINE_LIMIT` in `extension/routing-rule.ts`.

## 9. Ask for approval and apply the change

Present this table before any project file changes. Also present the selection and sensitivity results, the proposed defaults and any caution changes.

| Variant and Pi route | Current and proposed capability, cost and category | Mark, sources and price date | Reason and effect on selection |
| --- | --- | --- | --- |

Ask the maintainer whether the model belongs in the default pool, the list used when settings do not name a pool. A new default provider can receive user content. Check which older configurations keep their default pool and which would gain the model or provider. Record the maintainer's choice.

After approval, apply the pool decision in [the default model list](../extension/default-model-list.json). The file owns the shipped entries, including the ratings, provider routes, cautions and default membership. For explicit use only, set `enabled` to `false`. For a model in the default pool, set `enabled` to `true` and put it in the approved default order.

`extension/logical-model-definitions.ts` owns the four older default names, the three newer default names and the default levels for replacements in `router.models`. For explicit use only, leave the name out of both lists in code. For the newer defaults, add the name to `NEW_MODEL_NAMES`. For both pools, add the name to `DEFAULT_LOGICAL_MODEL_NAMES` only. The default list file must contain every model named by these facts and the default compressor model.

The enabled entries in the file must be exactly the names in `DEFAULT_LOGICAL_MODEL_NAMES` followed by the names in `NEW_MODEL_NAMES`, in that order.
Without `router.models`, Slate uses the enabled entries in file order.
The full default pool with `router.models` follows the two lists in code.
Model order decides exact ties.
The test named `shipped enabled names match the router.models pool order` in `test/default-model-list.test.ts` checks that the orders match.

Check the pool in `extension/logical-model-resolver.ts` with ordinary defaults, older settings and explicit inclusion. An explicit inclusion list replaces the defaults. Without one, an addition, exclusion or provider-map replacement keeps the older pool unless an exclusion, replacement or compressor entry refers to a new shipped model. The compressor makes a short record of worker results. A custom addition with the same name does not count as a shipped reference. Apply additions in order and exclusions last.

Update the affected owners:

- Default list file: check the ratings, provider maps and cautions. Keep the source date and credits in `docs/model-routing.md`. Check `DEFAULT_REPLACEMENT_EFFORT` for replacements with no explicit level.
- `extension/logical-model-categories.ts`: `DEFAULT_MINIMUM_RATINGS`. The resolver owns the default `priceRange`. Check its conversion anchors for older settings if the scale or price basis changes.
- `docs/model-routing.md`: shipped definitions, ratings, categories, cautions, defaults, selection and credits. Check `docs/configuration.md` and `docs/safety-and-trust.md` when a provider or default changes.
- Measure affected prompt sizes for `docs/context-budget.md`, `verification/README.md` and `verification/resolver-checks.mjs`.
- Check the expected values in `test/default-model-list.test.ts`, `test/logical-model-categories.test.ts`, `test/logical-model-recovery.test.ts`, `test/logical-model-runtime.test.ts`, `test/config-loading.test.ts`, `test/worker-category-dispatch.test.ts` and `test/doctrine-contract.test.ts`. Also check `test/logical-model-policy.test.ts`, `test/concurrency-entry.test.ts`, `test/workflow-context-budget.test.ts` and the resolver checks. Update expectations only for approved effects. The full test and strict resolver runs may name other affected files.

## 10. Complete the record and run checks

If an approved value changes, write a new dated record and link it from the [research index](README.md). Keep earlier records. Record scope, decisions, source editions, links, terms, credits, calculation parameters, ratings, marks, source letters, counts, selections, sensitivity results and limits. Record announced prices and effective dates. Keep the reference set in the first record.

If no value changes, add a dated line to the current record. Name the models, source editions and price dates checked. Record the selection results and any evidence gaps.

Finish the record and index before updating document hashes. Follow the Markdown history checks in [AGENTS.md](../AGENTS.md#markdown-document-hashes). Stage new documents and run `node verification/update-markdown-hashes.ts <path>` for the named paths.

Follow [Build & verification](../AGENTS.md#build--verification) for setup and the test coverage range. Install the pinned tools with `npm ci --ignore-scripts`.

- Run `npm run typecheck` and `npm test`. Use the intended coverage base and review any warning.
- Run `bash verification/run-resolver-checks.sh --repo . --strict` and `bash verification/run-load-check.sh --repo .`.
- Run `bash verification/run-packaging-checks.sh --repo .` and `node verification/package-content-check.mjs --repo .`. Run each with and without `--self-test`.
- Run the writing checker on the changed prose. Compare the dated record against the source and documentation tables.
