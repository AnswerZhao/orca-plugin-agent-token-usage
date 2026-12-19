# Agent Token Usage

一个只在本机运行的 Orca 插件，用 [tokscale](https://github.com/junhoyeo/tokscale) 汇总本机 coding agent 的 token 用量：Codex、Claude Code、Antigravity 和 Devin CLI。面板采用 `prototypes/` 里的 **Pulse** 设计，以 html panel（`"ui": "html"`）运行；Antigravity 是一行，合并 IDE 与 CLI 等多个 tokscale client，不提供按 client 拆分的 token 数字。插件只统计 token，不估算价格，也不展示 cost；读取时始终给 tokscale 加 `--offline`，不使用 login、submit、leaderboard 等会上传数据的功能。

## 面板内容

右侧边栏面板 **Agent Token Usage** 提供 Pulse 总览：

- 大数字：今天、近 7 天或近 30 天的 token 量，并与上一段相同长度的时间比较；默认只计新鲜 token（新输入 + cache write + 输出 + reasoning），cache read 单独说明，也可用“含缓存读取”切换为全量。
- 三个指标：缓存命中率、消息数、输出 + reasoning。
- 趋势：今天按小时、7/30 天按天绘制四个逻辑 agent 的堆叠柱；下方单独的命中率走势带。
- 按 Agent：占比条、每个逻辑 agent 的 token 量和命中率。Antigravity 始终是一个合并行。
- 缓存：命中率环、cache read / 新输入 / cache write / 输出 / reasoning 拆分和口径说明。
- 诚实缺数据：某个 agent 的本地数据源缺失或所选范围没有记录时，对应行说明原因并显示 `—`，不会静默显示 0。
- 统计口径：页脚固定说明“仅根据本地 Agent 的 token 消耗记录进行统计，不含费用”；tokscale 的来源完整性警告保留在 `usage.pulse` 数据中，不在面板常态显示。

面板数据来自 worker 的 `usage.pulse`：近 60 天每日数据（30 天视图也需要上一段做环比）加今天按小时数据。worker 调用 `tokscale graph` 获取每日 client × model token，并对每个逻辑 agent 调用一次 `tokscale hourly --today --json`；hourly 输出没有 reasoning 字段，因此小时图中的 reasoning 计为 0。html 面板使用 Orca 注入的真实 `--orca-*` 主题变量，深色和浅色都适用；没有外部网络请求或第三方前端依赖。

状态栏的 **Tokens** 显示最近 7 天总量，点击后执行刷新命令，重新扫描并广播给已打开的面板；面板右上角也有“刷新”。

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

本仓库不需要构建；`src/panel.html` 是直接加载的 html panel，Orca 加载时会转译 `src/worker.ts`。`npm install` 只安装 typecheck 用的 TypeScript 和 Node types。

```sh
npm install
npx tsc -p .
orca plugin validate .
orca plugin test .
orca plugin check .
```

`src/panel.check.ts` 仍保留了 populated / missing 场景的夹具数据定义，但 Orca 1.4.314 的 `plugin check` 和 `plugin shot --scenario` 只执行 components panel；对 html panel 它们不会渲染这些场景（`--scenario` 会明确报 “components panels only”）。因此当前自动化验证以 worker / 数据构建单元测试、静态 validate/check，以及真实面板截图为主。

加载开发插件：

```sh
orca plugin dev load . --json
```

因为这是 `trusted-worker` 插件，首次加载或权限范围变化时 Orca 可能返回 `approval_required`、fingerprint 和授权清单。不要在插件代码或文档里绕过这一步；由插件所有者确认清单后，用 Orca 打印的 fingerprint 执行：

```sh
orca plugin dev load . --json --approve <fingerprint>
```

## 与 tokscale CLI 对账

`scripts/compare.mjs` 做两层比较（需要支持 TypeScript type stripping 的新版 Node.js，例如本机 Node 24）：

1. 插件快照内部保留的每个 tokscale client 分项 token，与同一时间范围的 `tokscale models --group-by client,model --json` 逐项比较。面板不展示这个 per-client breakdown；它只用于对账。
2. Pulse 的 60 天每日数据按 logical agent 过滤到同一日期范围后，与同一 tokscale models 输出聚合后的 logical agent 总量比较。

```sh
node scripts/compare.mjs 2026-12-12 2026-12-18
```

退出码为 0 表示完全一致，并输出 `plugin` / `tokscale` 和 `pulseLogical` 数字。自定义范围必须落在 Pulse 当前 60 天窗口内，否则 logical 部分会标记为未覆盖。若 agent 正在运行并在两次扫描之间写入新记录，可能出现差异；对已经结束的日期范围对账最稳定。

## 截图

`shots/panel-pulse-dark.png` 和 `shots/panel-pulse-light.png` 是已加载插件的真实面板截图（380 px 宽）：

```sh
orca plugin open local.agent-token-usage
sleep 4
orca plugin shot local.agent-token-usage --theme dark --width 380 --out shots/panel-pulse-dark.png
orca plugin open local.agent-token-usage
sleep 4
orca plugin shot local.agent-token-usage --theme light --width 380 --out shots/panel-pulse-light.png
```

先打开并等待几秒是为了让 html panel 的 `usage.pulse` 请求完成；`plugin shot` 对 html panel 只等待页面加载，不会像 components panel 那样等待 `plugin.request` 画完。

html panel 不支持 `orca plugin shot --act` 的组件操作；交互状态可在浏览器式面板内手动验证。

## 设计原型

`prototypes/` 已作为设计参考提交。`prototypes/pulse.html` 是当前面板来源；`ledger.html` 和 `composition.html` 是未采用的备选方向。`prototypes/README.md` 记录了数据形状、口径和移植注意事项。
