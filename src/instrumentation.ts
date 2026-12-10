// Next.js instrumentation hook — runs once when the server process boots
// (`next dev` and the Docker container alike).
//
// This is what makes Codex/OpenAI activity show up at all: it backfills recent
// ~/.codex rollout logs, then tails them for new events. The Claude watcher is
// its token-only twin: hooks already stream Claude sessions/events live, but
// only the ~/.claude/projects transcripts know the per-model token counts.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return; // skip edge/browser runtimes

  const { startPreviewMaintenance } = await import("@/lib/telemetry/retention");
  startPreviewMaintenance();

  const { startCodexWatcher } = await import("@/lib/providers/codex-watcher");
  startCodexWatcher();

  const { startClaudeUsageWatcher } = await import("@/lib/providers/claude-watcher");
  startClaudeUsageWatcher();

  const { startGrokTelemetryWatcher } = await import("@/lib/telemetry/grok-watcher");
  startGrokTelemetryWatcher();

  const { startAntigravityTelemetryWatcher } = await import("@/lib/telemetry/antigravity-watcher");
  startAntigravityTelemetryWatcher();

  const { startLinker } = await import("@/lib/telemetry/linker");
  startLinker();

  // Hub only: account quotas at fleet cadence (the sampler skips collectors).
  const { startQuotaSampler } = await import("@/lib/telemetry/quota-sampler");
  startQuotaSampler();

  const { startForwarder } = await import("@/lib/sync/forwarder");
  startForwarder();
}
