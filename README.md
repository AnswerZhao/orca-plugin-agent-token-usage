# Agent Token Usage for Orca

<p>
  <a href="https://orca.dev/plugins/answerzhao/orca-plugin-agent-token-usage"><img src="https://img.shields.io/badge/Orca-Marketplace-3fb8a5?style=flat-square" alt="Orca Marketplace"></a>
  <a href="https://github.com/AnswerZhao/orca-plugin-agent-token-usage/releases/tag/v0.1.0"><img src="https://img.shields.io/github/v/release/AnswerZhao/orca-plugin-agent-token-usage?style=flat-square" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Orca-%E2%89%A51.4.248-6f9df0?style=flat-square" alt="Orca >=1.4.248">
  <img src="https://img.shields.io/badge/Offline-No%20external%20CLI-b08ee0?style=flat-square" alt="Offline, no external CLI">
</p>

> **English:** A local-only Orca sidebar plugin that tracks token usage across **Codex, Claude Code, Antigravity, Devin CLI, and Pi**. Built-in offline TypeScript parsers read your local session logs directly—no external CLI, no network requests, and no cost estimates. Supports **English and Chinese** with automatic host-language detection and a manual `EN` / `ZH` toggle.

一个完全在本地运行的 Orca 侧栏插件，使用内置离线 TypeScript 解析器汇总 **Codex、Claude Code、Antigravity、Devin CLI 和 Pi** 的 token 用量。无外部 CLI 依赖、无网络请求、不估算费用，支持**中英双语**（自动跟随宿主语言，也可在右上角手动切换）。

<p align="center">
  <img src="docs/screenshots/panel-dark.png" alt="Agent Token Usage panel in Orca dark theme (English)" width="32%">
  <img src="docs/screenshots/panel-light.png" alt="Agent Token Usage panel in Orca light theme (English)" width="32%">
  <img src="docs/screenshots/panel-zh-dark.png" alt="Agent Token Usage panel in Orca dark theme (Chinese)" width="32%">
</p>

<sub>Rendered from sample data (<code>src/fixture.ts</code>) showing Agent (7d) and Model (30d) views across dark/light themes and English/Chinese UI.</sub>

## Features

- **Time ranges**: Today (hourly), 7d and 30d (daily), 90d (weekly), and All (monthly), with period-over-period comparisons. Light bars mark partial periods.
- **Agent & Model views**: Switch between **Agent** and **Model** trends and rankings while keeping the selected range and cache setting. Expand any row for detailed token breakdowns.
- **Cache awareness**: Toggle **Include cache reads** to switch headline figures and comparisons between total tokens (`total / fresh`) and fresh tokens only. Includes a cache hit-rate ring, trend line, and formula.
- **Clean breakdown**: Charts, legends, and rankings show only installed agents with usage in the selected period; the footer lists all supported agents.
- **Persistent state & status bar**: Remembers time range, dimension, cache toggle, language, expanded row, and scroll position across workspace switches and restarts. Shows 7-day total tokens in the status bar with click-to-refresh.
- **Native theming & bilingual UI**: Uses Orca's injected `--orca-*` theme variables for dark and light modes, and switches instantly between English and Chinese.

## Supported Agents

| Agent | Local data paths |
| --- | --- |
| **Codex** | `~/.codex/sessions` and `~/.codex/archived_sessions` (if present) |
| **Claude Code** | `~/.claude/projects`, `~/.claude/transcripts`, and local Claude Desktop session folders |
| **Antigravity** | `~/.gemini/antigravity/conversations/*.db`, `~/.gemini/antigravity-cli/conversations/*.db`, and `~/.t3/userdata/providers/antigravity/*/antigravity-acp/conversations/*.db` |
| **Devin CLI** | `~/.local/share/devin/cli/sessions.db` and `sessions/*/log.jsonl` (if present) |
| **Pi** | `~/.pi/agent/sessions/**/*.jsonl` |

