# Agent Token Usage 自实现（去 tokscale 依赖）落地技术方案

日期：2026-12-25。目标：用插件内置的 TypeScript 本地解析器替换 `src/worker.ts` 中的 `tokscale` 子进程调用，实现离线、零外部 CLI、带增量缓存的插件运行时；保留 `tokscale` 作为开发期对账基准（`scripts/compare.mjs`）。

> 验收口径说明（用户确认）：与 `tokscale` 比对用于评估准确度，**不要求逐项完全相等，允许合理误差**（但需记录并解释已知差异与未验证范围）。

## 1. 架构与模块边界

T1-T4 将 `packages/usage-core/src/` 的四个已验证解析器收敛为唯一权威实现，T5 新增 Pi 解析器；当前实现统一放在 `src/readers/`（随插件打包，遵循 Orca `tsconfig.json` 与 `orca plugin validate` 规范）：

```text
src/
  readers/
    types.ts              # 统一数据模型、CachedFile、FileCache、ReaderOptions 契约（已锁定）
    NOTICE.tokscale.md    # tokscale v4.25.0 MIT 许可声明
    cache.ts              # 文件签名、dedupKey 哈希、per-agent 内存/gzip 序列化增量缓存
    aggregate.ts          # Usage[] → PulseData（日/今日24h小时含 reasoning/modelSamples）与 UsageSnapshot
    codex.ts              # Codex JSONL / Zstd + fork/replay 去重（支持 per-file FileCache）
    claude.ts             # Claude Code + 桌面端 JSONL + advisor/split 合并（支持 per-file FileCache）
    antigravity.ts        # Antigravity IDE/CLI/T3 SQLite + Protobuf + responseId 去重（支持 per-file FileCache）
    devin.ts              # Devin CLI SQLite json_extract + log.jsonl 合并（支持 per-file FileCache）
    pi.ts                 # Pi sessions JSONL + reasoning 拆分 + responseId/id 去重（支持 per-file FileCache）
    index.ts              # 统一导出
    *.test.ts             # 单元测试（由 orca plugin test 与 node --test 覆盖）
  worker.ts               # 去掉 tokscale 子进程，接入 src/readers + orca.storage 增量缓存
  usage.ts                # 复用现有类型与常量（AGENTS/AGENT_CLIENTS/TokenCounts/PulseData 等）
  panel.html              # T2 仅更新错误提示文案；T5 仅添加 Pi 配色变量
  protocol.ts             # 保持现有 RPC 契约兼容
orca-plugin.json          # 仅更新 description（去掉 "using tokscale"，后续加入 Pi）
scripts/compare.mjs       # 开发期对账脚本：比对内置采集器与 tokscale CLI，输出偏差摘要
```

## 2. 关键设计约束

1. **零外部运行时依赖**：仅使用 Node 内置模块（`node:fs`、`node:path`、`node:crypto`、`node:stream/promises`、`node:readline`、`node:zlib`、`node:sqlite`）。不得调用子进程或依赖 `PATH`。
2. **隐私与安全**：缓存中仅保存 `{ agent, model, time, input, output, cacheRead, cacheWrite, reasoning, messages, workspace?, dedupKey?, split? }` 与文件签名；**禁止持久化聊天正文、prompt、响应文本或未哈希原始会话内容**。`dedupKey` 须经过 `sha256` 截断哈希（24 hex 字符）。
3. **增量缓存与跨文件去重分离**：
   - 每个 `Agent` 拥有独立的 `FileCache`（由 `ReaderCacheBundle` 管理），避免跨 Agent `prune` 互删。
   - **单文件解析阶段**：命中签名（`size`、`mtimeMs`、`ctimeMs`、`ino`，以及可选 `wal` 签名）直接复用该文件的 `CachedRecord[]` 与 `stats`；未命中则重解析并更新缓存。
   - **活跃 SQLite WAL 库**：当 `-wal` 或 `-journal` 存在时（Antigravity 通常仅数个活跃库），直接跳过缓存重读以保证一致性。Devin `sessions.db` 若存在 `-wal` 同样跳过缓存；`log.jsonl` 若同目录存在 `meta.json`，将其 `size:mtimeMs` 拼入 `wal` 签名。
   - **跨文件合并阶段**：按与冷扫相同的排序顺序对全量活跃文件的 `CachedRecord[]` 做去重/合并（Codex `unique`、Claude `[msg.id, requestId]` + `split` 规则、Antigravity `response` ID、Devin `[sid, request]`），保证热缓存与冷扫结果一致。
   - 缓存读写异常或 `schemaVersion` 不匹配时降级为冷全扫，不阻断主流程。
