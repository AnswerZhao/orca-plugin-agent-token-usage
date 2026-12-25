import type { Agent, Diagnostics, Usage } from './types.ts'
import {
  addCounts,
  addPulseVector,
  AGENT_CLIENTS,
  AGENTS,
  cloneCounts,
  emptyCounts,
  isoWeekKey,
  pulseVectorTotal,
  TOKSCALE_CLIENTS,
  zeroPulseVector,
  type AgentId,
  type ModelSample,
  type ModelUsageRow,
  type PeriodUsageRow,
  type ProjectUsageRow,
  type PulseData,
  type SourceStatus,
  type TokscaleClientId,
  type TokenCounts,
  type UsageSnapshot
} from '../usage.ts'

const UNKNOWN_MODEL = '未知模型'
const UNKNOWN_PROVIDER = '未知 provider'
const UNKNOWN_WORKSPACE = '未关联工作区'

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function localDateKey(ms: number): string {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function agentLabel(id: AgentId): string {
  return AGENTS.find((agent) => agent.id === id)?.label ?? id
}

type DiagnosticKind = 'warning' | 'diagnostic'
const DIAGNOSTIC_TEXT: readonly [string, DiagnosticKind, (count: number) => string][] = [
  ['unreadable', 'warning', (count) => `无法读取 ${count} 个本地数据文件或目录，统计可能不完整。`],
  ['unreadableFiles', 'warning', (count) => `无法读取 ${count} 个本地数据文件，统计可能不完整。`],
  ['unreadableDirectories', 'warning', (count) => `无法读取 ${count} 个本地数据目录，统计可能不完整。`],
  ['oversize', 'warning', (count) => `${count} 个文件超过安全大小上限，已跳过。`],
  ['unsafeSnapshots', 'warning', (count) => `${count} 个数据库快照在读取期间不安全或发生变化，已跳过。`],
  ['noUsage', 'diagnostic', (count) => `${count} 条记录没有可统计的 token 用量。`],
  ['malformed', 'diagnostic', (count) => `${count} 条记录无法解析，已跳过。`],
  ['malformedGenerations', 'diagnostic', (count) => `${count} 条 generation 数据无法解析，已跳过。`],
  ['malformedSteps', 'diagnostic', (count) => `${count} 条 step 数据无法解析，已跳过。`],
  ['malformedSessionTime', 'diagnostic', (count) => `${count} 个会话时间无法解析，已使用回退时间。`],
  ['malformedGenerationTime', 'diagnostic', (count) => `${count} 个 generation 时间无法解析，已使用回退时间。`],
  ['invalid', 'diagnostic', (count) => `${count} 行数据无效，已跳过。`],
  ['unresolvedModels', 'diagnostic', (count) => `${count} 条记录无法确认模型，已归入未知模型。`],
  ['missingModel', 'diagnostic', (count) => `${count} 条记录缺少模型信息，未计入统计。`]
]

export function formatReaderDiagnostics(
  diagnostics: Record<Agent, Diagnostics>
): { warnings: string[]; diagnostics: string[] } {
  const warnings: string[] = []
  const details: string[] = []
  for (const agent of AGENTS) {
    const counters = diagnostics[agent.id]
    for (const [key, kind, message] of DIAGNOSTIC_TEXT) {
      const count = counters[key]
      if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) continue
      const text = key === 'noUsage' && agent.id === 'codex'
        ? `${count} 个会话没有用量记录，未计入。`
        : message(count)
      const line = `${agent.label}：${text}`
      if (kind === 'warning') warnings.push(line)
      else details.push(line)
    }
  }
  return { warnings, diagnostics: details }
}

function pulseDatesOrToday(dates: string[]): string[] {
  return dates.length > 0 ? [...dates] : [localDateKey(Date.now())]
}

function pulseVectors(length: number) {
  return Array.from({ length }, () => zeroPulseVector())
}

function modelName(row: Usage): string {
  return row.model.trim() || UNKNOWN_MODEL
}

