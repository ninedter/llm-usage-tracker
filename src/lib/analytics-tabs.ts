export const ANALYTICS_TABS = ["insights", "sessions", "tools", "files", "models"] as const;
export type AnalyticsTab = typeof ANALYTICS_TABS[number];

export const ANALYTICS_PROVIDERS = ["all", "anthropic", "openai", "grok", "antigravity"] as const;
export type AnalyticsProvider = typeof ANALYTICS_PROVIDERS[number];

export const ANALYTICS_SECTIONS = ["comparison", "sessions"] as const;
export type AnalyticsSection = typeof ANALYTICS_SECTIONS[number];

// A Map, not an object literal: `?provider=constructor` must not reach Object.prototype.
const PROVIDER_ALIASES = new Map<string, AnalyticsProvider>([["claude", "anthropic"]]);
const DEFAULT_TAB: AnalyticsTab = "insights";

type SearchValue = string | string[] | undefined;

export interface AnalyticsSelection {
  section: AnalyticsSection;
  provider: AnalyticsProvider;
  activeTab: AnalyticsTab;
}

function first(value: SearchValue): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === "string" ? raw.trim().toLowerCase() : undefined;
}

function parseProvider(value: string | undefined): AnalyticsProvider | null {
  if (!value) return null;
  return PROVIDER_ALIASES.get(value) ?? ANALYTICS_PROVIDERS.find((provider) => provider === value) ?? null;
}

function parseSection(value: string | undefined): AnalyticsSection | null {
  return value === "comparison" || value === "sessions" ? value : null;
}

function tabFor(tab: string | undefined, section: AnalyticsSection): AnalyticsTab {
  return section === "sessions" ? ANALYTICS_TABS.find(value => value === tab) ?? DEFAULT_TAB : DEFAULT_TAB;
}

/**
 * Resolve `?section=`, `?provider=` and `?tab=` into a safe selection.
 * Unknown or repeated values never throw. Only the first value is used.
 *
 * `/analytics` and `?provider=` alone stay on Usage comparison. `?section=sessions`
 * opts into Session analysis. A recognized historic tab (`sessions`, `tools`,
 * `files`, `models`, `insights`) does the same when no section is present.
 * `?tab=antigravity` with no provider parameter is the pre-selector IDE link:
 * Antigravity session analysis on Insights. An explicit `section=comparison`
 * ignores a stray tab, including that legacy value.
 */
export function resolveAnalyticsSelection(params: {
  tab?: SearchValue;
  provider?: SearchValue;
  section?: SearchValue;
}): AnalyticsSelection {
  const tab = first(params.tab);
  const explicitProvider = first(params.provider);
  const explicitSection = parseSection(first(params.section));
  let provider = parseProvider(explicitProvider) ?? "all";
  const legacyAntigravity = tab === "antigravity" && explicitProvider === undefined;
  const historicTab = tab !== undefined && (ANALYTICS_TABS as readonly string[]).includes(tab);
  const section: AnalyticsSection = explicitSection ?? (legacyAntigravity || historicTab ? "sessions" : "comparison");
  if (legacyAntigravity && section !== "comparison") provider = "antigravity";
  return { section, provider, activeTab: tabFor(tab, section) };
}

/**
 * Canonical URL. Comparison omits `section` and any tab. Session analysis
 * writes `section=sessions` and the chosen non-default tab. "all" omits `provider`.
 */
export function analyticsHref(provider: AnalyticsProvider, tab: AnalyticsTab, section: AnalyticsSection): string {
  const query = new URLSearchParams();
  if (provider !== "all") query.set("provider", provider);
  if (section === "sessions") {
    query.set("section", "sessions");
    if (tab !== DEFAULT_TAB) query.set("tab", tab);
  }
  const search = query.toString();
  return search ? `/analytics?${search}` : "/analytics";
}