4. **聚合口径（`aggregate.ts`）**：
   - `PulseData`：按本地日期填充 `dates`、`daily[agent]`、`modelSamples`；今日 `hourly[agent]`（24 桶）直接由逐条 `Usage` 的本地小时计算（顺带补上旧版 `tokscale hourly` 缺失的 `reasoning`）。
   - `UsageSnapshot`：兼容 `usage.get`（`agents`、`overall`、`clientTotals`、`models`、`days`、`weeks`、`projects`）；`workspace` 未提供时归入 `'未关联工作区'`。
   - 诊断信息：将各 reader 的 `diagnostics`（如 `noUsage`、`unreadable`、`malformed`、`unsafeSnapshots`、`unresolvedModels`）转为简明中文 `diagnostics`/`warnings` 数组，保留诚实提示。
   - `tokscaleVersion` / `tokscalePath` 字段保留类型兼容，填入 `'native-1'` / `'built-in'`（避免破坏现有 `protocol.ts` 与测试）。
5. **宿主运行时保护**：
   - `src/worker.ts` 检测到宿主不支持 `node:sqlite` 或 `zlib.createZstdDecompress` 时，抛出明确的中文错误提示（注明当前 Node 版本与所需最低能力），而不是崩溃在未捕获导入异常上。
   - 优先将 `ReaderCacheBundle` gzip 后存入 `orca.storage`（独立 key `reader-cache-v1`）；若超过宿主存储限制或写入失败，记录日志并退化为内存缓存。
6. **最小改动原则**：
   - 不改动 `src/panel.html` 的布局、视觉和交互逻辑（仅更新失败提示文案）。
   - 不升级 `orca-plugin.json` 的 `capabilities` 或无依据地改动 `engines.orca`（若实测发现问题再评估）。
   - 所有验证通过后清理被替代的重复实验目录（`packages/usage-core`）并更新 `README.md`。

## 3. 任务拆解与验收矩阵

| 阶段 | 任务 | 可编辑范围 | 依赖 | 验收标准 |
|---|---|---|---|---|
| **T1a** | 缓存与聚合模块 | `src/readers/cache.ts`, `src/readers/aggregate.ts`, `src/readers/cache.test.ts`, `src/readers/aggregate.test.ts` | 契约已定 | 单测覆盖签名命中/失效/prune/gzip 往返/哈希无明文、日/小时（含 reasoning）/模型样本/诊断转换；`tsc -p .` 通过 |
| **T1b** | 四个解析器迁入与缓存接入 | `src/readers/{codex,claude,antigravity,devin,index}.ts`, `src/readers/{codex,claude,antigravity,devin}.test.ts`, `src/readers/NOTICE.tokscale.md` | 契约已定 | 与 `packages/usage-core` 功能等价，接入可选 `ReaderOptions.cache` 且保留冷扫一致；测试覆盖冷扫/热缓存命中/失效/不存明文；`tsc -p .` 通过 |
| **T2** | 接入 `src/worker.ts`、文案与 Manifest | `src/worker.ts`, `src/worker.test.ts`, `src/panel.html`（仅错误行）, `orca-plugin.json`（仅 description） | T1a + T1b | 无 `tokscale` 子进程/PATH 依赖；`usage.pulse`/`usage.get`/`usage.resume`/`usage.remember`/`usage.refresh` 全部可用；`npm run typecheck`、`npm test`、`orca plugin validate . --json`、`orca plugin check . --json` 通过 |
| **T3** | 端到端对账、性能验证与收尾 | `scripts/compare.mjs`, `README.md`, `docs/native-reader-plan.md` | T2 | 输出内置采集器 vs `tokscale` 比对结果与差异说明；实测冷扫/热缓存耗时、RSS 与缓存体积；验证无 `PATH` 下 Orca Helper 运行；标注未验证边界 |
| **T5** | Pi reader 与插件接入 | `src/readers/pi.ts` 及类型、缓存、聚合、worker、fixture、面板配色、对账与文档 | T4 | Pi 单测覆盖 reasoning 拆分、模型规范化/回退、时间戳回退、去重与缓存；五项验证通过；真实宿主五 agent 可用且跨重启命中 cache schema v2 |
| **收尾** | 主控复核与清理 | 删除重复的 `packages/usage-core/`（确认无引用后） | T3 | 最终全量检查通过，汇报已验证与未验证事项 |

## 实施与验证结果

