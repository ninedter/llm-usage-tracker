<p align="center"><img src="public/icon.png" width="92" height="92" alt="LLM Usage Tracker logo"></p>

<h1 align="center">LLM Usage Tracker</h1>

How much of your AI quota is left? Which agent is working right now? LLM Usage Tracker brings **Claude, OpenAI/Codex, Grok and Google Antigravity** into one dashboard you run on your own machine. Open it in your browser or check usage from your editor.

![Dashboard with four provider cards showing usage windows, remaining quota and reset times](docs/screenshots/dashboard.png)

*The screenshots use example data.*

## Quick start

With Docker running, open a terminal and run this once:

```sh
git clone https://github.com/ninedter/llm-usage-tracker.git
cd llm-usage-tracker
test -f .env.local || (umask 077 && echo "ENCRYPTION_KEY=$(openssl rand -hex 32)" > .env.local)
docker compose up -d --build
```

Open [the dashboard](http://localhost:3789) and check **Settings** to see which providers are connected. Follow the setup steps for [Claude](docs/guide.md#claude-code-hook-setup), [Codex](docs/guide.md#openai--codex-tracking), [Grok](docs/guide.md#grok) or [Antigravity](integrations/antigravity/README.md) to start seeing your own usage. To attach a child process to the session that started it, see [Parent links for child processes](docs/guide.md#parent-links-for-child-processes).

## Follow a live session

Open **Monitor** to see current calls and tool activity. The strip across the top keeps each provider’s quota visible while you watch. Select a provider to focus the feed.

![Monitor showing the four quota meters, provider statuses and a stream of tool and model events](docs/screenshots/monitor.png)

## Compare usage

Open **Analytics → Usage comparison** to check account limits side by side. Pick a period to compare recorded sessions, tokens and tool calls. Each account’s quota follows its own reset window.

![Usage comparison table with one column per provider and rows for account windows and recorded activity](docs/screenshots/usage-comparison.png)

## Explore session history

Under **Analytics → Session analysis**, one chart shows how much each provider contributed. Use **Sessions**, **Tools**, **Files** or **Models** to look closer. A dash marks a measurement the source didn’t report.

![Session analysis showing a seven-day stacked token chart for Claude, OpenAI, Grok and Antigravity](docs/screenshots/analytics.png)

## Use it in your editor

The **LLM Usage** sidebar and status bar bring quota readings into VS Code and Antigravity IDE. Point the extension at your running tracker. [Install the editor extension](integrations/vscode/README.md)

![The LLM Usage sidebar in VS Code with quota rows for each provider and a summary of agent activity](docs/screenshots/editor.png)

<a id="recent-updates"></a>

## Guides

- [Provider setup and troubleshooting](docs/guide.md)
- [Collect Antigravity usage](integrations/antigravity/README.md)
- [Track activity from another machine](edge/README.md)
- [What changed in v0.3.0](docs/guide.md#recent-updates)
