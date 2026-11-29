import Image from "next/image";
import { DashboardGrid } from "@/components/dashboard/DashboardGrid";
import { RefreshControl } from "@/components/dashboard/RefreshControl";
import { NavLinks } from "@/components/ui/NavLinks";

export default function Home() {
  return (
    <main className="mx-auto w-full min-w-0 px-4 pb-8">
      <div className="titlebar-drag mb-4 flex flex-wrap items-center justify-between gap-y-2 pt-2">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-zinc-900 dark:text-white">
          <Image src="/icon.png" alt="" width={36} height={36} />
          LLM Usage Tracker
        </h1>
        <div className="titlebar-no-drag flex flex-wrap items-center gap-3 gap-y-2">
          <RefreshControl />
          <NavLinks current="/" />
        </div>
      </div>

      <DashboardGrid />
    </main>
  );
}
