"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const IDES = [
  {
    name: "vscode",
    cli: "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
    executable: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
  },
  {
    name: "antigravity",
    cli: "/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide",
    executable: "/Applications/Antigravity IDE.app/Contents/MacOS/Electron",
  },
];

const SUMMARY = {
  success: true,
  data: {
    version: 1,
    observedAt: "2026-11-29T00:00:00.000Z",
    sections: [
      { id: "claude", label: "Claude", summary: "72% session", details: ["5h window 72%"], state: "ok" },
      { id: "openai", label: "OpenAI", summary: "40% weekly", details: ["weekly 40%"], state: "ok" },
      { id: "grok", label: "Grok", summary: "Not configured", details: [], state: "unavailable" },
      { id: "activity", label: "Agent activity", summary: "2 working", details: ["review"], state: "ok" },
    ],
  },
};

function startFixture() {
  const hits = [];
  let fail = false;
  const server = http.createServer((request, response) => {
    const url = request.url || "/";
    if (url.startsWith("/api/ide/v1/summary")) {
      hits.push({ method: request.method, url, accept: request.headers.accept || "" });
      if (fail) {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ success: false, error: { code: "DOWN", message: "fixture down" } }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(SUMMARY));
      return;
    }
    if (url === "/control/fail") {
      fail = true;
      response.writeHead(204);
      response.end();
      return;
    }
    if (url === "/control/restore") {
      fail = false;
      response.writeHead(204);
      response.end();
      return;
    }
    if (url === "/control/hits") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(hits));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        port,
        origin: `http://127.0.0.1:${port}`,
        hits,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function runProcess(command, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      killGroup(child.pid);
      resolve({ code: 124, signal: "SIGTERM", stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.on("exit", (code, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut: false });
    });
  });
}

function killGroup(pid) {
  if (!pid) return;
  try { process.kill(-pid, "SIGTERM"); } catch { /* already gone */ }
  setTimeout(() => {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  }, 1000).unref();
}

function killMatching(needle) {
  const { execFileSync } = require("node:child_process");
  let output = "";
  try {
    output = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  } catch {
    return;
  }
  for (const line of output.split("\n")) {
    if (!line.includes(needle)) continue;
    const pid = Number(line.trim().split(/\s+/)[0]);
    if (!pid || pid === process.pid) continue;
    try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  }
}

function writeProbe(directory) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({
    name: "llm-usage-probe",
    displayName: "LLM Usage Probe",
    publisher: "llm-usage-tracker",
    version: "0.0.1",
    engines: { vscode: "^1.107.0" },
    main: "./extension.js",
    activationEvents: ["onStartupFinished"],
  }, null, 2));
  fs.writeFileSync(path.join(directory, "extension.js"), `"use strict";
function activate() {}
function deactivate() {}
module.exports = { activate, deactivate };
`);
  fs.copyFileSync(path.join(__dirname, "host", "index.js"), path.join(directory, "test.js"));
}

function activationLines(userDir) {
  const logs = path.join(userDir, "logs");
  if (!fs.existsSync(logs)) return [];
  const lines = [];
  const stack = [logs];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (/\.log$/.test(entry.name)) {
        const text = fs.readFileSync(full, "utf8");
        for (const line of text.split("\n")) {
          if (/llm-usage-tracker|LLM Usage|extension host/i.test(line)) lines.push(line.slice(0, 400));
        }
      }
    }
  }
  return lines.slice(-40);
}

