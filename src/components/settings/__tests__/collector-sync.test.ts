import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { CollectorSync } from "../CollectorSync";
import type { CollectorStatus } from "@/types";

it("shows snapshot warnings to a collector operator", () => {
  const collector: CollectorStatus = {
    hub_url: "http://hub.invalid", machine_id: "test-machine", state: "ok",
    interval_minutes: 10, last_success_at: null, next_sync_at: null,
    last_error: null, rejected_total: 0,
    snapshot_warnings: ["grok_sessions snapshot exceeds 4 MiB"],
  };
  const html = renderToStaticMarkup(React.createElement(CollectorSync, { collector, onRefresh: async () => {} }));
  expect(html).toContain("Snapshot warnings");
  expect(html).toContain("grok_sessions snapshot exceeds 4 MiB");
});