function pulseStatus(
  agentId: AgentId,
  source: SourceStatus,
  total: number
): { status: 'ok' | 'empty' | 'missing'; statusText: string } {
  if (!source.exists) {
    return { status: 'missing', statusText: `未找到本地数据：${source.detail}` }
  }
  if (total === 0) {
    return { status: 'empty', statusText: '本地数据源存在，但查询范围内没有记录。' }
  }
  return { status: 'ok', statusText: source.detail }
}

export function buildNativePulse(input: {
  rows: Usage[]
  diagnostics: Record<Agent, Diagnostics>
  dates: string[]
  sources: Record<AgentId, SourceStatus>
  generatedAt?: string
  timings: PulseData['timings']
  today?: string
}): PulseData {
  const dates = pulseDatesOrToday(input.dates)
  const dateIndex = new Map(dates.map((date, index) => [date, index]))
  const today = input.today ?? dates.at(-1) ?? localDateKey(Date.now())
  const daily = Object.fromEntries(
    AGENTS.map((agent) => [agent.id, pulseVectors(dates.length)])
  ) as Record<AgentId, ReturnType<typeof pulseVectors>>
  const hourly = Object.fromEntries(
    AGENTS.map((agent) => [agent.id, pulseVectors(24)])
  ) as Record<AgentId, ReturnType<typeof pulseVectors>>
  const sampleMap = new Map<string, ModelSample>()

  for (const row of input.rows) {
    if (!Number.isFinite(row.time)) continue
    const day = localDateKey(row.time)
    const index = dateIndex.get(day)
    if (index !== undefined) {
      addPulseVector(daily[row.agent][index], row)
      const model = modelName(row)
      const key = `${index}\0${row.agent}\0${model}`
      let sample = sampleMap.get(key)
      if (!sample) {
        sample = { day: index, agent: row.agent, model, counts: zeroPulseVector() }
        sampleMap.set(key, sample)
      }
      addPulseVector(sample.counts, row)
    }

    if (day === today) {
      const hour = new Date(row.time).getHours()
      if (hour >= 0 && hour < 24) addPulseVector(hourly[row.agent][hour], row)
    }
  }

  const modelSamples = [...sampleMap.values()].sort((a, b) =>
    a.day - b.day || a.agent.localeCompare(b.agent) || a.model.localeCompare(b.model)
  )
  const agents = AGENTS.map((agent) => {
    const total = daily[agent.id].reduce((sum, vector) => sum + pulseVectorTotal(vector), 0)
    const state = pulseStatus(agent.id, input.sources[agent.id], total)
    return {
      id: agent.id,
      name: agent.label,
      clients: AGENT_CLIENTS[agent.id],
      source: input.sources[agent.id],
      status: state.status,
      statusText: state.statusText
    }
  })
  const messages = formatReaderDiagnostics(input.diagnostics)

  return {
    version: 1,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    source: 'native local readers (codex, claude, antigravity, devin-cli, pi)',
    fields: ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'messages'],
    tokscaleVersion: 'native-1',
    tokscalePath: 'built-in',
    agents,
    dates,
    modelSamples,
    daily,
    hourly,
    warnings: messages.warnings,
    diagnostics: messages.diagnostics,
    timings: input.timings
  }
}

function snapshotStatus(
  source: SourceStatus,
  total: number
): { status: 'ok' | 'empty' | 'missing'; statusText: string } {
  if (!source.exists) {
    return { status: 'missing', statusText: `未找到本地数据：${source.detail}` }
  }
  if (total === 0) {
    return { status: 'empty', statusText: '本地数据源存在，但此时间范围没有记录。' }
  }
  return { status: 'ok', statusText: source.detail }
}

function clientForAgent(agent: AgentId): TokscaleClientId {
  if (agent === 'antigravity') return 'antigravity-cli'
  return agent
}

