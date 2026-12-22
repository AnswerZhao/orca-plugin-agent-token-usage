# Agent Token Usage for Orca

> **English:** Agent Token Usage is a local-only Orca plugin that shows token usage for Codex, Claude Code, Antigravity and the local Devin CLI. It uses the [tokscale](https://github.com/junhoyeo/tokscale) CLI in offline mode, counts tokens only and never estimates cost. The panel UI is currently Chinese. This repository is public source code, but the plugin is **not** published to the Orca plugin marketplace.

一个只在本机运行的 Orca 插件，用 [tokscale](https://github.com/junhoyeo/tokscale) 汇总本机 coding agent 的 token 用量：Codex、Claude Code、Antigravity 和 Devin CLI。插件只统计 token，不估算价格，也不展示 cost；读取时始终给 tokscale 加 `--offline`，不使用 login、submit、leaderboard 等会上传数据的功能。

<p>
  <img src="docs/screenshots/panel-dark.png" alt="Agent Token Usage panel in Orca dark theme" width="49%">
  <img src="docs/screenshots/panel-light.png" alt="Agent Token Usage panel in Orca light theme" width="49%">
</p>

## 发布状态

这个仓库是公开源码，但当前**没有发布到 Orca 插件市场**：仓库没有添加 `orca-plugin` topic，也没有提交到官方或社区 catalog。其他用户仍可以通过 GitHub 仓库地址手动安装；是否进入市场可以以后再决定。

## 功能

右侧边栏面板 **Agent Token Usage** 提供 Pulse 总览：

- 大数字：默认显示近 7 天。今天与昨日全天对照，近 7、30、90 天与此前等长时段比较。选择“全部”时按需加载本机可读取的全部历史，显示首条用量记录日期。面板底部默认开启“含缓存读取”，显示“总 token / 新鲜 token”，同期比较按总量计算。关闭后只展示并比较新鲜 token（新输入 + cache write + 输出 + reasoning）。
- 三个指标：缓存命中率、消息数、输出 + reasoning。
- 趋势：今天按小时，7 天和 30 天按天，90 天按自然周（周一至周日，横轴显示日期），全部按自然月。浅色柱表示不完整的周或月，悬停可查看明细。下方折线显示同期缓存命中率。
- 在趋势右侧切换 Agent / Model，时间范围和缓存设置保持不变。点击排行中的 Agent 可以查看各模型用量，点击模型可以查看各 Agent 的贡献。Antigravity 的 IDE 和 CLI 合并统计。
- Model 按 tokscale 上报的模型 ID 跨 Agent 汇总，保留 ID 中的推理档位。缺少 ID 的记录计入“未知模型”。趋势图展示所选时段用量前五的模型，其余合并为“其他”，排行榜可展开全部。今天的小时报表没有逐模型用量，Model 视图展示当日分布。
- 缓存：命中率环、cache read / 新输入 / cache write / 输出 / reasoning 拆分和口径说明。
- 诚实缺数据：某个 agent 的本地数据源缺失或所选范围没有记录时，对应行说明原因并显示 `—`，不会静默显示 0。
- 切换工作区、项目或会话后，面板恢复上次的时间范围、Agent / Model、缓存开关、展开项和滚动位置。同一天优先显示保存的汇总，超过 5 分钟后在面板恢复时后台更新。跨天重新读取，手动刷新可立即更新。
- 状态栏：显示最近 7 天总量，点击后刷新；面板右上角也有“刷新”。

面板使用 Orca 注入的真实 `--orca-*` 主题变量，深色和浅色都适用；没有外部网络请求或第三方前端依赖。

## 隐私与安全边界

- 插件设计为本地统计工具：面板本身没有网络请求，tokscale 调用始终带 `--offline`。
- 插件不修改、不删除任何 agent 的会话或数据库文件。
- 插件使用 `storage:own` 在 Orca 插件私有存储保存上述视图设置及近期和全部历史的用量快照（日期、Agent、模型 ID 和用量汇总）。不保存会话正文、路径或诊断日志。
- 插件不读取 Orca 工作区文件，也不把 token 数据写入远程服务。
- 因为 worker 需要执行 tokscale 并读取本机 agent 数据，它必须使用 Orca 的 `trusted-worker` 执行级别。Orca approval 会说明该进程以你的用户身份运行；安装前请阅读授权清单，并只在信任源码时批准。
- tokscale 是独立第三方依赖。插件固定测试版本为 **4.25.0**；安装或升级 tokscale 前请自行评估其供应链风险。

## 依赖和兼容性

必需依赖：

- Orca **1.4.248+**（当前主要在 Orca 1.4.314 上验证）
- Node.js（Orca worker 和 tokscale 的运行环境；开发验证使用 Node 24）
- tokscale **4.25.0**

安装 tokscale：

```sh
npm install -g tokscale@4.25.0
```

worker 依次寻找 `/opt/homebrew/bin/tokscale`、`/usr/local/bin/tokscale`、常见的用户安装位置，最后回退到 `PATH` 中的 `tokscale`；也可以用环境变量 `TOKSCALE_PATH` 指定二进制。

当前只在 **macOS arm64** 上做过真实数据验证。tokscale 提供 Windows 和 Linux 二进制，但本插件尚未在这些平台做完整验证；欢迎 issue 反馈。

当前限制：

- 面板 UI 目前只有中文。
- 固定展示 Codex、Claude Code、Antigravity、Devin CLI 四个逻辑 agent；暂未提供启用/禁用单个 agent 的设置。
- Devin 仅指本机 Devin CLI 数据，不包含 Devin Cloud 或 Web 会话。
- hourly 输出没有 reasoning 字段，因此今天按小时图中的 reasoning 计为 0。

## 安装插件

仓库公开但未上架市场，因此需要按 GitHub 仓库手动安装：

```sh
orca plugin install AnswerZhao/orca-plugin-agent-token-usage --json
```

因为这是 `trusted-worker` 插件，Orca 会返回 `approval_required`、fingerprint 和授权清单。请先阅读清单；确认后，用 Orca 输出的完整命令重新执行并加上 `--approve <fingerprint>`。不要在未确认授权内容前复制来历不明的 approval 命令。

开发者也可以克隆后直接加载：

```sh
git clone https://github.com/AnswerZhao/orca-plugin-agent-token-usage.git
cd orca-plugin-agent-token-usage
orca plugin dev load . --json
```

## 数据来源

| 面板行 | tokscale client | 本地数据 |
| --- | --- | --- |
| Codex | `codex` | `~/.codex/sessions`（tokscale 也会识别 archived rollout） |
| Claude Code | `claude` | `~/.claude/projects`、`~/.claude/transcripts` 及 tokscale 可识别的本地 Claude 数据 |
| Antigravity | `antigravity-extension` + `antigravity-cli` | 直接读取 `~/.gemini/antigravity/conversations/*.db` 与 `~/.gemini/antigravity-cli/conversations/*.db`；tokscale 也会读取 `~/.t3/userdata/providers/antigravity/*/antigravity-acp/conversations/*.db` 这类 provider home 副本；未使用 `tokscale antigravity sync` RPC |
| Devin CLI | `devin-cli` | `~/.local/share/devin/cli/sessions.db`（以及 tokscale 识别的补充本地路径） |

### Antigravity 的去重和目录边界

插件把两个 Antigravity client 放在同一次 tokscale 调用中，而不是分别相加。tokscale 4.25.0 会先统一解析 Antigravity 家族消息，再按非空 `responseId` 去重；因此同一条响应即使同时出现在 CLI 数据库和 provider home 副本里，也只计一次。没有 `responseId` 的记录不会被猜测性合并，因为相同 token 数不足以证明它们是同一次调用。

tokscale 另有 `antigravity` sync-cache client，但测试机器上 cache 不存在且直接 `.db` 已足够，所以插件没有查询它；若以后明确启用，它也应归入同一个 Antigravity 逻辑行。`~/.gemini/antigravity-ide/conversations` 中的 legacy `.pb` 文件不是普通报告 client 的 `.db` token 来源，`conversation_summaries.db` 也不是 tokscale 4.25.0 的 token 扫描来源。

## 开发

本仓库不需要构建；`src/panel.html` 是直接加载的 html panel，Orca 加载时会转译 `src/worker.ts`。`npm install` 只安装 typecheck 用的 TypeScript 和 Node types。

```sh
npm install
npx tsc -p .
orca plugin validate .
orca plugin test .
orca plugin check .
```

`src/panel.check.ts` 保留了 populated / missing 场景的夹具数据定义，但 Orca 1.4.314 的 `plugin check` 和 `plugin shot --scenario` 只执行 components panel；对 html panel 它们不会渲染这些场景。因此当前自动化验证以 worker / 数据构建单元测试、静态 validate/check，以及真实面板截图为主。

## 与 tokscale CLI 对账

`scripts/compare.mjs` 做三层比较（需要支持 TypeScript type stripping 的新版 Node.js，例如 Node 24）：

1. 插件快照内部保留的每个 tokscale client 分项 token，与同一时间范围的 `tokscale models --group-by client,model --json` 逐项比较。面板不展示这个 per-client breakdown；它只用于对账。
2. Pulse 的每日数据按 logical agent 过滤到同一日期范围后，与同一 tokscale models 输出聚合后的 logical agent 总量比较。
3. 按逻辑 Agent 和模型 ID 逐组核对新输入、输出、缓存读取、缓存写入和推理用量。

```sh
node scripts/compare.mjs 2026-12-12 2026-12-18
```

退出码为 0 表示完全一致。超出常规 180 天窗口时会读取历史数据，对账起点需在可用记录范围内。若 agent 正在运行并在两次扫描之间写入新记录，可能出现差异，对已经结束的日期范围对账最稳定。

## 截图

`docs/screenshots/` 中的图片用于 README 和插件元数据；`shots/` 保留了开发过程中的真实面板截图。重新截取 380 px 侧栏截图：

```sh
orca plugin open local.agent-token-usage
sleep 4
orca plugin shot local.agent-token-usage --theme dark --width 380 --out shots/panel-pulse-dark.png
orca plugin open local.agent-token-usage
sleep 4
orca plugin shot local.agent-token-usage --theme light --width 380 --out shots/panel-pulse-light.png
```

`plugin shot` 对 html panel 只等待页面加载，不会像 components panel 那样等待 `plugin.request` 画完，所以先打开并等待几秒。`--theme` 只有在 Orca 窗口隐藏或最小化时才会临时应用。

## 设计原型

`prototypes/` 作为设计参考提交。`prototypes/pulse.html` 是当前面板来源；`ledger.html` 和 `composition.html` 是未采用的备选方向。`prototypes/README.md` 记录了数据形状、口径和移植注意事项。

## License

[MIT](LICENSE)