日期：2026-12-25。以下结果来自本机 macOS arm64（macOS 27.2.1）、Orca 1.4.322、Orca Helper (Plugin) 内置 Node.js v24.23.0；T1/T2 开发验证曾在 Orca 1.4.321 上进行。结果只代表这台机器的默认数据目录，不外推到未验证平台。

### 阶段状态

| 阶段 | 状态 | 证据摘要 |
|---|---|---|
| T1a 缓存与聚合模块 | 完成 | `src/readers/cache.ts`、`aggregate.ts` 及单元测试已落地；签名命中/失效、prune、gzip 往返、哈希去重键和聚合口径有测试覆盖。 |
| T1b 四个解析器迁入与缓存接入 | 完成 | Codex、Claude、Antigravity、Devin reader 已迁入 `src/readers/`，接入 per-agent `FileCache`；冷扫和热缓存合并路径有测试覆盖。 |
| T2 worker 接入 | 完成 | `src/worker.ts` 已改为原生 reader，无 tokscale 子进程或 PATH 依赖；`npm run typecheck`、`npm test`（69/69）、`orca plugin validate . --json`、`orca plugin check . --json` 均已通过。 |
| T3 对账、性能与文档 | 完成 | `scripts/compare.mjs` 已更新并完成全历史对账；无 `PATH` 宿主冷/热实测完成；README 与本节已更新。 |
| T4 缓存分片与 metadata 收尾 | 完成 | `src/worker.ts` 改为 `220,000` bytes 分片持久化（旧单键兼容、残缺降级、尾部分片清理）；`package.json` 描述已去除 `tokscale`；跨 worker 重启实测命中持久缓存。 |
| T5 Pi reader 与插件接入 | 完成 | `src/readers/pi.ts` 已落地并接入 cache schema v2、聚合、worker、fixture、面板配色和 compare；`npm run typecheck`、`npm test`（66/66）、`validate`、`check`、对账和真实宿主跨重启验证均通过。 |
| 收尾清理 | 完成 | 已确认无引用并删除重复实验目录 `packages/usage-core/`。 |

### 端到端对账

执行命令：`node scripts/compare.mjs 1970-01-01 2026-12-23`（截至已结束日期）。脚本使用 `collectUsage({ preset: 'custom', since, until })` 与 `collectPulse(true)`，基准为 `tokscale models --json --offline --no-spinner --client codex,claude,antigravity-extension,antigravity-cli,devin-cli,pi --group-by client,model --since 1970-01-01 --until 2026-12-23`，另用 `tokscale graph --client pi` 做 Pi 逐日归属检查。本次结果退出码 0，`semanticStrictEqual: true`，`collectUsage` 与 `collectPulse` 的内部一致性检查也通过；原始 `strictEqual` 为 false 仅因为 Pi 的 output/reasoning 拆分差异被完整保留在报告中。

| logical agent | native total | tokscale total | total diff | diff % |
|---|---:|---:|---:|---:|
| Codex | 3,509,252,753 | 3,509,252,753 | 0 | 0% |
| Claude Code | 4,408,126,426 | 4,408,126,426 | 0 | 0% |
| Antigravity | 274,357,226 | 274,357,226 | 0 | 0% |
| Devin CLI | 1,859,482,121 | 1,859,482,121 | 0 | 0% |
| Pi | 56,879,764 | 56,879,764 | 0 | 0% |

五项 token、total 和 messages 在 Codex、Claude Code、Antigravity、Devin CLI 四个原有 logical agent 上全部相等。精确 `(agent, model)` 共比较 65 组；原有 agent 0 组差异，Pi 的 5 个非零模型组只有 output/reasoning 原始拆分差异，等价口径全部为 0。原生 Antigravity 已在 reader 内合并 IDE、CLI 和 T3 provider 副本，所以 `clientTotals` 中它们统一列入 `antigravity-cli`、`antigravity-extension` 为 0；主对账按 logical agent 与 `(agent, model)` 进行，`clientTotals` 只作参考。

Pi 直接冷扫本机数据得到 18 个 JSONL 文件、534 条 assistant usage 记录，诊断 `unreadable/malformed/missing/duplicates/missingModel` 全为 0；汇总为 input 1,227,985、output 144,891、cacheRead 55,330,799、cacheWrite 0、reasoning 176,089、messages 534、total 56,879,764。tokscale 4.25.0 对同一范围的 Pi 为 input 1,227,985、output 320,980、cacheRead 55,330,799、cacheWrite 0、reasoning 0、messages 534、total 56,879,764。除上述 reasoning 展示拆分外全部相等。

