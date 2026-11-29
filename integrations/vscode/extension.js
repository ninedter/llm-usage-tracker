"use strict";

const vscode = require("vscode");
const {
  DEFAULT_HUB,
  commandModel,
  fetchSummary,
  hubUrlFor,
  selectUserValue,
  settleSummary,
  statusBarText,
  statusTooltip,
} = require("./summary-client");

const STATUS_ICON = {
  ok: "$(pulse)",
  stale: "$(warning)",
  unavailable: "$(cloud-offline)",
};

function readSetting(name, fallback) {
  return selectUserValue(vscode.workspace.getConfiguration("llmUsageTracker").inspect(name), fallback);
}

function readHubUrl() {
  const value = readSetting("hubUrl", DEFAULT_HUB);
  return typeof value === "string" && value.trim() ? value.trim() : DEFAULT_HUB;
}

function refreshIntervalMs() {
  const seconds = Number(readSetting("refreshIntervalSeconds", 60));
  return Math.min(900, Math.max(15, Number.isFinite(seconds) ? seconds : 60)) * 1000;
}

class SummaryItem extends vscode.TreeItem {
  constructor(section) {
    const collapsible = section.details.length
      ? vscode.TreeItemCollapsibleState.Expanded
      : vscode.TreeItemCollapsibleState.None;
    super(section.label, collapsible);
    this.id = section.id;
    this.description = section.state === "ok" ? section.summary : `${section.summary} (${section.state})`;
    this.tooltip = [section.summary, ...section.details].join("\n");
    this.iconPath = new vscode.ThemeIcon(
      section.state === "ok" ? "pass" : section.state === "stale" ? "warning" : "circle-slash",
    );
    this.contextValue = `llmUsageTracker.${section.state}`;
    this.accessibilityInformation = {
      label: `${section.label}, ${section.state}, ${section.summary}`,
    };
    this.children = section.details.map((detail, index) => {
      const child = new vscode.TreeItem(detail, vscode.TreeItemCollapsibleState.None);
      child.id = `${section.id}:${index}`;
      child.tooltip = detail;
      child.contextValue = "llmUsageTracker.detail";
      return child;
    });
  }
}

class SummaryProvider {
  constructor() {
    this._change = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._change.event;
    this.summary = settleSummary(null, "Waiting for the hub.");
  }

  getTreeItem(item) { return item; }

  getChildren(item) {
    if (item) return item.children || [];
    return this.summary.sections.map((section) => new SummaryItem(section));
  }

  update(summary) {
    this.summary = summary;
    this._change.fire();
  }

  dispose() { this._change.dispose(); }
}

class HubController {
  constructor(provider, statusBar) {
    this.provider = provider;
    this.statusBar = statusBar;
    this.summary = null;
    this.inFlight = null;
    this.timer = null;
  }

  async refresh() {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this._refresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  async _refresh() {
    const previous = this.summary && this.summary.source === "hub" ? this.summary : null;
    this.render(previous, true);
    let summary;
    try {
      summary = await fetchSummary(readHubUrl());
    } catch (error) {
      summary = settleSummary(previous, error instanceof Error ? error.message : "Hub unavailable.");
    }
    this.summary = summary;
    this.provider.update(summary);
    this.render(summary, false);
    return commandModel(summary);
  }

  render(summary, refreshing) {
    const status = summary ? statusBarText(summary) : { state: "unavailable", text: "LLM Usage" };
    const icon = refreshing ? "$(sync~spin)" : STATUS_ICON[status.state];
    this.statusBar.text = `${icon} ${status.text}`;
    this.statusBar.tooltip = summary ? statusTooltip(summary) : "Refreshing LLM Usage Tracker…";
    this.statusBar.name = "LLM Usage Tracker";
    this.statusBar.command = "llmUsageTracker.showMenu";
    this.statusBar.accessibilityInformation = { label: `LLM Usage Tracker, ${status.text}` };
    this.statusBar.show();
  }

  schedule() {
    clearInterval(this.timer);
    this.timer = setInterval(() => { void this.refresh(); }, refreshIntervalMs());
  }

  dispose() { clearInterval(this.timer); }
}

async function openHub(kind) {
  let target;
  try {
    target = hubUrlFor(readHubUrl(), kind);
  } catch (error) {
    const message = error instanceof Error ? error.message : "The hub URL is not usable.";
    await vscode.window.showErrorMessage(message);
    throw error;
  }
  if (kind === "antigravityAnalytics") {
    const browser = vscode.extensions.getExtension("vscode.simple-browser");
    if (browser) {
      if (!browser.isActive) await browser.activate();
      await vscode.commands.executeCommand("simpleBrowser.show", target);
      return { url: target, openedWith: "simpleBrowser" };
    }
  }
  const opened = await vscode.env.openExternal(vscode.Uri.parse(target));
  if (!opened) {
    const message = "The IDE did not open the hub link.";
    await vscode.window.showErrorMessage(message);
    throw new Error(message);
  }
  return { url: target, openedWith: "external" };
}

async function showMenu() {
  const pick = await vscode.window.showQuickPick([
    { label: "Refresh", description: "Fetch the hub summary now", command: "llmUsageTracker.refresh" },
    { label: "Open Dashboard", description: "Open the tracker hub", command: "llmUsageTracker.openDashboard" },
    { label: "Open Monitor", description: "Open the agent monitor", command: "llmUsageTracker.openMonitor" },
    { label: "Open Antigravity Analytics", description: "Open /analytics?tab=antigravity", command: "llmUsageTracker.openAntigravityAnalytics" },
    { label: "Configure Hub", description: "Edit the user-level hub URL", command: "llmUsageTracker.configureHub" },
  ], { placeHolder: "LLM Usage Tracker" });
  if (pick) return vscode.commands.executeCommand(pick.command);
  return undefined;
}

function activate(context) {
  const provider = new SummaryProvider();
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  const controller = new HubController(provider, statusBar);
  context.subscriptions.push(provider, statusBar, controller);
  context.subscriptions.push(vscode.window.registerTreeDataProvider("llmUsageTracker.overview", provider));
  context.subscriptions.push(vscode.commands.registerCommand("llmUsageTracker.refresh", () => controller.refresh()));
  context.subscriptions.push(vscode.commands.registerCommand("llmUsageTracker.openDashboard", () => openHub("dashboard")));
  context.subscriptions.push(vscode.commands.registerCommand("llmUsageTracker.openMonitor", () => openHub("monitor")));
  context.subscriptions.push(vscode.commands.registerCommand("llmUsageTracker.openAntigravityAnalytics", () => openHub("antigravityAnalytics")));
  context.subscriptions.push(vscode.commands.registerCommand("llmUsageTracker.configureHub", () => vscode.commands.executeCommand(
    "workbench.action.openSettings",
    "@ext:llm-usage-tracker.llm-usage-tracker-ide llmUsageTracker.hubUrl",
  )));
  context.subscriptions.push(vscode.commands.registerCommand("llmUsageTracker.showMenu", () => showMenu()));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (!event.affectsConfiguration("llmUsageTracker")) return;
    controller.schedule();
    void controller.refresh();
  }));
  controller.render(null, true);
  controller.schedule();
  void controller.refresh();
}

function deactivate() {}

module.exports = { activate, deactivate };
