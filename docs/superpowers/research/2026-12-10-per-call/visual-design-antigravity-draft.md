# UI & Visualization Architecture: Quota Analytics, Live Monitor, and Topology Map

Designed for Next.js 16 App Router, React 19, Tailwind CSS 4 (`zinc-950`/`zinc-900` surfaces, `amber` for quota/model spend, `emerald` for live health/tools), SWR for snapshot queries, and Server-Sent Events (SSE) for sub-second updates.

---

## 1. Quota Attribution Analytics ("Who Burned the Most Quota?")

### Recommended Charts & Why
Avoid relying on a single treemap or sunburst: treemaps obscure parent–child lineage and distort area comparisons across different aspect ratios, while sunbursts curve labels into illegibility for long session IDs and cross-provider command names. Sankey diagrams also tangle quickly across five tiers.

Instead, pair **three synchronized views** scoped to a selected provider quota window (e.g., Claude 5h/Weekly, Codex rate window, Grok weekly, Antigravity per-model %):

1. **Quota Burn Timeline (top, compact area/line chart):** Plots actual observed provider quota utilization against summed token-weighted call estimates over time. Users brush a spike window to filter the breakdown below.
2. **Zoomable Horizontal Icicle Chart (left/top main panel):** Renders the 5-tier hierarchy (`Machine → Session → Agent/Subagent → Model → Call`) left-to-right or top-to-bottom. Unlike treemaps, every tile preserves crisp horizontal text, exact ancestry breadcrumbs, and immediate proportional width comparison.
3. **Ranked Attribution Table with Inline Bars (right/bottom):** Sorts entities at the current drill level by **Exclusive Burn** (own calls) or **Inclusive Burn** (including child subagents), preventing double-counting of orchestrators.

### Drill-Down Levels
- **L1 — Machine:** Collector status, sync lag (`ms`), total estimated window share per provider, session count.
- **L2 — Orchestrator Session:** Duration, root provider, cross-provider fan-out badges (`claude → codex, agy`), total weighted tokens, estimated `%` of window.
- **L3 — Agent / Subagent:** Spawn mechanism badge (`Agent-tool`, `codex exec`, `agy -p`, `grok -p`, `hc run`), active skill tag, exclusive vs. inclusive quota share, child count.
- **L4 — Model:** Input, output, cache-read, and cache-write token totals; call count; P50/P95 latency; quota weight factor.
- **L5 — Individual Call:** Timestamp, call ID, token counts, latency (`ttft_ms`, `total_ms`), stop reason, tool call count, and metadata-only payload preview (`input_chars: 4820`, `text: <redacted>`).

### Showing Estimated Quota & Confidence
Because providers expose account-level quota windows rather than per-subagent billing, attribution is always a modeled allocation. Encode uncertainty directly into the UI rather than burying it in a footer:

- **Typography:** Direct provider readings render clean (`64.0%`). Derived subagent/model figures always use a tilde and optional range (`~18.4% ±2.1%`).
- **Bar Encoding:** High-confidence bars use solid `amber-500`; medium uses translucent `amber-500/70` with a thin error whisker; low uses diagonal hatching (`repeating-linear-gradient`) with a dashed `zinc-600` border.
- **3-Tier Confidence Pill:**
  - `HIGH` (emerald dot): ≥2 quota snapshots bracket the window, low concurrency, <5% unattributed residual.
  - `MED` (amber dot): Multiple concurrent sessions sharing one quota window or inferred cache-token weighting.
  - `LOW` (zinc dashed): Missing quota delta snapshot; falling back to static token-ratio heuristic.
- **Hover Popover:** Surfaces `method`, `snapshot_count`, `residual_pct`, and `token_weight_model`.

```text
+----------------------------------------------------------------------------------+
| Provider: [Claude 5h v]  Window: [Last 5h | 64.0% Used]  Metric: [~Quota % v]    |
+----------------------------------------------------------------------------------+
| QUOTA BURN OVER TIME (Brush to filter)            --- Observed %  === Est. Sum   |
| 100% |                                              .---'                        |
|  50% |            .---"""""---.         .----------'   [//// brushed ////]       |
|   0% +------------+-----------+---------+--------------+-------------------------|
|      15:00       16:00       17:00     18:00          19:00                      |
+----------------------------------------------------------------------------------+
| Breadcrumb: All Machines > mac-studio > sess_9f2a > [All Subagents]              |
+----------------------------------------+-----------------------------------------+
| HIERARCHY ICICLE (click to zoom)       | RANKED BREAKDOWN (Exclusive | Inclusive)|
| +------------------------------------+ | 1. codex-exec #4  [codex]  [MED  amber] |
| | mac-studio (~48.2%)                | |    [===========|±1.8%]     ~21.4%       |
| +----------------------+-------------+ |    calls: 38 | tok: 412k                |
| | sess_9f2a (~39.1%)   | sess_2b1c   | | 2. agent:research [claude] [HIGH emer.] |
| +------------+---------+-------------+ |    [========]              ~14.2%       |
| | codex-exec | agent:  | agy -p      | |    calls: 19 | tok: 280k                |
| | (~21.4%)   | research| (~3.5%)     | | 3. agy -p worker  [agy]    [LOW  hatch] |
| +------------+---------+-------------+ |    [////]                  ~3.5% ±1.9%  |
| | o3-mini | sonnet-4   | gemini-pro  | |    calls: 6  | tok: 51k                 |
| +---------+------------+-------------+ | Residual unattributed: ~2.9%            |
+----------------------------------------+-----------------------------------------+
```