本机 reader 诊断没有 warning，只有三条完整性提示：Codex 37 个会话没有用量记录、Antigravity 38 条记录没有可统计 token 用量、Devin CLI 22 条记录没有可统计 token 用量。tokscale 也提示 35/879 个 Codex rollout 有活动但没有支持的 usage 记录；这些缺失没有被推算补齐。

#### Pi reasoning 拆分与跨零点日期差异

Pi 原始计数满足 `input + output + cacheRead + cacheWrite === totalTokens`，且 `reasoning` 已包含在原始 `output` 中。插件契约要求 `output` 不含 `reasoning`，因此 reader 记录 `reasoning = min(rawOutput, usage.reasoning)`、`output = rawOutput - reasoning`；五项相加仍精确等于 `totalTokens`。tokscale 4.25.0 的 `pi` 则把 reasoning 留在 `output` 且 `reasoning` 为 0，所以报告中的原始差异为 native output 少 176,089、native reasoning 多 176,089；等价校验 `144,891 + 176,089 === 320,980` 精确成立。

Pi reader 按任务要求优先使用顶层 `entry.timestamp`，无法解析时回退 `message.timestamp`，再回退文件 mtime；tokscale 4.25.0 使用 `message.timestamp`。本机有 1 条跨零点记录：entry 为上海时间 2026-11-03 00:00:13，message 为上海时间 2026-11-02 23:59:50，input 483、原始 output 834（拆分后 output 214 + reasoning 620）、cacheRead 125,696、total 127,013、1 条消息。逐日比对 7 个 Pi 活跃日期中有 2 天不同：2026-11-02 native 比 tokscale 少这些量，2026-11-03 native 比 tokscale 多这些量；这是已声明的日期归属口径差异，不参与退出码，全范围总量不受影响。

#### 对账环境差异说明

在 Orca managed data account 终端中，本任务进程继承了指向隔离账号的 `XDG_DATA_HOME` / `XDG_STATE_HOME`。按原样运行时，tokscale 会选择隔离账号中的 Devin 数据，`devin-cli` 基准输出为 0，而原生 reader 按字面 home 目录读取默认 `~/.local/share/devin/cli/sessions.db`，曾观测到 Devin total 差 1,859,482,121。核对环境后确认这是**数据源选择差异**，不是解析算法差异；`ORCA_DATA_ACCOUNT_ORIGINAL_ENV` 显示原始终端没有这些 XDG 值。因此 `compare.mjs` 默认只对这类 Orca 注入的 XDG 值恢复原始终端环境，并在 JSON 的 `benchmark.environmentAdjustments` 中记录；恢复后 Devin 逐项精确相等。需要观察原始差异时可运行 `node scripts/compare.mjs --preserve-xdg ...`。

### 无 PATH 宿主性能实测

测试进程为 `env -i HOME="$HOME" ELECTRON_RUN_AS_NODE=1 "/Applications/Orca.app/Contents/Frameworks/Orca Helper (Plugin).app/Contents/MacOS/Orca Helper (Plugin)"`，`process.env.PATH` 不存在，Node.js v24.23.0；`node:sqlite` 与 `zlib.createZstdDecompress` 均可用。测试只输出聚合指标，没有输出会话内容。临时脚本已删除。

| 项目 | 结果 |
|---|---:|
| 冷扫 wall time | 13,859.45 ms |
| 冷扫 reader scanMs / totalMs | 13,833 / 13,840 ms |
| 冷扫 cache hits / misses | 0 / 1,960 |
| 冷扫后 RSS / peak RSS | 297.41 / 413.55 MiB |
| cache entryCount | 1,954 |
| `serialize()` gzip+base64 | 3,073,004 bytes（2.93 MiB），耗时 110.67 ms |
| `deserializeCacheBundle()` | `restored: true` |
| 热读 wall time（使用序列化往返后的 bundle） | 979.04 ms |
| 热读 reader scanMs / totalMs | 958 / 967 ms |
| 热读 cache hits / misses | 1,954 / 6 |
| 热读时 RSS / peak RSS | 340.75 / 413.55 MiB |

`peakRSS` 是进程单调高水位，因此热读行的 peak 仍包含冷扫与序列化阶段峰值，不是热读独立增量。热读仍有 6 个 miss，符合活跃 SQLite WAL/journal 文件绕过缓存重读的设计；其余 1,954 个缓存项命中。冷扫和热读得到相同日期范围（2025-10-18 至 2026-12-25，434 天）、728 个模型样本及相同诊断。

