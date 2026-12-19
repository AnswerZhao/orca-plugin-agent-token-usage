# Agent Token Usage

一个只在本机运行的 Orca 插件，用 [tokscale](https://github.com/junhoyeo/tokscale) 汇总本机 coding agent 的 token 用量：Codex、Claude Code、Antigravity 和 Devin CLI。面板按逻辑 agent 显示；Antigravity 是一行，合并 IDE 与 CLI 等多个 tokscale client，不提供按 client 拆分的 token 数字。插件只统计 token，不估算价格，也不展示 cost；读取时始终给 tokscale 加 `--offline`，不使用 login、submit、leaderboard 等会上传数据的功能。

## 面板内容

右侧边栏面板 **Agent Token Usage** 提供：

- 总览：各逻辑 agent 的输入、输出、cache read、cache write、reasoning、总计和消息数；上方的 Agent 过滤器也会同步收窄总览行和总量。
- 模型：按 agent + model + provider 分组。
- 日 / 周：按日期或 ISO 周分组。
- 项目：按 tokscale 的 `workspace,model` 分组归因到项目，并启用 `--merge-worktrees`。
- 来源：每个逻辑 agent 使用哪些 tokscale client、读取哪些本地路径；数据源缺失或所选范围没有记录时，面板会说明原因，而不是静默显示 0。

状态栏的 **Tokens** 显示最近 7 天总量，点击后会重新扫描并广播给已打开的面板。

## tokscale 依赖

固定版本：**4.25.0**。安装命令：

```sh
npm install -g tokscale@4.25.0
```

worker 依次寻找 `/opt/homebrew/bin/tokscale`、`/usr/local/bin/tokscale`、常见的用户安装位置，最后回退到 `PATH` 中的 `tokscale`；也可以用环境变量 `TOKSCALE_PATH` 指定二进制。

本插件使用的 client 对应关系：

| 面板行 | tokscale client | 本地数据 |
| --- | --- | --- |
| Codex | `codex` | `~/.codex/sessions`（tokscale 也会识别 archived rollout） |
| Claude Code | `claude` | `~/.claude/projects`、`~/.claude/transcripts` 及 tokscale 可识别的本地 Claude 数据 |
| Antigravity | `antigravity-extension` + `antigravity-cli` | 直接读取 `~/.gemini/antigravity/conversations/*.db` 与 `~/.gemini/antigravity-cli/conversations/*.db`；tokscale 也会读取 `~/.t3/userdata/providers/antigravity/*/antigravity-acp/conversations/*.db` 这类 provider home 副本；未使用 `tokscale antigravity sync` RPC |
| Devin CLI | `devin-cli` | `~/.local/share/devin/cli/sessions.db`（以及 tokscale 识别的补充本地路径） |

### Antigravity 的去重和目录边界

插件把两个 Antigravity client 放在同一次 tokscale 调用中，而不是分别相加。tokscale 4.25.0 会先统一解析 Antigravity 家族消息，再按非空 `responseId` 去重；因此同一条响应即使同时出现在 CLI 数据库和 provider home 副本里，也只计一次。没有 `responseId` 的记录不会被猜测性合并，因为相同 token 数不足以证明它们是同一次调用。tokscale 另有 `antigravity` sync-cache client，但本机 cache 不存在且直接 `.db` 已足够，所以插件没有查询它；若以后明确启用，它也应归入同一个 Antigravity 逻辑行。

`~/.gemini/antigravity-ide/conversations` 不是 `antigravity-cli` 的扫描目录，也不是 `antigravity-extension` 的 `.db` 扫描目录。当前机器上该目录只有 legacy `.pb` 文件，且文件名与 `~/.gemini/antigravity/conversations` / `~/.gemini/antigravity-backup/conversations` 中的 `.pb` 完全重叠；这些 `.pb` 是旧格式并可能加密，本插件和 tokscale 的普通报告 client 都不把它们当作 `.db` token 来源。`~/.gemini/antigravity-ide/conversation_summaries.db` 是会话摘要索引，不是 tokscale 4.25.0 的 token 扫描来源。`tokscale antigravity sync` 的发现逻辑会查看这些 legacy `.pb` 候选，但该 RPC cache 在本机不存在，插件也没有启用 sync，所以这里不会产生重复计数。

## 开发、验证和加载

本仓库不需要构建；Orca 加载时会转译 `src/worker.ts` 和 `src/panel.tsx`。`npm install` 只安装 typecheck 用的 TypeScript 和 Node types。

```sh
npm install
npx tsc -p .
orca plugin validate .
orca plugin test .
orca plugin check .
```

加载开发插件：

```sh
orca plugin dev load . --json
```

因为这是 `trusted-worker` 插件，Orca 会返回 `approval_required`、fingerprint 和授权清单。不要在插件代码或文档里绕过这一步；由插件所有者确认清单后，用 Orca 打印的 fingerprint 执行：

```sh
orca plugin dev load . --json --approve <fingerprint>
```

fingerprint 绑定当时的插件文件内容；任何源文件或 manifest 改动后都需要重新获取。

## 与 tokscale CLI 对账

`scripts/compare.mjs` 会把插件快照内部保留的每个 tokscale client 分项 token，与同一时间范围的下面的 tokscale JSON 分组结果逐项比较。面板不展示这个 per-client breakdown；它只用于对账（需要支持 TypeScript type stripping 的新版 Node.js，例如本机 Node 24）：

```sh
node scripts/compare.mjs 2026-12-13 2026-12-19
```

退出码为 0 表示完全一致，并输出 `plugin` / `tokscale` 两组数字。若 agent 正在运行并在两次扫描之间写入新记录，可能出现很小差异；等扫描期间没有新记录落盘后重跑即可。

## 截图

`shots/panel-live.png` 是已加载插件的真实面板截图；`shots/panel-live-antigravity.png` 是真实面板筛选到合并后的 Antigravity 逻辑行后的截图。生成命令：

```sh
orca plugin shot local.agent-token-usage --theme dark --width 430 --out shots/panel-live.png
orca plugin shot local.agent-token-usage --theme dark --width 430 \
  --act '[{"select":{"label":"Agent"},"value":"antigravity"}]' \
  --out shots/panel-live-antigravity.png
```

`shots/panel-populated.png` 是较早的 scenario replay 截图：

```sh
orca plugin shot . --scenario populated --theme dark --width 430 --out shots/panel-populated.png
```
