import { redirect } from "next/navigation";
import { analyticsHref } from "@/lib/analytics-tabs";

// Bookmarks to the original standalone view open Antigravity session analysis.
export default function AntigravityAnalyticsPage() {
  redirect(analyticsHref("antigravity", "insights", "sessions"));
}
