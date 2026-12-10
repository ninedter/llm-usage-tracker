# C3 · Which subagent or model burned the most quota?

Rank actors within **one account and quota bucket**. A rise from 31% to 37% measures six percentage points (pp) of that allowance. A subagent’s share is an estimate. Report the measured movement, estimated shares, and unattributed remainder together. Five-hour, weekly, and model-specific limits can all move on the same call. Adding them counts the work repeatedly. For a cross-provider comparison, offer API-equivalent cost in USD with priced-call coverage as a separate metric.

## Capture the evidence once

Designate one sampler per account and provider, preferably the hub. Poll fresh upstream data every 60 seconds with jitter and backoff on throttling. For file-backed readers, ingest each new source observation once. Preserve genuine unchanged readings from fresh polls. Reading a cached response or snapshot again never advances coverage. Use opaque account identifiers shared across the three Macs and keep API-key traffic outside a subscription bucket unless billing scope is verified.

Claude exposes nullable `session`, `weekly`, and `modelBreakdown[].utilization`. Capture actual field presence before parser defaults can manufacture a zero. Preserve a model-specific reset when supplied upstream, otherwise mark a shared weekly reset as inferred. Codex exposes `windows[]` and `featureLimits[]`; preserve upstream bucket identity and duration before display labeling or sorting. Use Grok’s `weekly.percentage` and `readAt`. For Antigravity, prefer account `quota.observedAt` and normalize an enabled pool to `100 − remainingPercent`. A missing, stale, disabled, or expired observation supplies no baseline.

| Proposed SQLite table | Fields and purpose |
|---|---|
| `quota_sample` | Sample ID, provider, account, plan, bucket, scope, duration, source, source event ID, observed/received UTC times, used percentage, reporting increment, reset time, quality. Unique by source observation and bucket. |
| `model_call` | Stable call key, account, machine, session, actor, model/version, start/end UTC, timing uncertainty, disjoint token counts, source version. Upsert revisions under the same key. |
| `actor_link` | Child actor, parent actor, launch ID, link evidence and validity. One accepted parent per child. |
| `model_rate` | Provider, exact model, tier, context band, effective dates, per-million rates by token class, currency, source URL and revision. |
| `quota_allocation` | Bucket, bounding sample IDs, call key or residual category, pp, method version and quality. Atomically replace a recomputed interval. |

Index observations by account, bucket and time, and calls by account and completion time. Retain at least 30 days for seven-day reports and replay. For Claude, retain the final usage per `message.id` before the existing session/model aggregation. Link native Agent children by transcript/agent IDs. For external launches, propagate an opaque launch ID through `codex exec`, `agy -p`, `grok -p`, or Herdr’s `hc run`, then bind the child session at startup. Unlinked children keep their own calls under “Unknown parent.” Roll up each leaf once through machine → orchestrator → actor → model → call. Show parent self-use separately from its inclusive total.

## Give each call a weight

Multiply each disjoint token count by its applicable rate and sum, dividing by one million. Example standard API rates in USD per million tokens follow. Production joins the rate effective at call time. List-price equivalence is a proxy for relative subscription consumption. Prefer a validated plan-specific weight when available. [Anthropic cache pricing](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) · [OpenAI model pricing](https://developers.openai.com/api/docs/models/gpt-5.3-codex)

| Model | Fresh input | Cache read | Write 5 min / 1 h | Output |
|---|---:|---:|---:|---:|
| Claude Sonnet 4.6 | 3.00 | 0.30 | 3.75 / 6.00 | 15.00 |
| Claude Haiku 4.5 | 1.00 | 0.10 | 1.25 / 2.00 | 5.00 |
| GPT-5.3-Codex | 1.75 | 0.175 | Included in input | 14.00 |

Claude already separates fresh input, reads and writes. With unknown write lifetime, use the five-minute rate provisionally and rerun at the one-hour rate for sensitivity. Codex cached reads are included in input. Subtract them once. Preserve reported writes and split them out only when the model prices writes separately and its schema includes them in input. Count reasoning once at the output rate when included in output. Preserve nullable fields and flag inconsistent counters. Unknown model prices or missing call counts leave the ranking incomplete. Never infer Grok or Antigravity token usage from quota movement. [OpenAI cache accounting](https://developers.openai.com/api/docs/guides/prompt-caching)

## Allocate observed movement

Within one reset epoch, pool consecutive flat readings with the next rise. This gives calls before the visible tick a share. Start after the preceding rise, use each call once per bucket, and keep an open plateau provisional. If the meter reports in steps of one pp with consistent rounding, an endpoint difference has roughly ±1 pp quantization uncertainty. Retain fractional allocations internally. Display precision and rank ties should reflect that uncertainty.

For a block with observed increase `D`, select calls eligible for that account, model or feature scope. Let `W` be their total price weight. With independently established exclusive capture, allocate `D × wᵢ/W`. For ordinary shared use, learn a bucket-specific slope `k` (pp per equivalent dollar) from isolated runs spanning several ticks. Allocate `A = min(D, kW)`, split `A` by weight, and retain `D − A` as unattributed. For example, a six-pp rise, four predicted pp, and weights 3:1 yield three and one estimated pp, with two unattributed. A logged interactive session gets its own actor. The residual can include off-device human activity, missing agents, or pricing error. Unseen use can also coincide with overprediction. Without calibration or exclusive capture, show weighted shares among observed calls and leave the measured pp unattributed.

Start a new baseline at resets, plan changes, or unexplained decreases. Exclude the crossing interval. For a rolling or replenishing meter, label positive movement as net depletion because simultaneous expiry can hide spending. After a gap exceeding three expected polls, retain a same-epoch endpoint difference as unattributed and flag incomplete coverage. A saturated meter also hides further consumption. Correct collector times using heartbeat round-trip midpoint offsets, preserve uncertainty, and recompute after late sync. Vary plausible clock offsets and provider posting delays when testing rank stability.

For last five hours or seven days use elapsed UTC time. For today use midnight in the selected timezone. Select allocated calls by corrected completion time. Mark boundary blocks partial and show the possible residual range (zero to the full block residual) where timing is unknown. Display sample coverage, reporting lag, unknown share, and whether first place changes under plausible weights or timing. Only provider readings and reported token counts earn the **measured** label.

## Codex, validation, and first release

In eight recent local rollouts, all 91 sampled token-count events carried a numeric rate window and last-usage counters. The tracker currently reads cumulative totals. Merge fresh rollout windows into the account timeline by bucket, normalizing minutes to seconds and reset timestamps to UTC. A snapshot can narrow the attribution interval across all three Macs. Repeated or cached snapshots supply no new timing boundary without freshness evidence. Codex can rebroadcast previous usage on rate-limit updates. Accept last usage only when cumulative spending counters advance consistently within the originating thread and turn context. Quarantine discontinuities or multi-call gaps. Keep polling for idle periods and other clients. [Codex event implementation](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/mod.rs)

Validate with isolated single-actor runs, then interleave two machines and inject untracked usage, duplicate events, clock offsets, late sync and a reset. Fit slopes on separate runs. On held-out runs report predicted versus observed pp error, winner agreement against isolated controls, and how often withholding a collector still produces a confident winner. Require exact conservation of each observed block including residuals, identical replay totals, and no allocation across resets.

Ship Claude and Codex first: one sampler, deduplicated call rows, versioned prices, and a per-bucket ranking of observed call weights alongside measured quota movement. Enable pp estimates after isolated calibration. Show Grok and Antigravity history immediately; enable actor ranking per pool once calls, ownership and weights can be verified.
