import type { DbProvider } from "@/types";

export function isDbProvider(value: unknown): value is DbProvider {
  return value === "anthropic" || value === "openai" || value === "xai" || value === "google";
}

/**
 * Read a validated `?provider=` filter off a request URL.
 *
 * Anything unrecognised (including absent, "", or "all") means *no* filter —
 * i.e. show every provider — so the All tab and old clients that don't send the
 * param behave identically.
 */
export function readProvider(url: URL): DbProvider | undefined {
  const provider = url.searchParams.get("provider");
  return isDbProvider(provider) ? provider : undefined;
}
