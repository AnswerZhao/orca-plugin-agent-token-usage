# Agent Token Usage

一个只在本机运行的 Orca 插件，用 [tokscale](https://github.com/junhoyeo/tokscale) 汇总四个 coding agent 的 token 用量：Codex、Claude Code、Antigravity 和 Devin CLI。插件只统计 token，不估算价格，也不展示 cost；读取时始终给 tokscale 加 `--offline`，不使用 login、submit、leaderboard 等会上传数据的功能。

## 面板内容

右侧边栏面板 **Agent Token Usage** 提供：

- 总览：四个 agent 各自的输入、输出、cache read、cache write、reasoning、总计和消息数。
- 模型：按 agent + model + provider 分组。
- 日 / 周：按日期或 ISO 周分组。
- 项目：按 tokscale 的 `workspace,model` 分组归因到项目，并启用 `--merge-worktrees`。
- 来源：每个 agent 使用哪个 tokscale client、读取哪些本地路径；数据源缺失或所选范围没有记录时，面板会说明原因，而不是静默显示 0。

状态栏的 **Tokens** 显示最近 7 天总量，点击后会重新扫描并广播给已打开的面板。

## tokscale 依赖

固定版本：**4.25.0**。安装命令：

```sh
npm install -g tokscale@4.25.0
```

worker 依次寻找 `/opt/homebrew/bin/tokscale`、`/usr/local/bin/tokscale`、常见的用户安装位置，最后回退到 `PATH` 中的 `tokscale`；也可以用环境变量 `TOKSCALE_PATH` 指定二进制。

本插件使用的 client 对应关系：

| Agent | tokscale client | 本地数据 |
| --- | --- | --- |
| Codex | `codex` | `~/.codex/sessions`（tokscale 也会识别 archived rollout） |
| Claude Code | `claude` | `~/.claude/projects`、`~/.claude/transcripts` 及 tokscale 可识别的本地 Claude 数据 |
| Antigravity | `antigravity-extension` | 直接读取 `~/.gemini/antigravity/conversations/*.db`；未使用 `tokscale antigravity sync` RPC |
| Devin CLI | `devin-cli` | `~/.local/share/devin/cli/sessions.db`（以及 tokscale 识别的补充本地路径） |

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

`scripts/compare.mjs` 会把插件快照里的每个 agent 分项 token，与同一时间范围的下面的 tokscale JSON 分组结果逐项比较（需要支持 TypeScript type stripping 的新版 Node.js，例如本机 Node 24）：

```sh
node scripts/compare.mjs 2026-12-13 2026-12-19
```

退出码为 0 表示完全一致，并输出 `plugin` / `tokscale` 两组数字。若 agent 正在运行并在两次扫描之间写入新记录，可能出现很小差异；等扫描期间没有新记录落盘后重跑即可。

## 截图

`shots/panel-populated.png` 是用下面的命令生成的 scenario replay 截图：

```sh
orca plugin shot . --scenario populated --theme dark --width 430 --out shots/panel-populated.png
```
