# Agent Token Usage 去除 tokscale 运行时依赖的可行性

调研于 2026-12-24。插件基线 [05ef3a5](https://github.com/AnswerZhao/orca-plugin-agent-token-usage/tree/05ef3a5)，上游基线 [tokscale 4.25.0](https://github.com/junhoyeo/tokscale/tree/292f84c4881560a3a77c492b2409b45fa56ac4a1)，本机为 Apple Silicon、Orca 1.4.321。仅调查，不包含实现或发布操作。

## 决策

**建议进入小范围验证，暂不替换现有统计引擎。** 可以让用户只安装 Orca 插件，同时保留 tokscale 作为开发对账工具。优先在已有 trusted-worker 中用 TypeScript 读取本地数据，复用宿主提供的 SQLite 和 Zstandard。先验证最难的两条数据路径，再决定是否承担长期维护四种解析器的成本。

若目的仅是上架，去依赖并非已知前置条件。[Orca 社区目录规则](https://orca.dev/plugins/add)排除可执行文件、原生模块、压缩包和符号链接等，未将依赖用户预装工具单列为拒绝条件。本地 manifest 校验通过不代表目录已接受。现状仍要求用户装 CLI，适合 Git 安装或过渡期，不满足装完即用。

| 路径 | 安装与维护取舍 | 判断 |
|---|---|---|
| 保留外部 CLI | 解析兼容性由上游维护，用户需要额外安装 | 可保留作开发基准 |
| 随插件携带 Rust 可执行文件或原生扩展 | 违反社区目录的文件限制，按平台拆包也无法解决 | 排除 |
| 首次运行下载 CLI | 依赖网络、平台选择、校验和升级，改变当前离线承诺，未证实可过审核 | 不推荐 |
| 将核心编译为 WASM | 二进制分发资格未确认，文件发现、SQLite 与宿主交互仍需适配 | 暂不投入 |
| 内置可审查的 TypeScript 源码 | 运行期无外部 CLI，需自己维护解析、去重、兼容性和性能 | 首选验证 |

上游 [LICENSE](https://github.com/junhoyeo/tokscale/blob/v4.25.0/LICENSE) 和 [核心包清单](https://github.com/junhoyeo/tokscale/blob/v4.25.0/crates/tokscale-core/Cargo.toml) 标明 MIT。移植实质代码时应保留原版权与许可文本，记录源文件和版本，单独核查新增依赖。移除 CLI 后仍需本机文件访问，插件仍属 Full access。

## 实测与边界

- **宿主**。进程列表显示插件由 Orca Helper 启动 plugin-host-entry.js。对同一路径单独执行 Node 模式的版本和模块预加载检查，得到 v24.23.0、加载 node:sqlite 成功。Electron 框架内能找到 createZstdDecompress，Node 文档列出 [Zstd 流接口](https://nodejs.org/api/zlib.html#zlibcreatezstddecompressoptions) 和 [SQLite 只读选项](https://nodejs.org/api/sqlite.html)。本次没有在插件中打开数据库、解压文件或运行新代码。不能据此承诺最低声明版本 1.4.248、其他系统或其他 worker 启动路径也可用。
- **数据规模**。本机 Codex sessions 约 1.7 GiB，835 个 jsonl.zst、41 个 jsonl。Zstd 文件头统计显示压缩约 1.48 GiB，解压约 2.55 GiB。Claude projects 约 2.1 GiB，952 个 JSONL。Devin CLI 数据库约 1.3 GiB，message_nodes 有 101,754 行。Antigravity 两个默认目录共有 122 个数据库文件，另有 provider 目录需要发现。数量仅代表盘点时的本机情况，不能由文件占比推算用量占比。
- **读取风险**。抽样确认 Antigravity IDE 和 CLI 均有 gen_metadata.data BLOB。一份 CLI 库用系统 sqlite3 普通只读打开遇到错误 14，按 immutable 方式检查主文件才看到了结构。未确定具体原因。此方式仅用于结构鉴别，不能据此验证最新记录。按 [SQLite WAL 说明](https://sqlite.org/wal.html#read_only_databases)，活跃库必须验证日志可见性、只读权限和一致性，禁止以漏读换取成功。

### 可复核基准

使用本机 tokscale 4.25.0 的离线 models 报表，以 client 和 model 分组，选取 1970-01-01 至 2026-12-23 的已结束日期。下表为各组五项 token 相加，包含缓存读取。没有展示会话内容。建议在实际迁移前重新冻结同一批数据，避免后续补录改变基准。

| 来源 | 消息计数 | 全量 token |
|---|---:|---:|
| Claude Code | 26,806 | 4,408,126,426 |
| Codex | 30,640 | 3,509,252,753 |
| Devin CLI | 19,565 | 1,859,482,121 |
| Antigravity CLI | 1,747 | 177,128,427 |
| Antigravity IDE | 369 | 97,228,799 |

上游诊断称扫描的 876 个 Codex 文件中 35 个有活动但没有可识别用量，此诊断不受报表日期限制。验收时应保留缺失提示，不推算缺失用量。上表是旧引擎的可观测结果，尚无新引擎对账结果。

## 四类解析器最容易算错的地方

| 来源 | 需要复现的行为 | 风险 |
|---|---|---|
| Codex | [压缩流](https://github.com/junhoyeo/tokscale/blob/v4.25.0/crates/tokscale-core/src/sessions/codex.rs#L2336-L2425)、归档、同一文件压缩前后副本；优先使用单次用量，处理累计值重置、压缩上下文与[分支回放](https://github.com/junhoyeo/tokscale/blob/v4.25.0/crates/tokscale-core/src/sessions/codex.rs#L1583-L1683)。[输入已含缓存，输出已含推理](https://github.com/junhoyeo/tokscale/blob/v4.25.0/crates/tokscale-core/src/sessions/codex.rs#L276-L304)，要拆分后再求和。 | 高，最影响历史完整性 |
| Antigravity | [共享 SQLite 与 Protobuf 布局](https://github.com/junhoyeo/tokscale/blob/v4.25.0/crates/tokscale-core/src/sessions/antigravity_cli.rs#L1-L48)。处理输出和推理分项、模型别名、[多版本时间戳与步骤回退](https://github.com/junhoyeo/tokscale/blob/v4.25.0/crates/tokscale-core/src/sessions/antigravity_cli.rs#L411-L475)。IDE、CLI、provider 副本应在同批次按[非空响应 ID 去重](https://github.com/junhoyeo/tokscale/blob/v4.25.0/crates/tokscale-core/src/lib.rs#L10075-L10104)。 | 高，格式演进与跨库重复 |
| Claude Code | [同一消息与请求多次出现](https://github.com/junhoyeo/tokscale/blob/v4.25.0/crates/tokscale-core/src/sessions/claudecode.rs#L1013-L1081)，缺请求 ID 有回退规则。[合并更完整记录](https://github.com/junhoyeo/tokscale/blob/v4.25.0/crates/tokscale-core/src/sessions/claudecode.rs#L1553-L1650)时区分缓存未上报与确实为零。还要覆盖子代理、合成消息和第三方模型别名。 | 中高，逐行累加会虚高 |
| Devin CLI | [按行关联会话](https://github.com/junhoyeo/tokscale/blob/v4.25.0/crates/tokscale-core/src/sessions/devin.rs#L458-L485)，优先[消息级模型、用量回退和请求去重](https://github.com/junhoyeo/tokscale/blob/v4.25.0/crates/tokscale-core/src/sessions/devin.rs#L772-L876)。补充日志和数据库共存时不能双算。 | 中高，活跃库与跨来源重复 |

## 迁移边界与验收顺序

1. **验证宿主能力**。在获准开发后，先用真实 Orca worker 读取一个压缩 Codex 文件和两类 Antigravity 库，测试已关闭、活跃 WAL、只读、锁定及损坏场景。确认没有改动用户数据库和会话。若宿主不支持或读不到最新记录，先解决兼容性，不能默默丢掉来源。
2. **验证两个高风险解析器**。Codex 先查压缩与分支，Antigravity 先查 Protobuf、响应去重和时间归属。固定同一输入，按本地日、Agent、规范化模型 ID 分组，比对五项 token 和消息数，检查日期偏移、跨日及模型别名。保留真实来源缺失、时间回退和未知模型的诊断。
3. **接入其余来源**。保留 [Pulse 数据结构](../src/usage.ts#L108-L129) 和面板。由统一的逐次用量记录生成按日、小时、模型及工作区汇总。[常规查询](../src/worker.ts#L302-L356)之外还需替换 [usage.get 的工作区与模型报表](../src/worker.ts#L234-L284)、版本查询及状态栏刷新链。旧私有快照须区分数据源版本，以免它掩盖新解析器失败。
4. **独立对账**。保留 [compare.mjs](../scripts/compare.mjs) 中外部 CLI 作为开发基准，确保一侧真正在跑新实现。增加逐日、逐小时、消息数、来源覆盖和去重检查。旧 CLI 的 hourly JSON 实测未单列 reasoning，且只给出小时内模型集合，[核心按小时合并](https://github.com/junhoyeo/tokscale/blob/v4.25.0/crates/tokscale-core/src/lib.rs#L6792-L6856)。不能拿缺失字段当真实零，新增的小时细分应按日回算并单独标明改进口径。
5. **测试性能与分发**。分别测首次扫描、重复刷新、单文件追加、历史补录、文件轮转和后台重启。以当前 CLI 同机耗时和内存为基准。不要在每次切换面板时重扫数 GiB。增量索引只保存必要信息，考虑 Orca 私有存储容量和权限，避免持久化对话。最终在没有系统 Node、npm、tokscale 的干净环境验证安装、授权、五档范围、双维度、缓存、刷新和恢复。检查发布标签实际内容和社区目录结果。

**放行条件**。现有可比字段无未解释差异，无静默漏源，离线可用，不依赖全局命令或首次下载。未验证平台不宣称支持。若目标只是在社区目录可发现，可以单独评估现版上架，无须等待解析器重写。
