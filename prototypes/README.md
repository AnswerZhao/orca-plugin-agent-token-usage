# Agent Token Usage 面板原型

三个 html 面板方向，都是单文件、内联 CSS/JS、手写 SVG/HTML，无外部请求、无第三方库。直接打开 `index.html` 可以并排比较（宽度 320/380/560，深色/浅色）。

| 文件 | 说明 |
| --- | --- |
| `pulse.html` | 1 · Pulse 总览 |
| `ledger.html` | 2 · Ledger 日历账本 |
| `composition.html` | 3 · Composition 去向 |
| `index.html` | 三栏对比页 |
| `shots/` | 380px 深浅色截图，另有悬停、筛选、真实比例几张交互态 |
| `_src/` | 原型源文件（数据占位 `__DATA__`） |
| `_build/gen-data.py` | 只读调用 tokscale 生成 `data.json` |
| `_build/build.py` | 把数据内联进 `_src/*.html`，产出根目录的自包含文件 |
| `_build/shot.mjs` | 用本机 Chrome（CDP，无依赖）截图，并检查横向溢出、JS 报错和网络请求 |

重新生成：`python3 _build/gen-data.py && python3 _build/build.py`。

## 数据来源

全部来自本机 tokscale，只读，均带 `--offline --no-spinner`：

- `tokscale graph --since 2026-09-27`：近 84 天每日、每个 client × 模型的 input / output / cacheRead / cacheWrite / reasoning / messages。Pulse 的 7 天 / 30 天、Ledger 全部、Composition 的模型拆分都来自这里。
- `tokscale hourly --today --json -c <clients>`：今天的小时分布（Pulse 选“今天”时的趋势图）。这个命令不给 reasoning，小时图里推理计为 0。
- 用 `tokscale models --week --json` 核对过：Codex 7 天合计 69,152,997，与 graph 汇总完全一致；Devin CLI 核对时比 `data.json` 多约 590 万，是生成数据之后今天新增的用量。

Agent 合并：Codex = `codex`；Claude Code = `claude`；Antigravity = `antigravity` + `antigravity-cli` + `antigravity-extension`；Devin CLI = `devin-cli`。

生成时（12-19 15:00 左右）近 7 天：Devin CLI 3.29 亿，其中缓存读取 2.92 亿；Codex 6,915 万（缓存读取 6,649 万）；Antigravity 6,825 万（6,112 万）；Claude Code 只有 7.3 万（这周基本没用，30 天是 1.02 亿）。不含费用字段。

## 三个方向

### 1 · Pulse（总览）

- 最擅长回答：这段时间一共用了多少、谁用的最多、比上一段是涨是跌。
- 结构：大数字（含环比；“今天”改为对照昨日全天）→ 命中率 / 消息 / 输出+推理三格 → 按 Agent 堆叠的柱状趋势（今天按小时，7/30 天按天）→ 下方单独一条命中率走势 → Agent 占比条和明细行（每行带命中率小进度条）→ 缓存环形图和口径说明。
- 缓存处理：默认只画新鲜 token（新输入 + 缓存写入 + 输出 + 推理），缓存读取在大数字下面单独一行说明；“含缓存读取”开关一键切回全量。命中率不和柱子共用纵轴，放在独立的小走势带里（纵轴从窗口最低值起，便于看出 88%→96% 的波动）。

### 2 · Ledger（日历账本）

- 最擅长回答：哪些天在用、连续用了多久、哪天最猛、常用的是哪些模型。
- 结构：竖向账本，每行一周、周一到周日 7 格，行尾是周合计横条。这样 12 周只占 12 行，比 GitHub 式横排更适合窄侧栏，在 320px 下格子仍有约 25px。全部模式下每格底部 3px 色条显示当天各 Agent 占比；点 Agent 标签切换成该 Agent 的单色热力图，再点一次取消。下方是连续活跃 / 峰值日 / 活跃日均三格、点选某天的明细（实色新鲜、浅色缓存读取），以及前 5 模型。
- 缓存处理：色阶按窗口内的四分位分档，不按绝对值，所以无论是否含缓存读取，格子都分得开；另有“新鲜 / 含缓存”口径切换。
- 截图里也能看出它的局限：最近 81 天天天都在用，所以格子很满，“哪天没用”的信息量不大。

### 3 · Composition（去向）

- 最擅长回答：token 花在哪种类型上（新输入、缓存、输出、推理），以及每个 Agent 背后是哪些模型。
- 结构：总量 + 全部 Agent 的类型分段条和图例 → 每个 Agent 一行（总量、相对规模细线、类型分段条、命中率、生成占新鲜、消息数）→ Agent 到模型的矩形树图（两级 squarify，每个 Agent 取前 5 个模型，其余合并为“其他”；点 Agent 行只看它的模型）。
- 缓存处理：“折叠缓存”视图把缓存读取压成固定宽度的斜线段，并加断轴记号，其余宽度按新鲜 token 的真实比例分配，这样输出、推理这些小段才看得见；“真实比例”视图可以对照真实比例。树图默认按新鲜 token 计面积，可切换为含缓存。

## 移植到 html 面板

三者的工作量相近，都不需要引入第三方代码：

- 体积：每个文件约 37–39 KB，其中内联数据约 17.5 KB，代码（CSS + JS + 标记）约 19–21 KB。真正移植时数据由 worker 提供，面板本身约 20 KB。
- 主题：删掉文件顶部标注为“宿主主题变量替身”的那一段即可。原型只读 `--orca-*` 变量，并按 `<html>` 上的 `dark` / `light` 类切换 Agent 颜色，这正是文档里 html 面板的约定。图表颜色都写在 `style` 里的 `var()` 中，主题切换时不需要重绘，`orca.on('theme')` 可以不监听。原型里模拟主题用的 `?theme=` 和 `postMessage` 代码可以删掉。
- 数据：把 `const D = __DATA__` 换成 `await orca.plugin.request(...)`，worker 返回同样的结构，由 `_build/gen-data.py` 里的逻辑改写成 TS：
  - Pulse：近 60 天每日（30 天加上一段对比）+ 今天的小时分布；
  - Ledger：近 84 天每日 + 56/84 天的模型汇总；
  - Composition：只要 today / 7d / 30d 三档的模型汇总，最省。
- worker 侧要调用的是 `tokscale graph`（每日、按 client × 模型）和 `tokscale hourly`（仅 Pulse 今天视图）。现有面板用的命令可能需要补上这两个。
- 清单：`"ui": "components"` 改为 `"ui": "html"`，`entry` 指向这份 html。

## 推荐

推荐 **Pulse** 作为默认面板。侧栏里最常问的是“今天 / 这周用了多少、谁用的、是不是在涨”，Pulse 第一屏就答完了。默认只看新鲜 token，缓存读取单独说明，开关切换，这是对缓存占比过大最直接、也最不需要解释的处理。它的数据需求也是最常规的。

建议从另外两个借一点：把 Composition 的“折叠缓存”分段条放进 Pulse 的 Agent 明细行，展开后能看出各 Agent 的类型构成；Ledger 适合以后做成第二个视图（例如面板内一个“日历”标签），不建议单独作为默认，因为每天都在用时它的信息量偏低。
