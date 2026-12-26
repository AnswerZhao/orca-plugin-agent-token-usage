# Agent Token Usage for Orca

> **English:** Agent Token Usage is a local-only Orca plugin that shows token usage for **Codex, Claude Code, Antigravity, Devin CLI and Pi**. It uses built-in offline TypeScript parsers (ported from [tokscale](https://github.com/junhoyeo/tokscale) 4.25.0; MIT notice in `src/readers/NOTICE.tokscale.md`) with **no external CLI, no `PATH` dependency, and no cost estimates**. The panel supports **English and Chinese** (auto-detected with a manual `EN` / `ZH` toggle), displays only agents with recorded usage in charts and rankings, and lists all supported agents in the footer.

一个只在本机运行的 Orca 插件，用内置的离线 TypeScript 解析器汇总本机 coding agent 的 token 用量：**Codex、Claude Code、Antigravity、Devin CLI 和 Pi**。解析口径移植自 [tokscale](https://github.com/junhoyeo/tokscale) 4.25.0，MIT 署名见 `src/readers/NOTICE.tokscale.md`。插件只统计 token，不估算价格，也不展示 cost；运行时没有外部 CLI、网络请求或 `PATH` 依赖。

<p align="center">
  <img src="docs/screenshots/panel-dark.png" alt="Agent Token Usage panel in Orca dark theme (English)" width="32%">
  <img src="docs/screenshots/panel-light.png" alt="Agent Token Usage panel in Orca light theme (English)" width="32%">
  <img src="docs/screenshots/panel-zh-dark.png" alt="Agent Token Usage panel in Orca dark theme (Chinese)" width="32%">
</p>

<sub>Screenshots rendered from synthetic sample data (<code>src/fixture.ts</code>) showing Agent (7d) and Model (30d) views side-by-side at realistic sidebar proportions across dark/light themes and English/Chinese UI.</sub>

## 发布状态（社区市场就绪检查）

当前仓库已完成代码、Manifest 校验、截图与文档准备，**尚未推送最新提交、添加 `orca-plugin` topic 或打 `v0.1.0` tag**：

- [x] 公开 GitHub 仓库（非 fork、非 archived），GitHub 可识别 MIT `LICENSE`
- [x] 根目录 `orca-plugin.json`（`manifestVersion: 2`），通过 `orca plugin validate`、`orca plugin check` 与 `orca plugin release-entry`
- [x] 提交内容无符号链接、二进制、可执行文件、原生模块、压缩包或非法字体
- [x] 已更新深色英文、浅色英文和深色中文三张 `380 px` 演示截图（无私人用量泄露）
- [x] 无外部 CLI 或运行时网络请求，仅声明 `storage:own`（`trusted-worker`）
- [ ] 推送本地 `main` 提交到 `origin/main`
- [ ] 为仓库添加 GitHub topic：`gh repo edit --add-topic orca-plugin`
- [ ] 推送语义化版本标签：`git tag v0.1.0 && git push origin v0.1.0`

完成后，Orca 社区目录（`orca.dev/plugins`）会自动索引该版本。在这之前，其他用户也可以直接通过 GitHub 仓库地址手动安装。

## 功能

右侧边栏面板 **Agent Token Usage** 提供 Pulse 总览：

- 大数字：默认显示近 7 天。今天与昨日全天对照，近 7、30、90 天与此前等长时段比较。选择“全部”时按需加载本机可读取的全部历史，显示首条用量记录日期。面板底部默认开启“含缓存读取”，显示“总 token / 新鲜 token”，同期比较按总量计算。关闭后只展示并比较新鲜 token（新输入 + cache write + 输出 + reasoning）。
- 三个指标：缓存命中率、消息数、输出 + reasoning。
- 趋势：今天按小时，7 天和 30 天按天，90 天按自然周（周一至周日，横轴显示日期），全部按自然月。浅色柱表示不完整的周或月，悬停可查看明细。下方折线显示同期缓存命中率。
- 在趋势右侧切换 Agent / Model，时间范围和缓存设置保持不变。点击排行中的 Agent 可以查看各模型用量，点击模型可以查看各 Agent 的贡献。Antigravity 的 IDE 和 CLI 合并统计。
- Model 按本地解析器读取到的模型 ID 跨 Agent 汇总，保留 ID 中的推理档位。缺少 ID 的记录计入“未知模型”/ `Unknown model`。趋势图展示所选时段用量前五的模型，其余合并为“其他”，排行榜可展开全部。今天的小时报表没有逐模型用量，Model 视图展示当日分布。
- 缓存：命中率环、cache read / 新输入 / cache write / 输出 / reasoning 拆分和口径说明。
- 简洁展示：图表、图例和排行**只显示已安装且当前时段有用量记录的 Agent**，不再占用行提示“暂无记录”或“未找到本地数据”；面板底部统一列出全部支持的 5 个 Agent。
- 切换工作区、项目或会话后，面板恢复上次的时间范围、Agent / Model、缓存开关、语言选择、展开项和滚动位置。同一天优先显示保存的汇总，超过 5 分钟后在面板恢复时后台更新。跨天重新读取，手动刷新可立即更新。
- 状态栏：显示最近 7 天总量，点击后刷新；面板右上角也有“刷新”。

面板使用 Orca 注入的真实 `--orca-*` 主题变量，深色和浅色都适用；没有外部网络请求或第三方前端依赖。面板支持中文和英文：默认按宿主语言自动选择，也可以点右上角 `EN` / `ZH` 按钮立即本地重绘；选择会随其他视图状态一起保存。

## 隐私与安全边界

- 插件设计为本地统计工具：内置解析器只读取本机 agent 数据，面板和 worker 都没有外部网络请求，也不需要 tokscale 或 PATH 中的命令。
- 插件不修改、不删除任何 agent 的会话或数据库文件。
- 插件使用 `storage:own` 在 Orca 插件私有存储保存视图设置、近期和全部历史的用量快照，并尝试保存 `reader-cache-v1` 增量缓存。增量缓存只保存文件签名、模型 ID、时间、token 计数、工作区标签和哈希后的去重键；不保存会话正文、prompt、响应文本或诊断日志。缓存超过宿主存储限制时会退化为内存缓存。
- 插件不读取 Orca 工作区文件，也不把 token 数据写入远程服务。
- 因为 worker 需要读取本机 agent 数据，它必须使用 Orca 的 `trusted-worker` 执行级别。Orca approval 会说明该进程以你的用户身份运行；安装前请阅读授权清单，并只在信任源码时批准。
- 解析实现参考并移植了 tokscale 4.25.0 的 MIT 授权代码；完整版权和许可文本保留在 `src/readers/NOTICE.tokscale.md`。

## 依赖和兼容性

运行时必需依赖：

- Orca **1.4.248+**（manifest 声明的最低版本；最低版本本身尚未实测）
- 不再需要安装 tokscale、系统 Node.js 或任何外部 CLI。插件使用 Orca worker 内置 Node.js 的 `node:sqlite` 和 Zstandard 解压能力直接读取本地数据。

开发和对账依赖：

- Node.js 24+（用于 TypeScript type stripping、typecheck 和 `scripts/compare.mjs`）
- `npm install` 安装 TypeScript 与 Node types
- tokscale **4.25.0** 只在运行 `scripts/compare.mjs` 做开发期对账时需要；插件运行时不依赖它

已验证范围：

- macOS arm64（macOS 27.2.1）
- Orca 1.4.322（Orca Helper (Plugin) 内置 Node.js v24.23.0）
- 清空 `PATH` 的插件宿主中完成冷扫、分片缓存序列化/反序列化和热读

未验证范围：

- Windows 和 Linux
- manifest 声明的最低 Orca 1.4.248，以及其他 Orca/Node 版本
- 非默认数据目录、自定义 `XDG_DATA_HOME` / `XDG_STATE_HOME`、Orca managed data account 中的隔离 agent 数据
- Devin CLI `sessions/*/log.jsonl` 的真实样本（测试机上只有 `sessions.db`，log 目录不存在）
- Codex `archived_sessions` 的真实样本（测试机上该目录不存在）
- Claude Desktop 额外 local-agent/cache 路径的完整覆盖

当前限制：

- 支持 Codex、Claude Code、Antigravity、Devin CLI、Pi 五个逻辑 agent；暂未提供启用/禁用单个 agent 的设置。图表和排行仅显示当前范围有数据的已安装 agent，底部列出全部支持项。
- Devin 仅指本机 Devin CLI 数据，不包含 Devin Cloud 或 Web 会话。
- 增量缓存（`reader-cache-v1`）序列化后约数 MiB；插件按 220,000 bytes 分片保存，已在本机验证跨 worker 重启命中。若未来超过宿主总容量上限，会退化为内存缓存。
- 后端内部的 `reader` 诊断明细和 `usage.get` 仍为中文；面板主视图已完整支持中英双语。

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

内置解析器位于 `src/readers/`。SQLite 使用 Node.js 内置 `node:sqlite` 只读打开；Codex `.jsonl.zst` 使用内置 Zstandard 流解压。每个 reader 输出统一的逐条 token 用量记录，再由 `src/readers/aggregate.ts` 生成 Pulse 与快照。`reader-cache-v1` 增量缓存按 agent 分别保存文件签名和解析结果，活跃 SQLite WAL/journal 数据库会绕过缓存重读，跨文件去重在合并阶段重新执行，避免热缓存改变口径。

| 面板行 | 本地数据 | 对账用 tokscale client |
| --- | --- | --- |
| Codex | `~/.codex/sessions`；若存在也包括 `~/.codex/archived_sessions` | `codex` |
| Claude Code | `~/.claude/projects` 与 `~/.claude/transcripts` | `claude` |
| Antigravity | `~/.gemini/antigravity/conversations/*.db`、`~/.gemini/antigravity-cli/conversations/*.db`，以及发现的 `~/.t3/userdata/providers/antigravity/*/antigravity-acp/conversations/*.db` | `antigravity-extension` + `antigravity-cli` |
| Devin CLI | `~/.local/share/devin/cli/sessions.db`；若存在也包括 `~/.local/share/devin/cli/sessions/*/log.jsonl` 与 `meta.json` | `devin-cli` |
| Pi | `~/.pi/agent/sessions/**/*.jsonl` | `pi` |


### Pi 的 reasoning 与时间戳口径

Pi reader 只统计 `type === "message"`、`message.role === "assistant"` 且带 `usage` 对象的记录；全 0 token 但有 `usage` 的记录也保留。`input + output(原始) + cacheRead + cacheWrite === totalTokens`，而 Pi 原始 `output` 已包含 `reasoning`；为了符合插件统一的 `output` 不含 reasoning 契约，reader 把 `reasoning` 从 `output` 中拆出。tokscale 4.25.0 的 `pi` client 则把 reasoning 留在 `output` 且 `reasoning` 固定为 0，因此对账时 output/reasoning 会有一项正等量、一项负等量的原始差异，正确等价关系是 `native.output + native.reasoning === tokscale.output`。

Pi 时间戳优先使用条目顶层 `entry.timestamp`，无法解析时依次回退 `message.timestamp` 和文件 mtime。tokscale 4.25.0 使用 `message.timestamp`。本机有 1 条跨零点记录因此日期归属不同：上海时间 2026-11-03 00:00:13 的 `entry.timestamp` 对应 2026-11-02 23:59:50 的 `message.timestamp`；该条为 input 483、原始 output 834（拆分后 output 214 + reasoning 620）、cacheRead 125,696、total 127,013、1 条消息。逐日比对中 2026-11-02 原生少这些量、2026-11-03 原生多这些量；全范围总量不受影响。

### Antigravity 的去重和目录边界

原生 Antigravity reader 会把 IDE、CLI 和 T3 provider home 副本放在同一次解析批次中，按非空 `responseId` 去重；因此同一条响应即使同时出现在多个数据库副本里，也只计一次。没有 `responseId` 的记录不会被猜测性合并，因为相同 token 数不足以证明它们是同一次调用。面板和对账中的逻辑行统一叫 `antigravity`；插件快照里的 `clientTotals` 为兼容旧结构把这些合并用量放在 `antigravity-cli` 下，`antigravity-extension` 保持为 0。

`~/.gemini/antigravity-ide/conversations` 中的 legacy `.pb` 文件不是当前 token 来源，`conversation_summaries.db` 也不是 tokscale 4.25.0 的 token 扫描来源。tokscale 另有 `antigravity` sync-cache client，但测试机器上 cache 不存在且直接 `.db` 已足够，所以插件没有查询它。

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

`scripts/compare.mjs` 是开发期准确度基准，不是插件运行时依赖。它需要支持 TypeScript type stripping 的 Node.js 24+ 和本机 tokscale 4.25.0。脚本用 `collectUsage({ preset: 'custom', since, until })` 与 `collectPulse()` 采集原生数据，再运行：

```sh
tokscale models --json --offline --no-spinner \
  --client codex,claude,antigravity-extension,antigravity-cli,devin-cli,pi \
  --group-by client,model --since <since> --until <until>
```

主对账按逻辑 agent（`codex`、`claude`、`antigravity`、`devin-cli`、`pi`）和精确 `(agent, model)` 比较 input、output、cache read、cache write、reasoning、total 与 messages。`clientTotals` 仍会打印，但只作参考，因为原生 Antigravity 已合并进 `antigravity-cli`。报告包含每组绝对差额和相对百分比；默认任一未解释差异都使退出码为 1，可用 `--max-diff-ratio 0.01` 设置逐项容差，或用 `--allow-diff` 只报告不失败。Pi 的 output/reasoning 原始拆分差异会保留在报告中，但只要 `output + reasoning` 与 tokscale output 等价，就不作为未解释差异。

```sh
node scripts/compare.mjs 1970-01-01 2026-12-23
```

2026-12-25 在本机对上述已结束日期范围实测：脚本退出码 0，`semanticStrictEqual: true`，`collectUsage` 与 `collectPulse` 内部一致。Codex、Claude Code、Antigravity、Devin CLI 四个原有逻辑 agent 的五项 token、total 与 messages 全部精确相等，总量分别为 3,509,252,753、4,408,126,426、274,357,226、1,859,482,121。Pi total/input/cacheRead/cacheWrite/messages 精确相等：total 56,879,764、input 1,227,985、cacheRead 55,330,799、cacheWrite 0、messages 534；因上述 reasoning 拆分，原生 output 144,891 + reasoning 176,089 = tokscale output 320,980。精确 `(agent, model)` 共比较 65 组；原有 agent 0 差异，Pi 有 5 个模型组仅存在 output/reasoning 原始拆分差异，等价口径全部为 0。这个结果说明本机默认数据源上的解析口径一致，不代表所有平台和目录布局都已验证。

在 Orca managed data account 终端里运行时，终端可能把 `XDG_DATA_HOME` 指向隔离账号；这会让 tokscale 读取另一份 Devin 数据，而原生 reader 按字面 home 目录读取。为比较同一数据源，脚本默认按 `ORCA_DATA_ACCOUNT_ORIGINAL_ENV` 恢复这类 Orca 注入的 XDG 值，并在报告的 `benchmark.environmentAdjustments` 中注明；如需观察该环境差异，可加 `--preserve-xdg`。

## 截图

`docs/screenshots/` 中的 `panel-dark.png`、`panel-light.png`、`panel-zh-dark.png` 用于 README 和插件市场元数据（均 ≥ `1280×800`，符合 Orca validate 要求），基于 `src/fixture.ts` 合成数据并排展示 `7d Agent` 与 `30d Model` 视图，不含任何个人真实用量数据。`shots/` 仅保留开发过程中的历史截图。

如需截取当前本机实时面板：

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