注意：这里的 `restored: true` 是手动 `serialize()` → `deserializeCacheBundle()` 往返验证，不代表已成功写入 Orca storage；真实插件宿主中的持久化限制见下一节。

### Orca dev 插件链路

本机 `orca plugin list --json` 显示 `local.agent-token-usage` 已是 approved development plugin 且 worker running，因此没有覆盖安装或重新批准。实际运行了：

```sh
orca plugin dev request . usage.pulse --data '{"history":true}' --timeout-ms 120000 --json
```

请求成功，返回 2025-10-18 至 2026-12-25 共 434 天数据，四个 agent 状态均为 `ok`。首次请求在开发 worker 中冷扫 10,350 ms（hits 0 / misses 1,960）；立即第二次非 refresh 请求命中插件自身 5 分钟 Pulse 缓存并返回同一 `generatedAt` 数据，因此不能用作文件系统热读指标。编辑仓库文件会触发开发插件重载；一次 refresh 因此仍为冷扫 11,277 ms（hits 0 / misses 1,960）。在不再次改动文件的情况下连续第二次 refresh 成功复用同一 worker 的内存缓存：scanMs 1,678 ms、totalMs 1,698 ms、hits 1,954 / misses 6，四个 agent 仍为 `ok`。

随后在 T4 中将 `reader-cache-v1` 改为按 `220,000` bytes 分片写入（`reader-cache-v1:meta` + `reader-cache-v1:chunk:0..N`，附旧单键回退、残缺分片冷扫降级、尾部分片清理及 quota 失败内存降级），并在真实宿主完成跨重启实测：
- 冷扫（写入分片缓存）：`scanMs = 11,078 ms`、`totalMs = 11,101 ms`、`hits = 0 / misses = 1,964`。
- `orca plugin restart local.agent-token-usage` 后热读：`scanMs = 1,381 ms`、`totalMs = 1,401 ms`、`hits = 1,959 / misses = 5`。
- 插件日志仅保留 T4 修复前的 4 条 `262144 bytes` 记录，无新增单值超限或总容量 quota 错误。

T5 将 reader cache schema 升至 v2 后，用 `orca plugin restart local.agent-token-usage --json` 和 `orca plugin dev request . usage.pulse --data '{"history":true,"refresh":true}' --timeout-ms 120000 --json` 做了两轮真实宿主验证：
- 第一轮因持久缓存版本不匹配自动降级冷扫并重写分片：`scanMs = 10,847 ms`、`totalMs = 10,868 ms`、`hits = 0 / misses = 1,988`；返回 5 个 agent，Pi `status === 'ok'`。
- 再次重启后第二轮命中持久缓存：`scanMs = 1,649 ms`、`totalMs = 1,672 ms`、`hits = 1,982 / misses = 6`；5 个 agent 仍全为 `ok`。6 个 miss 与活跃 SQLite WAL/journal 绕过缓存的设计一致。
- 两轮日期范围均为 2025-10-18 至 2026-12-25；日志只有预期的一次“版本不匹配，已降级为冷扫描”，没有新增单值超限或总容量 quota 错误。

### 未验证边界与风险

- Windows、Linux、manifest 声明的最低 Orca 1.4.248 以及其他 Orca/Node 版本未验证。
- 非默认数据目录、用户自定义 XDG 目录和 Orca managed data account 中的隔离 agent 数据未纳入原生 reader 验证；当前 reader 按字面 home 下默认路径读取。
- 长期增长风险：T3 时全量缓存约 `2.93 MiB`（加入 Pi 后还会继续增长），虽已绕开单值 256 KiB 限制且本机无总容量报错，但随着历史文件继续增长仍可能触及宿主存储总容量上限（代码已实现失败退化内存缓存）。
- Devin CLI `sessions/*/log.jsonl` 没有真实样本（本机该目录不存在），只有单元测试和 SQLite 真实数据验证。
- Codex `archived_sessions` 没有真实样本（本机该目录不存在）。
- Claude Desktop 额外 local-agent/cache 路径未完整验证；本机默认 `.claude/projects` 与 `.claude/transcripts` 已与 tokscale 精确对账。
- Pi 只在本机 18 个 JSONL、534 条 assistant usage 记录上完成真实数据验证；其他 Pi 版本、平台、缺失/畸形模型字段的大规模样本未验证。
- 对账精确相等建立在 tokscale 4.25.0 同一台机器、同一默认数据源和同一已结束日期范围上；上游格式变化或其他数据源仍可能产生差异。

