# LLM Usage Tracker for VS Code and Antigravity IDE

This extension adds a native status bar and an **LLM Usage** tree to VS Code and Antigravity IDE. The sidebar reads a compact JSON summary from the tracker hub. Open Antigravity Analytics displays the detailed charts in an editor tab using the host’s built-in browser.

## Install a local build

From the repository root:

```sh
npm --prefix integrations/vscode test
npm --prefix integrations/vscode run package
```

Install `build/ide/llm-usage-tracker.vsix` from the Extensions view, or with an isolated profile:

```sh
code --user-data-dir /tmp/llm-usage-profile --extensions-dir /tmp/llm-usage-ext \
  --install-extension build/ide/llm-usage-tracker.vsix
antigravity-ide --user-data-dir /tmp/llm-usage-profile --extensions-dir /tmp/llm-usage-ext \
  --install-extension build/ide/llm-usage-tracker.vsix
```

Use a temporary `--user-data-dir` and `--extensions-dir` when you do not want to touch the IDE profile you already use.

## What you see

The status bar shows reported usage, for example `Claude 72% session · OpenAI 40% weekly`. A provider the hub omits stays in the sidebar as unavailable and does not replace that usage line. The icon is a warning while any retained section is stale, and it shows offline only when the hub has not produced a summary yet.

Click the status bar for refresh, the dashboard, the monitor, Antigravity analytics, and hub settings. The same actions are in the Command Palette and on the **LLM Usage** view title:

- **LLM Usage Tracker: Refresh**
- **LLM Usage Tracker: Open Dashboard** opens `{hub}/`
- **LLM Usage Tracker: Open Monitor** opens `{hub}/monitor`
- **LLM Usage Tracker: Open Antigravity Analytics** opens `{hub}/analytics?tab=antigravity` in the editor. It activates the built-in `vscode.simple-browser` extension and runs `simpleBrowser.show`. The system browser is used only when that extension is not installed.
- **LLM Usage Tracker: Configure Hub**

## Configuration

`LLM Usage Tracker: Hub Url` defaults to `http://127.0.0.1:3789`. It is an application setting. Workspace and folder values are ignored, so opening a repository cannot redirect the extension.

`http` is accepted only for loopback (`127.0.0.1`, `localhost`, `::1`, and `*.localhost`). Any other host must use `https`. Credentials in the URL are rejected. The extension calls `GET {origin}/api/ide/v1/summary` with `Accept: application/json`, does not follow redirects, and stops reading after 256 KiB.

A normal response is:

```json
{
  "success": true,
  "data": {
    "version": 1,
    "observedAt": "2026-11-29T00:00:00.000Z",
    "sections": [
      {
        "id": "claude",
        "label": "Claude",
        "summary": "72% session",
        "details": ["5h window 72%"],
        "state": "ok"
      }
    ]
  }
}
```

Section ids are `claude`, `openai`, `grok`, `antigravity`, and `activity`. `state` is `ok`, `stale`, or `unavailable`. Omitted ids are shown in the tree as unavailable. Hub text is plain text: control characters and status-bar icon sequences are removed before display.

Requests time out after 20 seconds. The default refresh interval is 60 seconds (`llmUsageTracker.refreshIntervalSeconds`, from 15 to 900). If a refresh fails after a successful summary, the tree and status bar keep the last usage and mark it stale until a later refresh succeeds. If the hub has never responded, every section stays unavailable.

## Verify in isolated IDE profiles

`node integrations/vscode/test/launch-ide.js` installs `build/ide/llm-usage-tracker.vsix` into temporary user and extension directories, points the hub setting at a loopback fixture, and launches each installed app binary (`Contents/MacOS/Code` and `Contents/MacOS/Electron`) with `--extensionTestsPath`. The harness waits for that process to exit and checks the objects returned by refresh, dashboard, monitor, and Antigravity analytics. It does not install into the default IDE profiles. `npm run package` creates `build/ide` if the checkout does not have it yet.
