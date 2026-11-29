"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const vscode = require("vscode");

function editorTabs() {
  const tabs = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      tabs.push({
        label: tab.label,
        viewType: tab.input && tab.input.viewType ? tab.input.viewType : null,
      });
    }
  }
  return tabs;
}

// New VS Code shows the origin as a native browser tab. VS Code forks
// identify the Simple Browser webview by its namespaced view type.
function isAnalyticsTab(tab, origin) {
  return tab.label === new URL(origin).host || /(?:^|-)simpleBrowser\.view$/.test(tab.viewType || "");
}

async function waitForSimpleBrowserTab(origin) {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const tabs = editorTabs();
    if (tabs.some((tab) => isAnalyticsTab(tab, origin))) return tabs;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return editorTabs();
}

async function run() {
  const report = { activated: false };
  try {
    const extension = vscode.extensions.getExtension("llm-usage-tracker.llm-usage-tracker-ide");
    assert.ok(extension, "Installed LLM Usage Tracker extension was not found.");
    await extension.activate();
    const commands = await vscode.commands.getCommands(true);
    for (const id of [
      "llmUsageTracker.refresh",
      "llmUsageTracker.openDashboard",
      "llmUsageTracker.openMonitor",
      "llmUsageTracker.openAntigravityAnalytics",
      "llmUsageTracker.configureHub",
      "llmUsageTracker.showMenu",
    ]) {
      assert.ok(commands.includes(id), `Missing command ${id}`);
    }

    const ready = await vscode.commands.executeCommand("llmUsageTracker.refresh");
    report.ready = ready;
    assert.equal(ready.phase, "ready");
    assert.match(ready.statusBar, /72%/);
    assert.equal(ready.sections.find((section) => section.id === "antigravity").state, "unavailable");
    assert.equal(ready.sections.find((section) => section.id === "claude").state, "ok");

    const hub = process.env.LLM_USAGE_TRACKER_FIXTURE;
    const hits = await (await fetch(`${hub}/control/hits`)).json();
    report.summaryRequests = hits.length;
    assert.ok(hits.some((hit) => hit.url.startsWith("/api/ide/v1/summary") && String(hit.accept).includes("application/json")));

    const dashboard = await vscode.commands.executeCommand("llmUsageTracker.openDashboard");
    const monitor = await vscode.commands.executeCommand("llmUsageTracker.openMonitor");
    const analytics = await vscode.commands.executeCommand("llmUsageTracker.openAntigravityAnalytics");
    report.dashboard = dashboard;
    report.monitor = monitor;
    report.analytics = analytics;
    assert.deepEqual(dashboard, { url: `${hub}/`, openedWith: "external" });
    assert.deepEqual(monitor, { url: `${hub}/monitor`, openedWith: "external" });
    assert.deepEqual(analytics, { url: `${hub}/analytics?tab=antigravity`, openedWith: "simpleBrowser" });
    const tabs = await waitForSimpleBrowserTab(hub);
    report.tabs = tabs;
    assert.ok(
      tabs.some((tab) => isAnalyticsTab(tab, hub)),
      `simpleBrowser.show did not open an editor tab. Open tabs: ${JSON.stringify(tabs)}`,
    );

    const failed = await fetch(`${hub}/control/fail`);
    assert.equal(failed.status, 204);
    const stale = await vscode.commands.executeCommand("llmUsageTracker.refresh");
    report.stale = stale;
    assert.equal(stale.phase, "stale");
    const claude = stale.sections.find((section) => section.id === "claude");
    assert.equal(claude.state, "stale");
    assert.match(claude.summary, /72%/);
    assert.match(stale.statusBar, /72%/);
    report.activated = true;
  } catch (error) {
    report.error = error instanceof Error ? error.stack || error.message : String(error);
    report.tabs = report.tabs || editorTabs();
    throw error;
  } finally {
    fs.writeFileSync(process.env.LLM_USAGE_TRACKER_RESULT, JSON.stringify(report));
  }
}

module.exports = { run };
