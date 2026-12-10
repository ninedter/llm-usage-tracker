# xc-quota: cross-check of C3-quota-attribution.design.md (Codex, OpenAI)

Method: read-only `jq` counts over ~/.codex/sessions/2026/12 (89 rollouts), plus Read of src/lib/db.ts. No text was copied. Grep was unavailable in this session; I used `jq` through Bash, and approval was needed for each call.

## 1. Rate-limit snapshot claim
- **CONFIRMED, with a caveat.** I found 5,244 `token_count` events. All of them have `info` non-null and `rate_limits` non-null, and all have `rate_limits.primary.used_percent` numeric. The design's "91 events in eight rollouts" is a small sample of the same pattern.
- **Caveat 1: `secondary` is null in all 5,244 events.** This account's snapshot is `limit_id=codex`, `plan_type=pro`, with a single `primary` window of `window_minutes=10080` (weekly). No 5-hour window appears in December. The design says Codex "exposes `windows[]` and `featureLimits[]`", but the rollout shape is `primary`/`secondary`. The design should name the rollout fields it ingests and not assume more than one window.
- **Caveat 2: `used_percent` is an integer-valued float** (0.0 to 7.0 observed). Quantisation of 1 pp is confirmed.
- **Caveat 3: `resets_at` jitters by 1 s inside one epoch.** I saw 1797492424 and 1797492425, and 1796887623 and 1796887624. A reset-epoch key built on exact `resets_at` would split one epoch into two. Bucket it, for example by rounding to the minute, or compare with a tolerance of a few seconds.
- **Duplicates are real.** 29 consecutive repeats of `total_token_usage.total_tokens` (an adjacent `token_count` whose total did not advance) occurred. This supports the design's warning that rate-limit updates rebroadcast prior usage. Its "accept last usage only when cumulative counters advance" rule is correct and necessary.
- **No decreases within an epoch** (0 found). Reset detection by a change in `resets_at` is therefore sufficient for Codex.
- **UNVERIFIABLE:** the exact key set of `last_token_usage`. My key-listing query returned nothing, so I did not confirm the `reasoning_output` and `cached_input` fields. Check this before locking the schema.

## 2. Attribution maths
- **Interval apportionment (pool flat readings with the next rise): sound.** The ±1 pp quantisation bound is correct. A rise of D≥1 at time t can really have started anywhere after the preceding rise, so pooling is right.
- **Per-call snapshots change the picture for Codex.** Each call carries its own snapshot, so the interval between two snapshots usually holds a single call. For Codex the unit becomes "the call that crossed the tick", and the apportionment degenerates to near exact attribution. The design says so only loosely. It should state that a tick lands on the call that was running when the integer changed, ±1 call.
- **Shared account breaks the measurement.** The snapshot reflects every client and machine on the account, and the human's interactive use and other Macs move the same counter. The design covers this with the `k`-slope and residual. I agree, but the min(D, kW) cap can mask over-prediction and under-prediction. It is honest about that.
- **Price weights:** list-price equivalence is a proxy only. Subscription burn is not guaranteed to be proportional to API price, and the design admits this. Cache-read subtraction for Codex (cached input is included in input) is correct. Counting reasoning once at the output rate is correct if reasoning is included in output. That needs checking against the real counters.
- **Gaps and resets:** baseline restarts at a reset, and excluding the crossing interval, are right. The three-poll gap rule is reasonable.
- **Three machines, one account:** the design says to use one sampler, preferably the hub. For Codex the rollouts live on each Mac, so snapshots arrive via collector sync, not hub polling. The "freshness" rule (do not count re-read snapshots) matters here. Also, order snapshots by observed time and not arrival time, or late syncs will invert the timeline.
- **Clock skew:** the heartbeat-midpoint offset correction is sensible but heavy for version one.

## 3. Fit with src/lib/db.ts
- **Partially fits.** The repo uses `CREATE TABLE IF NOT EXISTS` constants, a `machine_id TEXT NOT NULL DEFAULT 'local'` column, composite `PRIMARY KEY (machine_id, ...)`, INTEGER epoch timestamps (not ISO strings), and `ALTER TABLE ... ADD COLUMN` migrations guarded by `PRAGMA table_info`.
- **Gaps in the design:**
  - New tables need `machine_id` in their primary keys, and `session_id` is only unique per machine.
  - Synced tables get `sync_seq` plus insert/update triggers (`migrateSyncStorage`). Any table that must reach the hub, such as `model_call`, needs this. `quota_sample` and `quota_allocation` should be hub-only or derived, not synced.
  - `codex_ingest` (a per-file byte offset) is the existing local-only pattern; reuse it for ingest cursors.
  - `actor_link` overlaps `agents.parent_agent_id` and `metadata`. Extend `agents` with a launch-ID column first.
  - `model_call` overlaps `token_usage`, which holds one row per (session, model). Keep both, and write per-call rows additionally.
- **Over-built for now:** `model_rate`, `quota_allocation` and `actor_link` are not needed in version one.

## 4. Cheapest first version
1. Add one `quota_sample` table (machine_id, provider, bucket, used_percent, resets_at, observed_at). Fill it from the Codex rollout `rate_limits` plus the existing Claude/Grok/Antigravity polls, de-duplicated on (bucket, observed_at, used_percent).
2. Add `model_call` (machine_id, session_id, call_key, model, token classes, ts) for Codex only.
3. Show one view: "calls between snapshot i and i+1", with raw tokens and pp delta side by side. No pp estimate and no price weights.
4. Add a static price table and the slope `k` later, after isolated-run calibration.

## Missed by the report
- The single-window (weekly-only) Codex account shape, and the `resets_at` ±1 s jitter.
- Rollout duplicates: 29 adjacent identical `total_tokens` values.
- `codex exec` children in separate rollouts all share one weekly counter, which is the main concurrent-attribution case; the design should name it.
- Retention: 5,244 events in one month is small, so the 30-day retention is cheap.
