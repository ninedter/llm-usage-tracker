import { AnalyticsWorkspace } from "@/components/analytics/AnalyticsWorkspace";
import { resolveAnalyticsSelection } from "@/lib/analytics-tabs";

export default async function AnalyticsPage({ searchParams }: PageProps<"/analytics">) {
  const { tab, provider: providerParam, section } = await searchParams;
  const selection = resolveAnalyticsSelection({ tab, provider: providerParam, section });
  return <AnalyticsWorkspace section={selection.section} provider={selection.provider} activeTab={selection.activeTab} />;
}
