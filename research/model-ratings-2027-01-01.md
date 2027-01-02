# Model ratings for January 1, 2027

Slate uses its own capability scale and cost estimates. A variant is a model at one exact thinking level. Capability estimates benchmark performance, not the probability of success. Cost estimates US dollars per finished benchmark task, including a failed attempt. See the [rating guideline](model-rating-guideline.md) for the calculation.

## Scope and decisions

The maintainer approved the seven default models below and excluded Gemini 3.5 Flash-Lite. The default minimums are 1 for auxiliary, 52 for routine, 58 for demanding and 64 for critical. A category groups work by the judgment it needs. The default price range is $0.30 above the cheapest usable variant in a category, including the upper end. A variant is usable when it belongs to the active pool, the set of models allowed for selection. The Pi registry must list a provider model with the exact provider and model identifier. Pi must support the rated thinking level for that model and have credentials for it.

Pi 1.11.0 is the pinned version. The first seven names in the table are the default pool, in order. A logical name is Slate's name for a model. The remaining names have shipped ratings but do not enter the default pool.

| Logical name | Provider | Pi model identifier |
| --- | --- | --- |
| `luna-6` | `openai` | `gpt-6-luna` |
| `sol-6.2` | `openai` | `gpt-6.2-sol` |
| `astra-6.3` | `openai` | `gpt-6.3-astra` |
| `opus-5-6` | `anthropic` | `claude-opus-5-6` |
| `sonnet-5-6` | `anthropic` | `claude-sonnet-5-6` |
| `gemini-4-neon` | `google` | `gemini-4-neon` |
| `gemini-helium` | `google` | `gemini-helium` |
| `sol-6.1` | `openai` | `gpt-6.1-sol` |
| `astra-6.2` | `openai` | `gpt-6.2-astra` |
| `claude-opus-5.5` | `anthropic` | `claude-opus-5-5` |
| `claude-sonnet-5.5` | `anthropic` | `claude-sonnet-5-5` |
| `fable-5-2` | `anthropic` | `claude-fable-5-2` |
| `gemini-3.8-flash` | `google-vertex` | `gemini-3.8-flash` |
| `gpt-6-astra` | `openai` | `gpt-6-astra` |

## Sources and terms

Slate retrieved the following sources on January 1, 2027. A source family provides one estimate or vote. The edition is the release of a benchmark with its own tasks and scoring method.