---

## 2. Live Monitor (Active Skills, Agents & Per-Call Detail)

### Layout: Three-Pane Trace Console
A SkyWalking/Jaeger-style **Fleet Tree + Swimlane Waterfall + Slide-Over Inspector** handles concurrent multi-agent execution far better than a chat log or flat table:

- **Left Rail — Active Fleet Tree (`~260px`):** Groups running sessions by machine. Child processes (`codex exec`, `hc run`, `Agent-tool`) nest under their parent orchestrator with provider color pips, active **skill pills** (e.g., `skill:web-perf`), pulsing emerald indicators for active spans, and a live `tok/min` micro-counter.
- **Center Pane — Live Swimlane Waterfall:** Each agent/subagent owns a collapsible swimlane on a shared relative time axis (`-60s → now`).
  - **Model Calls (`amber` bars):** Display model short-name, `in/out/cache` token counts, and `TTFT + total_ms`. In-flight streaming calls show an animated leading edge.
  - **Tool / MCP Calls (`emerald`/`cyan` nested bars):** Display `tool_name`, exit status, `latency_ms`, `arg_keys`, and `result_bytes`.
- **Right Drawer — Span Inspector (`~360px`, closed by default):** Opens when clicking any bar. Displays structured schema fields (`provider`, `model`, `tokens: {in, out, cache_read}`, `latency_ms`, `tool_name`, `input_keys: string[]`, `input_bytes`, `result_bytes`, `preview: <redacted>`).

### Preventing Screen Overload
- **Auto-Fold Completed Subtrees:** Only running agents and the last 2 minutes of spans expand by default. Completed subagents collapse into single summary chips (`14 calls · 42k tok · 18.2s`).
- **SSE Frame Batching + Follow Lock:** Buffer incoming SSE events in a `300ms` batch queue before updating React state to avoid layout thrash during rapid tool loops. Scrolling or selecting a span auto-pauses live follow, displaying a floating `"9 new spans · Jump to live"` pill.
- **Noise-Floor Coalescing & Filters:** Merge bursts of tiny (`<50ms`) consecutive file-read/stat tool calls into a single expandable cluster bar (`read_file ×6 · 110ms`). Provide one-click filter chips: `Active only`, `Errors / >5s`, `Models only`, `Cross-provider`.

```text
+--------------------+-------------------------------------------+-----------------+
| ACTIVE FLEET       | WATERFALL: sess_9f2a  [Follow: ON]        | SPAN INSPECTOR  |
| [Active v] [Err]   | Filters: [All] [Models] [Tools] [>5s]     | (click a bar)   |
|                    | Time:  -30s        -15s        now        |                 |
| v mac-studio (●)   | v orchestrator [skill:plan]               | TYPE: model     |
|  v sess_9f2a       |   [=== sonnet-4 (4.1k tok · 2.8s) ===]    | model: sonnet-4 |
|    ● orchestrator  |       [tool:grep 42ms]                    | status: stream  |
|      [skill:plan]  |       [read_file x4 · 95ms]               | ttft_ms: 410    |
|    ● codex-exec #4 | v codex-exec #4 [hc:pane-2] [codex]       | in_tok:  18420  |
|      [hc:pane-2]   |         [===== o3 (11k tok · 6.4s) =====] | out_tok: 940    |
|    ○ agy-worker    |                 [tool:bash 1.9s]          | cache_r: 14200  |
|      (done 12s)    |                   [== o3 (streaming...)>>]| prompt:         |
| > mac-mini-1 (○)   | > agy-worker (6 calls · 31k tok · 9.1s)   |  <redacted>     |
| > mac-mini-2 (●)   |                                           |                 |
+--------------------+-------------------------------------------+-----------------+
```

---

## 3. The Map: 3D Horizon Map vs. 2D Tiered Flow Map

### Trade-Offs
- **Readability:** SkyWalking Horizon's 3D cubes look striking on a wall display, but 3D perspective introduces node occlusion, foreshortened edge thickness, and unreadable angled labels. Our nodes carry dense, text-heavy identifiers (`mac-studio`, `codex exec`, `mcp:github`, `~18.4%`) where side-by-side legibility matters more than spatial novelty.
- **Performance:** Keeping a continuous WebGL (`three.js`) loop with animated packet tubes open in a pinned browser tab consumes GPU/battery on Macs, adds ~200KB+ gzipped JS, and introduces SSR/WebGL context-loss friction in Next.js 16. With a realistic fleet size of ~40–150 nodes across three Macs, WebGL buys zero throughput benefit.
- **Engineering Effort:** 3D requires camera controls, raycast hit-testing, billboarded text sprites, and accessibility fallbacks—roughly 3–4× the build and maintenance cost of a 2D graph.

