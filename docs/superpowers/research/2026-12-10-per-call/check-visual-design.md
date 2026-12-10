# Cross-check: C5 visual design

The ranked table is the only proposal that would answer who burned the most quota, and the weights it needs are not stored. The timeline, five-level icicle, skill pills, and per-call token bars describe a schema this app does not have. Skip 3D. Do not add ECharts, Recharts, elkjs, or three.js.

## Claims

CONFIRMED. Runtime deps are next 16.4.6, react 19.2.3, swr, Tailwind 4, and no chart library. The page is zinc-950 (`#09090b`) with zinc-900 / zinc-950 cards. Live updates already use `EventSource` on the monitor stream, coalesced at 500ms, plus SWR `refreshInterval` 4000. Agents have `parent_agent_id`, `type`, `subagent_type`, and `status`. `token_usage` is one upserted total per (`machine_id`, `session_id`, `model`) with input, output, cache-read, cache-write, and `cost`. Windows match the types: Claude `session` / `weekly` / `modelBreakdown.utilization`, OpenAI `windows`, Grok `weekly`, Antigravity `remainingPercent`. `@xyflow/react` 13.0.3 accepts React >=18. ECharts 6.1.0 has treemap, sunburst, and custom, not an icicle. A minimal three.js import was about 125KB gzip at 0.181, so "~200KB+" with helpers is the right scale.

WRONG. The burn timeline cannot be drawn. `machine_snapshots` is keyed by (`machine_id`, `kind`) and the upsert replaces `payload`. `daily_usage` is tokens by date, model, and project, not observed window percent. The icicle chain is not a parent chain: models sit on `token_usage`, not on agents, and calls have no `ttft_ms`, stop reason, or per-call tokens. Antigravity hooks report no tokens per call. Grok turns have tokens, but per-call latency is null; only tool markers have `duration_ms`. `DbProvider` is `anthropic` or `openai`. Grok and Antigravity are snapshot feeds, not `parent_agent_id` children. No column records spawn kind or a skill. Confidence pills need `snapshot_count` and `residual_pct`, and "two snapshots" contradicts the one-row key. Antigravity is remaining percent, not percent used. Sync state is `last_sync_at`, not a millisecond gauge. P50/P95 exist only as Antigravity `medianMs` and `p95Ms`. Recharts is not installed. `@visx/shape` 4.0.0 already peers React 18 or 19. `@react-three/fiber` 9.8 supports React 19.3; this app is on 19.2.3, so friction is not why to skip 3D.

UNVERIFIABLE. SkyWalking's ECharts dependency was not checked. The "~400 nodes" cliff, "3–4×" cost, and a 40–150 node fleet are not measured here.

## Do the charts answer the questions?

Exclusive/inclusive bars would name the top burner if the weights were real. The honest rank today is session and model token totals. Session analysis already sorts by tokens, duration, tools, and cost, and provider comparison shows the account windows. Drawing those totals as `~quota %` invents a weight. Grok input excludes cache reads, Claude stores `cache_read_tokens` separately, and cost is often 0 on flat plans. Inclusive burn double-counts until agent-level tokens exist.

The icicle shows ancestry. It does not name the top burner faster than a sorted table, which should be first on a laptop. The timeline answers when a window moved, not who, and the series does not exist.

The fleet tree does answer which agents are running. The monitor already splits working and idle by machine. Skill pills do not. A swimlane can use frontier calls (`kind`, `at`, `startedAt`, `model`, `tool`) and Grok `duration_ms`. It cannot label every bar with in/out/cache and TTFT. An inspector of byte counts and a redacted preview misses the request. Events already store `tool_name`, `summary`, and `content`, and the activity row shows the first two.

## Dark dashboard and the map

Horizontal labels on zinc-900 are readable. Amber-for-everything is not. The analytics accent is violet. The token trend uses emerald for cost, blue for tokens, and violet for sessions. Monitor amber means a stop. Quota bars, model spans, and cross-provider edges should not share it. Hatch plus a zinc-600 dash on `#09090b` is the low-confidence mark and the hardest to see.

Skip the 3D map. Nodes are text. Three Macs do not need a render loop or an SSR exception. A 2D map is enough at machines, sessions, and agents, with the model as a badge and tools aggregated by `tool_name`. One node per tool call blows past "under 400."

## What to change

One ranked table per account window: models by `utilization` where the provider sends it, otherwise by `token_usage`, and sessions by those tokens. Mark an estimate only after an allocator is stored. Add the waterfall beside the existing activity, agents, and sessions modes. Drop skill pills, the quota brush, and call-level token inspection until those fields exist. Keep the hand-rolled bars. Add `d3-hierarchy` only for an icicle with real parent weights. Add `@xyflow/react` only if the 2D map ships.

## Missed

The design ignores comparison versus session analysis, the provider window table, model and tool panels, the token trend, Antigravity call detail, and the monitor's machine filter with its 500ms coalesce. It also ignores the provider split that makes one percent scale false, and cards that still pair a light surface with `dark:bg-zinc-900`.