- **C, Cursor:** [CursorBench CodeBench 4.1](https://cursor.com/cursorbench), introduced November 18, 2026 and updated December 31, 2026. [Cursor's terms](https://cursor.com/terms-of-service) restrict extraction and derivative works. The board gives no reuse grant. Slate credits Cursor and uses its own estimates. No automated collection is authorized by this record.
- **R, Ramp Labs:** [Ramp SWE-Bench](https://labs.ramp.com/swebench) measures software engineering tasks at `high`. Use the default verifier outcomes without the optional audit deduction. Use the [2.0 Bash results](https://labs.ramp.com/swebench/v2/data/results.csv?v=1d3d2da71377e7af) through December 18, 2026 and [2.1 Native results](https://labs.ramp.com/swebench/v2/data/v21/results.csv?v=3147d090554955a7) through December 17, 2026. Those are last result dates, not run dates for every row. The [Ramp Labs Terms](https://ramp.com/legal/other-terms/other-terms/ramp-labs-terms) reserve rights and do not state a distinct public score reuse grant.
- **L, LiveBench:** [LiveBench](https://livebench.ai/) 2.0, December 16, 2026. Use its [scores](https://livebench.ai/data/20261216/table.csv) and [cost file](https://livebench.ai/data/20261216/cost.csv). Slate maps the scores to its own scale and combines them with other evidence. The scores and release files use the [Creative Commons Attribution 4.0 license](https://creativecommons.org/licenses/by/4.0/). The [code and example tasks](https://github.com/LiveBench/LiveBench#license) have separate terms.
- **T, Terminal-Bench:** [Terminal-Bench 4.1 board](https://hub.harborframework.com/orgs/terminal-bench/datasets/terminal-bench/6/leaderboard?leaderboard=4-1-0) and [release and regrade notes](https://www.tbench.ai/news/terminal-bench-4-1). The seven matched submissions span November 3 to December 22, 2026. The submission dates do not give run or price capture dates. Use the [official submissions](https://github.com/harbor-framework/terminal-bench/tree/main/leaderboard/submissions) to match exact levels and check dates. The cost unit uses 330 trials per row, not 66 distinct tasks. The benchmark repository uses the [Apache License 2.0](https://github.com/harbor-framework/terminal-bench/blob/main/LICENSE). The [Harbor Hub terms](https://hub.harborframework.com/terms) give no separate score reuse grant.
- **P, providers:** OpenAI's [Sol charts](https://openai.com/index/introducing-gpt-6-2-astra-sol/) of November 17, [Luna charts](https://openai.com/index/introducing-gpt-6-sol-and-luna/) of September 22 and [Astra charts](https://openai.com/index/introducing-gpt-6-3-astra/) of December 11, 2026. Use Anthropic's [Claude 5.6 announcement](https://www.anthropic.com/claude-opus-5-6-and-sonnet-5-6) and [system card](https://www.anthropic.com/document/claude-opus-5-6-sonnet-5-6-system-card) of December 21, 2026. No score reuse grant was established for these pages. Slate cites the results and does not copy chart series.
- **Price basis:** [OpenAI prices](https://developers.openai.com/api/docs/pricing), [Anthropic prices](https://platform.claude.com/docs/en/about-claude/pricing), [Google prices](https://aistudio.google.com/docs/pricing.md) and the [Google cache charge notice](https://aistudio.google.com/docs/caching.md#gemini-4-caching-pricing-changes). Use standard service. One source's retrieval date does not establish its original billing date.
- **Archived estimates:** DeepSWE v1.1 by [DataCurve](https://www.datacurve.ai/), together with evidence in the [archive](README.md), informs the two converted ratings. They do not use the fit below. No archive figure enters that fit.

Do not use earlier editions, [Epoch Capabilities Index](https://epoch.ai/eci) results without exact levels, or Artificial Analysis data, including results quoted by a provider.

## Calculation parameters

Use the first 40 rows of the ratings table as the reference set, in table order. Use the default CursorBench rows for exact variants. Each Ramp edition matches 9 variants. L and T each match 7. Set the CursorBench mean to 50 and its population standard deviation to 15. Weight C, R and L at 2 each and T at 1. Weight P at 1 for estimates only. An anchor level starts a provider adjustment from an independent estimate.

Use these provider sweeps, which are exact series from `low` through `max`. Use labeled figures from embedded chart data or chart labels, not estimates from the position of a point on a chart.

| Model | Anchor | Sweeps and exceptions |
| --- | --- | --- |
| GPT-6.2 Sol | high | Agents’ Last Exam v1.1, Terminal-Bench-Science 0.1, FrontierCode 2.0, LifeVal (version not stated), GDPval v2 (OpenAI internal version), Vals Science Index v1, BenchCAD 2.1 Core and AutomationBench 1.0.6. GDPval has no complete dollar series. Use it for capability only. |
| GPT-6 Luna | high | AutomationBench 1.0.6, Agents’ Last Exam (version not stated), the internal factual error rate on difficult prompts, FrontierCode (version not stated), DeepSWE v1.1 and OSWorld 2.0 offline. Reverse the sign of the factual error rate for capability. All six enter cost. |
| GPT-6.3 Astra | high | OpenAI's Terminal-Bench 4.1 effort sweep. Keep it separate from the independent board. |
| Claude Sonnet 5.6 and Claude Opus 5.6 | max | For each model, FrontierCode 2.0 Main, Humanity’s Last Exam Diamond with tools, the same test without tools, and Anthropic's modified Wide And Deep Research test. Use system card figures 8.11.1.A, 8.11.1.B and 8.11.2.A for the last three. They have no numbered editions in the source. Only FrontierCode enters cost. |

No other model uses a provider sweep. Use $1.05 for Sol `high` to scale C and each Ramp edition. Use the scaled Sol `max` cost for L and T. Those reference copies add no cost weight.

On January 12, 2027 Google starts charging for eligible cache writes at 1.25 times the standard input rate. Cache reads stay at the same rate. For Neon, use the `high` Ramp rows and the `xhigh` Terminal-Bench row. For Helium, use the `xhigh` Terminal-Bench row. Subtract reported cache reads from inclusive input. Treat all remaining input as eligible writes for the new surcharge. Reprice both sides at standard rates. Neon gives ratios of 1.110091 on Ramp 2.0 Bash, 1.101951 on Ramp 2.1 Native and 1.081177 on Terminal-Bench. The largest rounds to 1.110 at a step of 0.005. The Helium ratio of 1.085550 rounds to 1.085 at that step. Adding the surcharge to the recorded Helium bill instead gives 1.084845. The bill does not state its exact price basis. Treat the multipliers as upper-bound adjustments to estimated costs, not as invoices. CursorBench and LiveBench lack the billing split for this repricing. Apply the multiplier before rounding the final cost to cents.

OpenAI announced a March 1, 2027 increase in Ultrafast prices from three to six times Standard for Sol and Astra on the GPT-6.2 price schedule. The [Ultrafast terms](https://developers.openai.com/api/docs/guides/ultrafast) use Pacific time. The change does not affect these Standard estimates. Gemini 3.8 Flash's Standard token and storage rates doubled on January 1, 2027. See [Google's 3.8 Flash price history](https://aistudio.google.com/docs/models/gemini-3.8-flash.md). Its converted estimate is not a new benchmark calculation. Anthropic halved Sonnet 5.5 cache-read prices on October 7, 2026. Use [Anthropic's release notes](https://platform.claude.com/docs/en/release-notes/overview) to check older billing dates. OpenAI added an option for 12-hour cache writes on October 20, 2026. See the [OpenAI change history](https://developers.openai.com/api/docs/changelog). The reference fit uses the published board costs on their recorded basis before the model-wide Google adjustment. It does not reconstruct older bills where the basis is unknown.

## Ratings

Measured means a Slate estimate uses current exact benchmark evidence. Converted means the estimate comes from an earlier rating method. A source letter records support, not a separate cost estimate. The C-only flag means CursorBench is the only independent family. All dollar values are Slate estimates. The two cost columns differ only for Neon and Helium.

| Logical name | Level | Capability | Before January 12 | From January 12 | Category | Mark | Sources | C-only |
| --- | --- | ---: | ---: | ---: | --- | --- | --- | --- |
| sol-6.2 | low | 40 | 0.36 | 0.36 | auxiliary | measured | CP | yes |
| sol-6.2 | medium | 52 | 0.76 | 0.76 | routine | measured | CP | yes |
| sol-6.2 | high | 56 | 1.05 | 1.05 | routine | measured | CR | no |
| sol-6.2 | xhigh | 56 | 1.23 | 1.23 | routine | measured | CP | yes |
| sol-6.2 | max | 58 | 1.69 | 1.69 | demanding | measured | CLTP | no |
| luna-6 | off | 10 | 0.10 | 0.10 | auxiliary | measured | C | yes |
| luna-6 | low | 14 | 0.02 | 0.02 | auxiliary | measured | CP | yes |
| luna-6 | medium | 24 | 0.07 | 0.07 | auxiliary | measured | CP | yes |
| luna-6 | high | 28 | 0.08 | 0.08 | auxiliary | measured | CR | no |
| luna-6 | xhigh | 30 | 0.11 | 0.11 | auxiliary | measured | CP | yes |
| luna-6 | max | 32 | 0.22 | 0.22 | auxiliary | measured | CLTP | no |
| astra-6.3 | low | 46 | 0.90 | 0.90 | auxiliary | measured | CP | yes |
| astra-6.3 | medium | 58 | 2.14 | 2.14 | demanding | measured | CP | yes |
| astra-6.3 | high | 64 | 4.60 | 4.60 | critical | measured | CR | no |
| astra-6.3 | xhigh | 64 | 6.27 | 6.27 | critical | measured | CP | yes |
| astra-6.3 | max | 66 | 9.89 | 9.89 | critical | measured | CLTP | no |
| sonnet-5-6 | low | 50 | 0.79 | 0.79 | auxiliary | measured | CP | yes |
| sonnet-5-6 | medium | 52 | 1.00 | 1.00 | routine | measured | CP | yes |
| sonnet-5-6 | high | 56 | 1.68 | 1.68 | routine | measured | CP | yes |
| sonnet-5-6 | xhigh | 58 | 2.77 | 2.77 | demanding | measured | CP | yes |
| sonnet-5-6 | max | 62 | 7.72 | 7.72 | demanding | measured | CLT | no |
| opus-5-6 | low | 60 | 2.05 | 2.05 | demanding | measured | CP | yes |
| opus-5-6 | medium | 60 | 2.26 | 2.26 | demanding | measured | CP | yes |
| opus-5-6 | high | 64 | 2.93 | 2.93 | critical | measured | CP | yes |
| opus-5-6 | xhigh | 64 | 4.44 | 4.44 | critical | measured | CP | yes |
| opus-5-6 | max | 68 | 16.96 | 16.96 | critical | measured | CLT | no |
| gemini-4-neon | low | 46 | 1.25 | 1.39 | auxiliary | measured | C | yes |
| gemini-4-neon | medium | 60 | 3.04 | 3.38 | demanding | measured | C | yes |
| gemini-4-neon | high | 64 | 6.85 | 7.60 | critical | measured | CR | no |
| gemini-4-neon | xhigh | 64 | 9.59 | 10.64 | critical | measured | CLT | no |
| gemini-helium | minimal | 24 | 0.17 | 0.18 | auxiliary | measured | C | yes |
| gemini-helium | low | 28 | 0.21 | 0.23 | auxiliary | measured | C | yes |
| gemini-helium | medium | 46 | 0.77 | 0.84 | auxiliary | measured | C | yes |
| gemini-helium | high | 56 | 2.02 | 2.19 | routine | measured | C | yes |
| gemini-helium | xhigh | 60 | 2.70 | 2.93 | demanding | measured | CLT | no |
| sol-6.1 | high | 40 | 0.84 | 0.84 | auxiliary | measured | CR | no |
| astra-6.2 | high | 64 | 4.34 | 4.34 | critical | measured | CR | no |
| claude-opus-5.5 | high | 56 | 3.02 | 3.02 | routine | measured | CR | no |
| claude-sonnet-5.5 | high | 44 | 0.95 | 0.95 | auxiliary | measured | CR | no |
| fable-5-2 | high | 58 | 9.96 | 9.96 | demanding | measured | CR | no |
| gemini-3.8-flash | medium | 37 | 2.62 | 2.62 | auxiliary | converted | — | no |
| gpt-6-astra | medium | 52 | 13.79 | 13.79 | routine | converted | — | no |

## Calculation checks

Keep 773 order rules, including 53 with a two-point minimum gap. Drop one CursorBench order because it creates a cycle: GPT-6.3 Astra `xhigh` above Claude Opus 5.6 `max`. At a two-point rounding step, 50 pairs tie. None of the 53 orders with a two-point minimum gap ties.

## Selection checks

The table uses the default pool and no remembered choice. Names are shortened to the distinct family names in the default pool. The results hold before and after the January 12 charge.

| Providers | Auxiliary | Routine | Demanding | Critical |
| --- | --- | --- | --- | --- |
| OpenAI | Luna max | Sol high | Sol max | Astra high |
| Anthropic | Sonnet low | Sonnet medium | Opus low | Opus high |
| Google | Helium low | Helium high | Helium xhigh | Neon high |
| OpenAI and Anthropic | Luna max | Sol high | Sol max | Opus high |
| OpenAI and Google | Luna max | Sol high | Sol max | Astra high |
| Anthropic and Google | Helium low | Sonnet medium | Opus low | Opus high |
| All three | Luna max | Sol high | Sol max | Opus high |

From all three providers, remove the chosen provider at each switch. The resulting orders are:

- Auxiliary: Luna max → Helium low → Sonnet low → empty.
- Routine: Sol high → Sonnet medium → Helium high → empty.
- Demanding: Sol max → Opus low → Helium xhigh → empty.
- Critical: Opus high → Astra high → Neon high → empty.

No baseline category is empty for any nonempty provider set. The first-choice tests change one setting or variant at a time, as specified in the guideline. The January charge changes none of those choices. Adding one of the five older measured variants at a time does not change the all-provider baseline.

| Test with all providers | Changes from the baseline |
| --- | --- |
| Auxiliary and routine minimums | No change. |
| Demanding minimum | −3 or −2: routine Sol medium and demanding Sol high. +1 or +2: demanding Opus low. +3: demanding Sonnet max. |
| Critical minimum | +1 or +2: Astra max. +3: Opus max. |
| Price range | $0.20–$0.28: routine Sol medium. $0.34–$0.50: auxiliary Sol low. $0.36–$0.50: demanding Opus low. |
| Remove one variant | Remove Sol high: routine Sol medium. Remove Sol max: demanding Opus low. Remove Luna low: auxiliary Sol low. Remove Luna max: auxiliary Luna xhigh. Remove Opus high: critical Opus xhigh. |
| Provider prices | OpenAI ×0.8: auxiliary Sol low. OpenAI ×1.25: routine Sol medium and demanding Opus low. Anthropic ×0.8: demanding Opus low. |

Without Sonnet low, Anthropic alone has no auxiliary choice. Without Helium high, Google alone has no routine choice. Raising demanding by one point removes the OpenAI-only demanding choice. With a critical minimum of 65, Google alone has no critical choice. At 67, OpenAI alone and OpenAI with Google have no critical choice. A minimum of 63 gives the same baseline as 64. In the sensitivity check the two floors differ only for critical minimum shifts of −3, +1 or +3 relative to each floor.

## Limits

Of the 35 default variants, 24 have only CursorBench as independent support. Seven cost estimates use it alone. Pearson correlation measures linear association. In the default pool, correlation with CursorBench is 0.9966 for capability and 0.9913 for cost. The cost correlation is 0.9895 when the five older measured variants are included. The sources give limited independent confirmation. They do not measure Slate tasks. The prices do not predict a bill for a Slate action. Public boards can change or stop showing rows. The two converted estimates are approximate and do not have a reproducible conversion here.

Sol high is one cent inside the routine range. Luna low sets the auxiliary price range without winning. In the OpenAI-only set, Astra medium qualifies for demanding but costs too much to enter the range. One provider gives no switch to a different provider. With only one model the critical category can be empty. When Pi has a Gemini credential, the default pool can send worker and retained main-session content to Google. The [routing guide](../docs/model-routing.md) describes the older settings that keep the four-model default pool and the limits on recovery.