export function buildNativeSnapshot(input: {
  rows: Usage[]
  diagnostics: Record<Agent, Diagnostics>
  range: UsageSnapshot['range']
  since?: string
  until?: string
  sources: Record<AgentId, SourceStatus>
  generatedAt?: number
  timings: UsageSnapshot['timings']
}): UsageSnapshot {
  const totals = new Map<AgentId, TokenCounts>()
  for (const agent of AGENTS) totals.set(agent.id, emptyCounts())
  const clientTotals = new Map<string, TokenCounts>()
  for (const client of TOKSCALE_CLIENTS) clientTotals.set(client, emptyCounts())
  const modelMap = new Map<string, ModelUsageRow>()
  const dayMap = new Map<string, PeriodUsageRow>()
  const projectMap = new Map<string, ProjectUsageRow>()
  const overall = emptyCounts()

  for (const row of input.rows) {
    if (!Number.isFinite(row.time)) continue
    const day = localDateKey(row.time)
    if (input.since && day < input.since) continue
    if (input.until && day > input.until) continue

    const counts = cloneCounts(row)
    addCounts(totals.get(row.agent)!, counts)
    addCounts(overall, counts)
    const client = clientForAgent(row.agent)
    let clientTotal = clientTotals.get(client)
    if (!clientTotal) {
      clientTotal = emptyCounts()
      clientTotals.set(client, clientTotal)
    }
    addCounts(clientTotal, counts)

    const model = modelName(row)
    const modelKey = `${row.agent}\0${model}\0${UNKNOWN_PROVIDER}`
    let modelRow = modelMap.get(modelKey)
    if (!modelRow) {
      modelRow = {
        key: modelKey,
        agent: row.agent,
        agentLabel: agentLabel(row.agent),
        model,
        provider: UNKNOWN_PROVIDER,
        counts: emptyCounts()
      }
      modelMap.set(modelKey, modelRow)
    }
    addCounts(modelRow.counts, counts)

    const dayKey = `${day}\0${row.agent}`
    let dayRow = dayMap.get(dayKey)
    if (!dayRow) {
      dayRow = {
        key: dayKey,
        period: day,
        agent: row.agent,
        agentLabel: agentLabel(row.agent),
        counts: emptyCounts()
      }
      dayMap.set(dayKey, dayRow)
    }
    addCounts(dayRow.counts, counts)

    const workspaceKey = row.workspace || UNKNOWN_WORKSPACE
    const projectKey = `${row.agent}\0${workspaceKey}`
    let project = projectMap.get(projectKey)
    if (!project) {
      project = {
        key: projectKey,
        agent: row.agent,
        agentLabel: agentLabel(row.agent),
        workspaceKey,
        workspaceLabel: workspaceKey,
        counts: emptyCounts()
      }
      projectMap.set(projectKey, project)
    }
    addCounts(project.counts, counts)
  }

  const days = [...dayMap.values()].sort((a, b) =>
    a.period === b.period ? a.agent.localeCompare(b.agent) : b.period.localeCompare(a.period)
  )
  const weekMap = new Map<string, PeriodUsageRow>()
  for (const day of days) {
    const week = isoWeekKey(day.period)
    const key = `${week}\0${day.agent}`
    let row = weekMap.get(key)
    if (!row) {
      row = {
        key,
        period: week,
        agent: day.agent,
        agentLabel: day.agentLabel,
        counts: emptyCounts()
      }
      weekMap.set(key, row)
    }
    addCounts(row.counts, day.counts)
  }
  const weeks = [...weekMap.values()].sort((a, b) =>
    a.period === b.period ? a.agent.localeCompare(b.agent) : b.period.localeCompare(a.period)
  )

  const agents = AGENTS.map((agent) => {
    const counts = totals.get(agent.id) ?? emptyCounts()
    const source = input.sources[agent.id]
    const state = snapshotStatus(source, counts.total)
    return {
      id: agent.id,
      label: agent.label,
      tokscaleClients: AGENT_CLIENTS[agent.id],
      source,
      status: state.status,
      statusText: state.statusText,
      counts
    }
  })
  const messages = formatReaderDiagnostics(input.diagnostics)

  return {
    version: 1,
    generatedAt: input.generatedAt ?? Date.now(),
    tokscaleVersion: 'native-1',
    tokscalePath: 'built-in',
    range: input.range,
    agents,
    overall,
    clientTotals: Object.fromEntries(clientTotals),
    models: [...modelMap.values()].sort((a, b) => b.counts.total - a.counts.total),
    days,
    weeks,
    projects: [...projectMap.values()].sort((a, b) => b.counts.total - a.counts.total),
    warnings: messages.warnings,
    diagnostics: messages.diagnostics,
    timings: input.timings
  }
}