### Recommendation: 2D Left-to-Right Tiered Flow Map
Adopt **SkyWalking's Flat Service Map** layout enriched with **Horizon's visual cues** in 2D:

- **Five fixed vertical tier columns:** `Machines → Sessions → Agents/Subagents → Models → Tools/MCP`, rendered inside subtle `zinc-900/60` column lanes.
- **Horizon cues in 2D:** Each node card carries a colored **status ring** (emerald = active, amber = near quota threshold, pulsing red beacon = error/429 rate limit) and a compact **traffic pill** (`12k tok/m` or `~14%`). Active edges animate with flowing dashed strokes—**cyan/emerald** for standard calls, **amber** for cross-provider delegation, and stroke thickness scaled to call/token rate.
- **Interaction:** Clicking a node highlights its upstream/downstream path and opens the shared detail card with links to **Analytics** and **Live Waterfall**. Keep the graph payload renderer-agnostic (`{ nodes, edges, tier }`) so an optional 3D kiosk view could still be layered later without backend changes.

```text
  MACHINES         SESSIONS         AGENTS / SUBAGENTS     MODELS          TOOLS / MCP
+------------+   +------------+   +------------------+   +------------+   +------------+
| mac-studio |   | sess_9f2a  |   | orchestrator     |   | sonnet-4   |   | bash       |
| (●) 48%    |==>| [claude]   |==>| [skill:plan]     |==>| [32k/m]    |-->| [14/m]     |
+------------+   +------------+   +------------------+   +------------+   +------------+
                       |                 : (amber: cross-provider)
                       |                 v
                       |          +------------------+   +------------+   +------------+
                       |          | codex-exec #4    |   | codex-o3   |   | mcp:github |
                       +--------->| [hc:pane-2] (●)  |==>| [!] 429    |-->| [6/m]      |
                                  +------------------+   +------------+   +------------+
                                                         (red pulse beacon)
```

---

## 4. Library Options & Trade-Offs

| Library | Best Role Here | Pros (Next.js 16 / React 19 / Tailwind 4) | Cons / Risks | Verdict |
| :--- | :--- | :--- | :--- | :--- |
| **React Flow (`@xyflow/react`)** | 2D Tiered Flow Map | First-class React 19 support; nodes are plain React + Tailwind components (pills, rings, beacons are trivial); built-in animated SVG edges, pan/zoom, minimap. | DOM-backed, slows past ~400 visible nodes (well above our ~50–150 node fleet). | **Recommended for Topology Map** |
| **Apache ECharts** | Analytics (Burn timeline, Icicle/Sunburst/Treemap) | Battle-tested (used in SkyWalking UI); Canvas rendering handles dense timelines smoothly; framework-agnostic (`useRef` avoids React 19 issues); built-in brush & dark themes. | Larger bundle unless tree-shaken via `echarts/core`; styling lives in JS config rather than Tailwind. | **Recommended for Analytics** |
| **D3 (`d3-hierarchy`, `d3-scale`)** | Headless layout math (Icicle & Waterfall time axis) | Zero React version coupling; tiny tree-shaken footprint; lets React render Tailwind-styled SVG/HTML directly. | Must build tooltips, zoom, and axes yourself. | **Recommended helper for Waterfall & custom Icicle** |
| **visx** | Custom React SVG charts | Composable D3-backed React primitives; clean Tailwind integration. | Modular packages have historically lagged React 19 peer deps; verbose for interactive brush/zoom. | **Optional alternative to ECharts** |
| **Recharts** | Simple static cards | Low ceremony for basic bar/area charts. | Poor performance under live SSE bursts; no icicle, waterfall, or node-graph primitives. | **Keep only if already used for summary cards** |
| **three.js / react-three-fiber** | 3D Horizon Map | Exact 3D cube/tube aesthetic and smooth particle animations. | Heavy bundle, R3F React 19 ecosystem friction, poor label legibility, high GPU/battery draw. | **Skip** |
| **deck.gl** | 100k+ GPU point/edge maps | Extreme WebGL/WebGPU scale. | Massive API/bundle overhead; ill-suited for text-dense ~100-node agent graphs. | **Skip** |

### Recommended Frontend Pairing
- **Topology Map:** `@xyflow/react` with deterministic 5-column layout (custom column packer or `elkjs`) and Tailwind node cards.
- **Analytics:** `echarts/core` (tree-shaken line/bar/custom-icicle) *or* `d3-hierarchy` + Tailwind SVG for tighter visual cohesion with `zinc-900` cards.
- **Live Waterfall:** Custom virtualized HTML/SVG timeline (`d3-scale` + `@tanstack/react-virtual`) driven by a 300ms-batched SSE reducer—faster and far easier to inspect than forcing trace bars into a charting library.
