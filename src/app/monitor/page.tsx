import { AgentMonitorPanel } from "@/components/monitor/AgentMonitorPanel";
import { ProviderUsageStrip } from "@/components/monitor/ProviderUsageStrip";
import { NavLinks } from "@/components/ui/NavLinks";

export default function MonitorPage() {
  return (
    <main aria-label="Live monitor" className="mx-auto flex h-[calc(100dvh-2rem)] min-h-96 w-full min-w-0 flex-col px-4 pb-2">
      <header className="titlebar-drag mb-4 flex flex-shrink-0 justify-end pt-2">
        <nav aria-label="Page navigation" className="titlebar-no-drag flex max-w-full flex-wrap items-center justify-end gap-1.5 max-[360px]:[&_svg]:hidden max-sm:[&_a]:gap-1 max-sm:[&_a]:px-2 max-sm:[&_a]:text-sm sm:gap-3">
          <NavLinks current="/monitor" />
        </nav>
      </header>
      <ProviderUsageStrip />
      <div className="min-h-0 flex-1 overflow-hidden">
        <AgentMonitorPanel />
      </div>
    </main>
  );
}
