import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { collectPulse, collectUsage, pulseDates } from '../src/worker.ts'
import { agentForClient, AGENTS, TOKSCALE_CLIENTS } from '../src/usage.ts'

const keys = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']
const comparedKeys = [...keys, 'total', 'messages']

function usageText() {
  return [
    'Usage: node scripts/compare.mjs [--allow-diff] [--max-diff-ratio <ratio>] YYYY-MM-DD YYYY-MM-DD',
    '',
    'Compares the built-in native readers with tokscale models --group-by client,model.',
    '--max-diff-ratio 0.01 allows a 1% relative difference on every compared token field and message count.',
    '--preserve-xdg keeps Orca-managed terminal XDG variables instead of comparing the default home view.',
    'By default any difference exits with status 1; --allow-diff always reports and exits 0.'
  ].join('\n')
}

function parseArgs(argv) {
  const positional = []
  let allowDiff = false
  let preserveXdg = false
  let maxDiffRatio = 0
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      console.log(usageText())
      process.exit(0)
    }
    if (arg === '--allow-diff') {
      allowDiff = true
      continue
    }
    if (arg === '--preserve-xdg') {
      preserveXdg = true
      continue
    }
    if (arg === '--max-diff-ratio' || arg.startsWith('--max-diff-ratio=')) {
      const value = arg === '--max-diff-ratio' ? argv[++index] : arg.slice('--max-diff-ratio='.length)
      maxDiffRatio = Number(value)
      if (!Number.isFinite(maxDiffRatio) || maxDiffRatio < 0) {
        throw new Error('--max-diff-ratio must be a non-negative number, for example 0.01')
      }
      continue
    }
    if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`)
    positional.push(arg)
  }
  if (positional.length !== 2) throw new Error(usageText())
  const [since, until] = positional
  const valid = /^\d{4}-\d{2}-\d{2}$/
  if (!valid.test(since) || !valid.test(until) || since > until) {
    throw new Error('Expected valid ordered dates: YYYY-MM-DD YYYY-MM-DD')
  }
  return { since, until, allowDiff, preserveXdg, maxDiffRatio }
}

function findTokscaleBinary() {
  if (process.env.TOKSCALE_PATH) return process.env.TOKSCALE_PATH
  const home = homedir()
  const candidates = [
    '/opt/homebrew/bin/tokscale',
    '/usr/local/bin/tokscale',
    join(home, '.npm-global', 'bin', 'tokscale'),
    join(home, '.local', 'bin', 'tokscale'),
    join(home, '.volta', 'bin', 'tokscale'),
    join(home, '.asdf', 'shims', 'tokscale'),
    join(home, '.nvm', 'current', 'bin', 'tokscale')
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? 'tokscale'
}

function tokscaleCompareEnvironment(preserveXdg) {
  const env = { ...process.env, NO_COLOR: '1' }
  const adjustments = []
  if (!preserveXdg && process.env.ORCA_DATA_ACCOUNT_DATA_HOME) {
    let original = {}
    try {
      original = JSON.parse(process.env.ORCA_DATA_ACCOUNT_ORIGINAL_ENV || '{}')
    } catch {
      original = {}
    }
    const managed = {
      XDG_DATA_HOME: process.env.ORCA_DATA_ACCOUNT_DATA_HOME,
      XDG_STATE_HOME: process.env.ORCA_DATA_ACCOUNT_STATE_HOME
    }
    for (const [variable, managedValue] of Object.entries(managed)) {
      if (!managedValue || process.env[variable] !== managedValue) continue
      const originalValue = original[variable]
      if (typeof originalValue === 'string' && originalValue.length > 0) env[variable] = originalValue
      else delete env[variable]
      adjustments.push(`${variable}: Orca managed-data-account 值已按 Orca 记录的原始终端环境恢复，避免把 Devin 基准切到隔离账号目录`)
    }
  }
  if (preserveXdg) adjustments.push('--preserve-xdg: 保留当前进程 XDG 环境；native reader 仍按字面 home 目录读取')
  return { env, adjustments }
}

function runTokscale(binary, args, env, timeout = 10 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      { maxBuffer: 64 * 1024 * 1024, timeout, env },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr?.trim() || stdout?.trim() || error.message
          reject(new Error(`tokscale ${args.join(' ')} failed: ${detail}`))
        } else {
          resolve({ stdout, stderr })
        }
      }
    )
  })
}

function empty() {
  return { ...Object.fromEntries(keys.map((key) => [key, 0])), messages: 0 }
}

function finish(target) {
  target.total = keys.reduce((sum, key) => sum + target[key], 0)
  return target
}

function add(target, source) {
  for (const key of keys) target[key] += Number(source[key] || 0)
  target.messages += Number(source.messages ?? source.messageCount ?? 0)
  return finish(target)
}

function tokenCounts(source) {
  return add(empty(), source ?? {})
}

function pulseVectorCounts(vector) {
  return tokenCounts({
    input: vector?.[0],
    output: vector?.[1],
    cacheRead: vector?.[2],
    cacheWrite: vector?.[3],
    reasoning: vector?.[4],
    messages: vector?.[5]
  })
}

function percentDifference(diff, baseline) {
  const denominator = Math.abs(baseline)
  if (denominator === 0) return diff === 0 ? 0 : null
  return (Math.abs(diff) / denominator) * 100
}

function compareCounts(native, tokscale, maxDiffRatio) {
  const fields = {}
  const differences = []
  let withinTolerance = true
  for (const key of comparedKeys) {
    const nativeValue = Number(native[key] || 0)
    const tokscaleValue = Number(tokscale[key] || 0)
    const diff = nativeValue - tokscaleValue
    const diffPct = percentDifference(diff, tokscaleValue)
    const fieldWithinTolerance = diff === 0 || (diffPct !== null && diffPct / 100 <= maxDiffRatio)
    if (!fieldWithinTolerance) withinTolerance = false
    const detail = {
      native: nativeValue,
      tokscale: tokscaleValue,
      diff,
      absDiff: Math.abs(diff),
      diffPct,
      withinTolerance: fieldWithinTolerance
    }
    fields[key] = detail
    if (diff !== 0) differences.push({ key, ...detail })
  }
  return { fields, differences, withinTolerance }
}

function outputReasoningEquivalence(native, tokscale, maxDiffRatio) {
  const nativeValue = Number(native.output || 0) + Number(native.reasoning || 0)
  const tokscaleValue = Number(tokscale.output || 0) + Number(tokscale.reasoning || 0)
  const diff = nativeValue - tokscaleValue
  const diffPct = percentDifference(diff, tokscaleValue)
  return {
    native: nativeValue,
    tokscale: tokscaleValue,
    diff,
    absDiff: Math.abs(diff),
    diffPct,
    withinTolerance: diff === 0 || (diffPct !== null && diffPct / 100 <= maxDiffRatio)
  }
}

function withPiOutputReasoningEquivalence(row, maxDiffRatio) {
  const equivalence = outputReasoningEquivalence(row.native, row.tokscale, maxDiffRatio)
  const unexplained = row.comparison.differences.filter((difference) =>
    difference.key !== 'output' && difference.key !== 'reasoning'
  )
  return {
    ...row,
    outputReasoningEquivalence: equivalence,
    comparison: {
      ...row.comparison,
      withinTolerance: equivalence.withinTolerance && unexplained.every((difference) => difference.withinTolerance)
    }
  }
}

function unexplainedStrictDifferences(row) {
  if (row.agent !== 'pi') return row.comparison.differences
  const equivalentExactly = row.outputReasoningEquivalence?.diff === 0
  return row.comparison.differences.filter((difference) =>
    !equivalentExactly || (difference.key !== 'output' && difference.key !== 'reasoning')
  )
}

function piBenchmarkCounts(vector) {
  return tokenCounts({
    input: vector?.[0],
    output: Number(vector?.[1] || 0) + Number(vector?.[4] || 0),
    cacheRead: vector?.[2],
    cacheWrite: vector?.[3],
    reasoning: 0,
    messages: vector?.[5]
  })
}

function summarizeComparisons(rows) {
  return {
    compared: rows.length,
    differing: rows.filter((row) => row.comparison.differences.length > 0).length,
    differences: rows.flatMap((row) => row.comparison.differences.map((difference) => ({
      agent: row.agent,
      ...(row.model !== undefined ? { model: row.model } : {}),
      ...difference
    }))),
    withinTolerance: rows.every((row) => row.comparison.withinTolerance)
  }
}

function modelPair(map, agent, model) {
  const id = `${agent}\0${model}`
  if (!map.has(id)) {
    map.set(id, { agent, model, native: finish(empty()), tokscale: finish(empty()) })
  }
  return map.get(id)
}

function modelName(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '未知模型'
}

let options
try {
  options = parseArgs(process.argv.slice(2))
} catch (error) {
  console.error((error).message)
  process.exit(2)
}

const { since, until, allowDiff, preserveXdg, maxDiffRatio } = options
const binary = findTokscaleBinary()
const clients = TOKSCALE_CLIENTS.join(',')
const benchmarkEnvironment = tokscaleCompareEnvironment(preserveXdg)

const snapshot = await collectUsage({ preset: 'custom', since, until })
const wantsHistory = since < pulseDates()[0]
const pulse = await collectPulse(wantsHistory)
const versionResult = await runTokscale(binary, ['--version'], benchmarkEnvironment.env, 20000).catch(() => null)
const modelsResult = await runTokscale(binary, [
  'models',
  '--json',
  '--offline',
  '--no-spinner',
  '--client',
  clients,
  '--group-by',
  'client,model',
  '--since',
  since,
  '--until',
  until
], benchmarkEnvironment.env)
const models = JSON.parse(modelsResult.stdout)
const entries = Array.isArray(models.entries) ? models.entries : []
const piGraphResult = await runTokscale(binary, [
  'graph',
  '--offline',
  '--no-spinner',
  '--client',
  'pi',
  '--since',
  since,
  '--until',
  until
], benchmarkEnvironment.env)
const piGraph = JSON.parse(piGraphResult.stdout)

const tokscaleClientTotals = {}
for (const client of TOKSCALE_CLIENTS) tokscaleClientTotals[client] = finish(empty())
const ignoredEntries = []
for (const entry of entries) {
  if (tokscaleClientTotals[entry.client]) add(tokscaleClientTotals[entry.client], entry)
  else ignoredEntries.push({ client: entry.client, model: modelName(entry.model) })
}

const pulseFirst = pulse.dates[0]
const pulseLast = pulse.dates.at(-1)
const pulseCoversRange = Boolean(pulseLast && until <= pulseLast && (since >= pulseFirst || wantsHistory))

const nativeLogical = {}
const usageLogical = {}
const tokscaleLogical = {}
for (const agent of AGENTS) {
  nativeLogical[agent.id] = finish(empty())
  usageLogical[agent.id] = finish(empty())
  tokscaleLogical[agent.id] = finish(empty())
}

if (pulseCoversRange) {
  for (const agent of AGENTS) {
    pulse.dates.forEach((date, index) => {
      if (date < since || date > until) return
      add(nativeLogical[agent.id], pulseVectorCounts(pulse.daily[agent.id]?.[index]))
    })
  }
}
for (const agent of snapshot.agents) usageLogical[agent.id] = tokenCounts(agent.counts)

const pairs = new Map()
if (pulseCoversRange) {
  for (const row of pulse.modelSamples) {
    const date = pulse.dates[row.day]
    if (date < since || date > until) continue
    const pair = modelPair(pairs, row.agent, row.model || '未知模型')
    add(pair.native, pulseVectorCounts(row.counts))
  }
}

for (const entry of entries) {
  const agent = agentForClient(entry.client)
  if (!agent || !tokscaleLogical[agent]) continue
  add(tokscaleLogical[agent], entry)
  const pair = modelPair(pairs, agent, modelName(entry.model))
  add(pair.tokscale, entry)
}

const logicalRows = AGENTS.map((agent) => ({
  agent: agent.id,
  native: nativeLogical[agent.id],
  tokscale: tokscaleLogical[agent.id],
  comparison: compareCounts(nativeLogical[agent.id], tokscaleLogical[agent.id], maxDiffRatio)
})).map((row) => row.agent === 'pi' ? withPiOutputReasoningEquivalence(row, maxDiffRatio) : row)
const logicalSummary = summarizeComparisons(logicalRows)

const modelRows = [...pairs.values()].map((pair) => ({
  agent: pair.agent,
  model: pair.model,
  native: pair.native,
  tokscale: pair.tokscale,
  comparison: compareCounts(pair.native, pair.tokscale, maxDiffRatio)
})).map((row) => row.agent === 'pi' ? withPiOutputReasoningEquivalence(row, maxDiffRatio) : row).sort((a, b) =>
  a.agent.localeCompare(b.agent) ||
  Math.max(...Object.values(b.comparison.fields).map((field) => field.absDiff)) -
    Math.max(...Object.values(a.comparison.fields).map((field) => field.absDiff)) ||
  a.model.localeCompare(b.model)
)
const modelSummary = summarizeComparisons(modelRows)

const internalRows = AGENTS.map((agent) => ({
  agent: agent.id,
  usage: usageLogical[agent.id],
  pulse: nativeLogical[agent.id],
  comparison: compareCounts(usageLogical[agent.id], nativeLogical[agent.id], 0)
}))
const internalConsistency = {
  description: 'collectUsage(custom) 与 collectPulse 对同一日期范围的 logical agent 总量一致性检查；不参与 tokscale 容差判定。',
  differences: internalRows.flatMap((row) => row.comparison.differences.map((difference) => ({
    agent: row.agent,
    key: difference.key,
    usage: difference.native,
    pulse: difference.tokscale,
    usageMinusPulse: difference.diff,
    absDiff: difference.absDiff
  }))),
  consistent: internalRows.every((row) => row.comparison.differences.length === 0)
}

const clientReference = Object.fromEntries(TOKSCALE_CLIENTS.map((client) => [client, {
  native: tokenCounts(snapshot.clientTotals[client]),
  tokscale: tokscaleClientTotals[client]
}]))

function dateCounts(map, date) {
  if (!map.has(date)) map.set(date, finish(empty()))
  return map.get(date)
}

const piNativeByDate = new Map()
if (pulseCoversRange) {
  pulse.dates.forEach((date, index) => {
    if (date < since || date > until) return
    const counts = piBenchmarkCounts(pulse.daily.pi?.[index])
    if (counts.total !== 0 || counts.messages !== 0) add(dateCounts(piNativeByDate, date), counts)
  })
}
const piTokscaleByDate = new Map()
for (const contribution of Array.isArray(piGraph.contributions) ? piGraph.contributions : []) {
  const date = contribution.date
  if (typeof date !== 'string' || date < since || date > until) continue
  for (const row of Array.isArray(contribution.clients) ? contribution.clients : []) {
    if (row.client !== 'pi') continue
    const tokens = row.tokens ?? {}
    add(dateCounts(piTokscaleByDate, date), {
      input: tokens.input,
      output: Number(tokens.output || 0) + Number(tokens.reasoning || 0),
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      reasoning: 0,
      messages: row.messages
    })
  }
}
const piDailyDates = [...new Set([...piNativeByDate.keys(), ...piTokscaleByDate.keys()])].sort()
const piDailyRows = piDailyDates.map((date) => {
  const native = piNativeByDate.get(date) ?? finish(empty())
  const tokscale = piTokscaleByDate.get(date) ?? finish(empty())
  return { date, native, tokscale, comparison: compareCounts(native, tokscale, 0) }
})
const piDailyDifferences = piDailyRows.filter((row) => row.comparison.differences.length > 0)

function piReasoningSplitRow(row) {
  return {
    ...(row.model !== undefined ? { model: row.model } : {}),
    nativeOutput: row.native.output,
    nativeReasoning: row.native.reasoning,
    nativeOutputPlusReasoning: row.native.output + row.native.reasoning,
    tokscaleOutput: row.tokscale.output,
    tokscaleReasoning: row.tokscale.reasoning,
    equivalence: row.outputReasoningEquivalence,
    rawOutputReasoningDifferences: row.comparison.differences.filter((difference) =>
      difference.key === 'output' || difference.key === 'reasoning'
    )
  }
}
const piLogicalRow = logicalRows.find((row) => row.agent === 'pi')
const piReasoningSplit = {
  description: 'Pi 原生 reader 按插件契约把 reasoning 从 output 拆出；tokscale 4.25.0 的 pi 把 reasoning 留在 output 且 reasoning 为 0。主对账保留 output/reasoning 原始差异，同时在容差判定中使用 native.output + native.reasoning 与 tokscale.output + tokscale.reasoning 的等价口径。',
  logical: piLogicalRow ? piReasoningSplitRow(piLogicalRow) : null,
  models: modelRows.filter((row) => row.agent === 'pi').map(piReasoningSplitRow)
}
const piDailyAttribution = {
  description: 'Pi 逐日归属检查：原生 reader 按任务要求优先 entry.timestamp，tokscale 4.25.0 使用 message.timestamp；为隔离日期归属差异，output 按 output + reasoning 的 tokscale 等价口径比较。此块只记录差异，不参与退出码。',
  comparedDates: piDailyRows.length,
  differingDates: piDailyDifferences.length,
  rowsWithDifferences: piDailyDifferences
}

const strictEqual = pulseCoversRange &&
  logicalSummary.differences.length === 0 &&
  modelSummary.differences.length === 0
const semanticStrictEqual = pulseCoversRange &&
  logicalRows.every((row) => unexplainedStrictDifferences(row).length === 0) &&
  modelRows.every((row) => unexplainedStrictDifferences(row).length === 0)
const withinTolerance = pulseCoversRange && logicalSummary.withinTolerance && modelSummary.withinTolerance
const success = allowDiff || withinTolerance
const stderrLines = modelsResult.stderr.trim().split(/\r?\n/).filter(Boolean)
const piGraphStderrLines = piGraphResult.stderr.trim().split(/\r?\n/).filter(Boolean)

console.log(JSON.stringify({
  range: { since, until },
  result: {
    strictEqual,
    semanticStrictEqual,
    withinTolerance,
    allowDiff,
    exitCode: success ? 0 : 1,
    maxDiffRatio,
    toleranceMeaning: '对每个 logical agent 和每个精确匹配的 (agent, model)，五项 token、total 与 messages 均要求 abs(native-tokscale)/tokscale <= maxDiffRatio；tokscale 为 0 且 native 非 0 时不满足任何有限容差。Pi 的 output/reasoning 原始差异仍报告，但容差判定使用 output + reasoning 等价口径。'
  },
  benchmark: {
    binary,
    version: versionResult?.stdout.trim() || null,
    command: `tokscale models --json --offline --no-spinner --client ${clients} --group-by client,model --since ${since} --until ${until}`,
    piGraphCommand: `tokscale graph --offline --no-spinner --client pi --since ${since} --until ${until}`,
    environmentAdjustments: benchmarkEnvironment.adjustments,
    processingTimeMs: models.processingTimeMs,
    undatedTokens: models.undatedTokens ?? null,
    stderr: [...new Set([...stderrLines, ...piGraphStderrLines])]
  },
  native: {
    source: pulse.source,
    scanCoverage: {
      collectPulseHistoryRequested: wantsHistory,
      pulseFirstDate: pulseFirst,
      pulseLastDate: pulseLast,
      coversRequestedRange: pulseCoversRange
    },
    timings: {
      usage: snapshot.timings,
      pulse: pulse.timings
    },
    warnings: [...new Set([...snapshot.warnings, ...pulse.warnings])],
    diagnostics: [...new Set([...snapshot.diagnostics, ...pulse.diagnostics])]
  },
  logicalAgents: {
    description: '主对账：按逻辑 agent 汇总；Antigravity IDE、CLI 与 provider 副本合并为 antigravity。native 数字来自 collectPulse。',
    comparedAgents: logicalSummary.compared,
    differingAgents: logicalSummary.differing,
    differences: logicalSummary.differences,
    rows: logicalRows
  },
  agentModels: {
    description: '按精确 (agent, model) 分组比较五项 token、total 与 messages；模型名不做规范化或模糊匹配。Pi 的 output/reasoning 使用 output + reasoning 等价口径判定。',
    comparedPairs: modelSummary.compared,
    differingPairs: modelSummary.differing,
    differences: modelSummary.differences,
    rowsWithDifferences: modelRows.filter((row) => row.comparison.differences.length > 0)
  },
  piReasoningSplit,
  piDailyAttribution,
  internalConsistency,
  clientTotalsReference: {
    note: '仅供参考，不作为主对账口径：原生读取器将 Antigravity 统一归入 antigravity-cli，因此 antigravity-extension 恒为 0；tokscale 仍按实际 client 分项。',
    clients: clientReference,
    ignoredEntries
  }
}, null, 2))
process.exit(success ? 0 : 1)