Antigravity IDE, CLI, and provider copies are merged into one row and deduplicated by `responseId`. Missing model IDs appear as `Unknown model` / `未知模型`.

## Installation

Install from the Orca community directory or directly from GitHub:

```sh
orca plugin install AnswerZhao/orca-plugin-agent-token-usage --json
```

Because the worker reads local session files, this plugin uses Orca's `trusted-worker` execution level. Orca displays an approval prompt with the permission list and fingerprint—review it, then re-run the printed command with `--approve <fingerprint>`.

For local development:

```sh
git clone https://github.com/AnswerZhao/orca-plugin-agent-token-usage.git
cd orca-plugin-agent-token-usage
orca plugin dev load . --json
```

## Privacy & Caching

- **Local & read-only**: Reads only local agent usage metadata. Never modifies or deletes session files, never reads Orca workspace files, and makes no network requests.
- **Private storage (`storage:own`)**: Stores panel view preferences, same-day aggregate snapshots, and a sharded incremental file cache (`reader-cache-v1`). The cache keeps only file signatures, model IDs, timestamps, token counts, optional workspace labels, and truncated SHA-256 deduplication keys—never prompts, messages, or response text.
- **Safe fallbacks**: Active SQLite WAL databases bypass the cache so recent writes are read fresh. If the host storage quota is ever exceeded, the worker falls back to an in-memory cache.

## Compatibility & Scope

- **Minimum declared version**: Orca `>=1.4.248` (`node:sqlite` and Zstandard support required in the plugin host runtime).
- **Verified environment**: macOS arm64 (macOS 27.2.1), Orca `1.4.322` (embedded Node.js `v24.23.0`), including empty-`PATH` execution.
- **Not yet verified**: Windows, Linux, Orca `1.4.248`, custom `XDG_*` / non-default data directories, and real samples for Codex `archived_sessions` or Devin CLI `log.jsonl`.
- **Current limitations**: Devin covers local CLI data only (not Devin Cloud/Web). Backend diagnostic strings and the `usage.get` endpoint remain Chinese; the main panel UI is fully bilingual.

## Development

No build step is required: `src/panel.html` is loaded directly, and Orca transpiles `src/worker.ts`. `npm install` installs TypeScript and Node type definitions for type checking.

```sh
npm install
npm run typecheck
orca plugin validate .
orca plugin test .
orca plugin check .
```

### Project Layout

- `src/panel.html` — self-contained HTML panel with inline `zh`/`en` I18N dictionary and SVG charts
- `src/worker.ts` — plugin worker, incremental sharded cache persistence, and Orca RPC/status bar handlers
- `src/readers/` — built-in offline parsers (`codex`, `claude`, `antigravity`, `devin`, `pi`), cache, and aggregation
- `src/fixture.ts` — synthetic sample data used by tests and screenshots
- `scripts/compare.mjs` — optional dev-only script for cross-checking totals against an external `tokscale` CLI

### Refreshing Screenshots

`docs/screenshots/` contains `1280px` side-by-side showcase images rendered from `src/fixture.ts` (no personal usage data). To capture the live sidebar panel instead:

```sh
orca plugin open local.agent-token-usage
sleep 4
orca plugin shot local.agent-token-usage --width 380 --out shots/panel-live.png
```

## FAQ

**Does it upload any data or require an API key?**
No. All parsing runs locally and read-only inside the Orca plugin worker, with zero network requests and no API keys required.

**Do I need to install another CLI or Node.js?**
No. The parsers are built directly into the plugin and rely only on the Node.js runtime bundled with Orca.

**Does it estimate billing or API cost?**
No. It tracks token counts, message counts, and cache hit rates only.

## Acknowledgements & License

Parser accounting semantics and parts of the core readers were adapted from [tokscale](https://github.com/junhoyeo/tokscale) v4.25.0 (MIT); see [`src/readers/NOTICE.tokscale.md`](src/readers/NOTICE.tokscale.md) for full copyright and permission notice.

Licensed under the [MIT License](LICENSE).
