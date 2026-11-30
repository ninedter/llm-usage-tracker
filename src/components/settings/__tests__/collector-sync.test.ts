import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { CollectorSync } from "../CollectorSync";
import type { CollectorStatus } from "@/types";

it("shows snapshot warnings to a collector operator", () => {
  const collector: CollectorStatus = {
    hub_url: "http://hub.invalid", machine_id: "test-machine", state: "ok",
    interval_minutes: 10, last_success_at: null, next_sync_at: null,
    live_enabled: true, last_live_at: 1000, live_requests_total: 3,
    last_error: null, rejected_total: 0,
    snapshot_warnings: ["grok_sessions snapshot exceeds 4 MiB"],
  };
  const html = renderToStaticMarkup(React.createElement(CollectorSync, { collector, onRefresh: async () => {} }));
  expect(html).toContain("Snapshot warnings");
  expect(html).toContain("grok_sessions snapshot exceeds 4 MiB");
  expect(html).toContain("Live Monitor</dt><dd>on</dd>");
  expect(html).toContain("Last live update</dt><dd>");
  expect(html).toContain("Live requests</dt><dd>3</dd>");
});

it("shows the live Monitor switch on the hub", () => {
  const html = renderToStaticMarkup(React.createElement(CollectorSync, { collector: null, onRefresh: async () => {} }));
  expect(html).toContain('type="checkbox"');
  expect(html).toContain('aria-label="Live Monitor from other machines"');
  expect(html).toContain("<span>Live Monitor from other machines</span>");
  expect(html).toContain('type="checkbox" aria-label="Live Monitor from other machines" disabled=""');
  expect(html).toContain("Collectors send agent activity within seconds while they&#x27;re busy, and nothing while idle.");
});