async function verifyIde(ide, vsix, fixture) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `llm-usage-${ide.name}-`));
  const userDir = path.join(root, "user");
  const extDir = path.join(root, "extensions");
  const workspace = path.join(root, "workspace");
  const probe = path.join(root, "probe");
  const result = path.join(root, "result.json");
  fs.mkdirSync(path.join(userDir, "User"), { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "Isolated LLM Usage Tracker verification workspace.\n");
  writeProbe(probe);
  fs.writeFileSync(path.join(userDir, "User", "settings.json"), JSON.stringify({
    "llmUsageTracker.hubUrl": fixture.origin,
    "llmUsageTracker.refreshIntervalSeconds": 900,
    "security.workspace.trust.enabled": false,
    "update.mode": "none",
    "telemetry.telemetryLevel": "off",
    "extensions.autoUpdate": false,
    "extensions.autoCheckUpdates": false,
  }, null, 2));

  await fetch(`${fixture.origin}/control/restore`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.LLM_USAGE_TRACKER_FIXTURE = fixture.origin;
  env.LLM_USAGE_TRACKER_RESULT = result;
  const install = await runProcess(ide.cli, [
    `--user-data-dir=${userDir}`,
    `--extensions-dir=${extDir}`,
    `--install-extension=${vsix}`,
    "--force",
  ], { cwd: workspace, env, timeoutMs: 90_000 });
  const listed = await runProcess(ide.cli, [
    `--user-data-dir=${userDir}`,
    `--extensions-dir=${extDir}`,
    "--list-extensions",
    "--show-versions",
  ], { cwd: workspace, env, timeoutMs: 60_000 });
  const launched = await runProcess(ide.executable, [
    workspace,
    `--user-data-dir=${userDir}`,
    `--extensions-dir=${extDir}`,
    `--extensionDevelopmentPath=${probe}`,
    `--extensionTestsPath=${path.join(probe, "test.js")}`,
    "--disable-workspace-trust",
    "--skip-welcome",
    "--skip-release-notes",
    "--disable-telemetry",
    "--disable-updates",
    "--disable-crash-reporter",
  ], { cwd: workspace, env, timeoutMs: 180_000 });
  if (!launched.timedOut) {
    const resultDeadline = Date.now() + 180_000;
    while (!fs.existsSync(result) && Date.now() < resultDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  killMatching(root);
  const report = {
    ide: ide.name,
    executable: ide.executable,
    root,
    install: { code: install.code, timedOut: install.timedOut, stdout: install.stdout.slice(-2000), stderr: install.stderr.slice(-2000) },
    extensions: listed.stdout.trim(),
    listingExit: listed.code,
    launch: { code: launched.code, signal: launched.signal, timedOut: launched.timedOut, stdout: launched.stdout.slice(-4000), stderr: launched.stderr.slice(-4000) },
    activation: activationLines(userDir),
    result: fs.existsSync(result) ? JSON.parse(fs.readFileSync(result, "utf8")) : null,
    hits: fixture.hits.slice(),
  };
  // The installed ID and the active host probe verify registration even on
  // forks whose listing command prints extensions and then exits nonzero.
  const ok = install.code === 0 && launched.code === 0 &&
    listed.stdout.includes("llm-usage-tracker.llm-usage-tracker-ide") &&
    report.result && report.result.activated &&
    report.result.analytics && report.result.analytics.openedWith === "simpleBrowser";
  if (ok) fs.rmSync(root, { recursive: true, force: true });
  return { ok, report };
}

async function main() {
  const vsix = path.resolve(__dirname, "../../../build/ide/llm-usage-tracker.vsix");
  if (!fs.existsSync(vsix)) throw new Error(`Missing VSIX at ${vsix}`);
  const fixture = await startFixture();
  const reports = [];
  let failed = false;
  try {
    for (const ide of IDES) {
      if (!fs.existsSync(ide.cli)) throw new Error(`Missing IDE CLI ${ide.cli}`);
      if (!fs.existsSync(ide.executable)) throw new Error(`Missing IDE executable ${ide.executable}`);
      const outcome = await verifyIde(ide, vsix, fixture);
      reports.push(outcome.report);
      if (!outcome.ok) failed = true;
    }
  } finally {
    await fixture.close();
  }
  process.stdout.write(`${JSON.stringify({ vsix, fixture: fixture.origin, reports }, null, 2)}\n`);
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
