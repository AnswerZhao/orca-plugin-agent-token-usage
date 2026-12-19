export type AgentId = 'codex' | 'claude' | 'antigravity' | 'devin-cli'

export type TokscaleClientId =
  | 'codex'
  | 'claude'
  | 'antigravity'
  | 'antigravity-extension'
  | 'antigravity-cli'
  | 'devin-cli'

export type RangePreset = 'today' | 'week' | 'month' | 'all'

export type UsageRangeInput =
  | { preset: RangePreset }
  | { preset: 'custom'; since: string; until: string }

export type TokenCounts = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  total: number
  messages: number
}

export type SourceStatus = {
  exists: boolean
  paths: string[]
  detail: string
}

export type AgentSummary = {
  id: AgentId
  label: string
  tokscaleClients: readonly TokscaleClientId[]
  source: SourceStatus
  status: 'ok' | 'empty' | 'missing'
  statusText: string
  counts: TokenCounts
}

export type ModelUsageRow = {
  key: string
  agent: AgentId
  agentLabel: string
  model: string
  provider: string
  counts: TokenCounts
}

export type PeriodUsageRow = {
  key: string
  period: string
  agent: AgentId
  agentLabel: string
  counts: TokenCounts
}

export type ProjectUsageRow = {
  key: string
  agent: AgentId
  agentLabel: string
  workspaceKey: string
  workspaceLabel: string
  counts: TokenCounts
}

export type UsageSnapshot = {
  version: 1
  generatedAt: number
  tokscaleVersion: string
  tokscalePath: string
  range: {
    preset: UsageRangeInput['preset']
    label: string
    since?: string
    until?: string
  }
  agents: AgentSummary[]
  overall: TokenCounts
  clientTotals: Record<string, TokenCounts>
  models: ModelUsageRow[]
  days: PeriodUsageRow[]
  weeks: PeriodUsageRow[]
  projects: ProjectUsageRow[]
  warnings: string[]
  diagnostics: string[]
  timings: {
    graphMs?: number
    workspaceMs?: number
    totalMs: number
  }
}

export type PulseVector = [number, number, number, number, number, number]

export type PulseAgent = {
  id: AgentId
  name: string
  clients: readonly TokscaleClientId[]
  source: SourceStatus
  status: 'ok' | 'empty' | 'missing'
  statusText: string
  notes: string[]
}

export type PulseData = {
  version: 1
  generatedAt: string
  source: string
  fields: readonly ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'messages']
  tokscaleVersion: string
  tokscalePath: string
  agents: PulseAgent[]
  dates: string[]
  daily: Record<AgentId, PulseVector[]>
  hourly: Record<AgentId, PulseVector[]>
  warnings: string[]
  diagnostics: string[]
  generalNotes: string[]
  timings: {
    graphMs?: number
    hourlyMs?: number
    totalMs: number
  }
}

export const AGENTS: readonly { id: AgentId; label: string }[] = [
  { id: 'codex', label: 'Codex' },
  { id: 'claude', label: 'Claude Code' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'devin-cli', label: 'Devin CLI' }
]

export const AGENT_CLIENTS: Record<AgentId, readonly TokscaleClientId[]> = {
  codex: ['codex'],
  claude: ['claude'],
  antigravity: ['antigravity-extension', 'antigravity-cli'],
  'devin-cli': ['devin-cli']
}

export const TOKSCALE_CLIENTS: readonly TokscaleClientId[] = Object.values(AGENT_CLIENTS).flat()

export function agentForClient(client: string): AgentId | null {
  if (client.startsWith('antigravity')) return 'antigravity'
  for (const agent of AGENTS) {
    if (AGENT_CLIENTS[agent.id].includes(client as TokscaleClientId)) return agent.id
  }
  return null
}

export function emptyCounts(): TokenCounts {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, messages: 0 }
}

export function addCounts(target: TokenCounts, source: Partial<TokenCounts>): TokenCounts {
  target.input += numberOrZero(source.input)
  target.output += numberOrZero(source.output)
  target.cacheRead += numberOrZero(source.cacheRead)
  target.cacheWrite += numberOrZero(source.cacheWrite)
  target.reasoning += numberOrZero(source.reasoning)
  target.messages += numberOrZero(source.messages)
  target.total =
    target.input + target.output + target.cacheRead + target.cacheWrite + target.reasoning
  return target
}

export function cloneCounts(source: Partial<TokenCounts>): TokenCounts {
  return addCounts(emptyCounts(), source)
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function agentLabel(id: AgentId): string {
  return AGENTS.find((agent) => agent.id === id)?.label ?? id
}

export function isoWeekKey(dateText: string): string {
  const [year, month, day] = dateText.split('-').map((part) => Number(part))
  if (!year || !month || !day) return dateText
  const date = new Date(Date.UTC(year, month - 1, day))
  const dayOfWeek = (date.getUTCDay() + 6) % 7
  date.setUTCDate(date.getUTCDate() - dayOfWeek + 3)
  const firstThursday = new Date(Date.UTC(date.getUTCFullYear(), 0, 4))
  const firstDayOfWeek = (firstThursday.getUTCDay() + 6) % 7
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayOfWeek + 3)
  const week = 1 + Math.round((date.getTime() - firstThursday.getTime()) / (7 * 24 * 60 * 60 * 1000))
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

export function buildSnapshot(options: {
  graph: unknown
  workspaceModels: unknown
  range: UsageSnapshot['range']
  sources: Record<AgentId, SourceStatus>
  tokscaleVersion: string
  tokscalePath: string
  warnings: string[]
  diagnostics: string[]
  generatedAt?: number
  timings: UsageSnapshot['timings']
}): UsageSnapshot {
  const totals = new Map<AgentId, TokenCounts>()
  for (const agent of AGENTS) totals.set(agent.id, emptyCounts())
  const clientTotals = new Map<string, TokenCounts>()
  for (const client of TOKSCALE_CLIENTS) clientTotals.set(client, emptyCounts())

  const modelMap = new Map<string, ModelUsageRow>()
  const projectMap = new Map<string, ProjectUsageRow>()
  const overall = emptyCounts()
  const workspace = objectRecord(options.workspaceModels)

  for (const entryValue of arrayValue(workspace.entries)) {
    const entry = objectRecord(entryValue)
    const client = entry.client
    if (typeof client !== 'string') continue
    const agentId = agentForClient(client)
    if (!agentId) continue
    const counts = cloneCounts({
      input: numberOrZero(entry.input),
      output: numberOrZero(entry.output),
      cacheRead: numberOrZero(entry.cacheRead),
      cacheWrite: numberOrZero(entry.cacheWrite),
      reasoning: numberOrZero(entry.reasoning),
      messages: numberOrZero(entry.messageCount)
    })

    let clientTotal = clientTotals.get(client)
    if (!clientTotal) {
      clientTotal = emptyCounts()
      clientTotals.set(client, clientTotal)
    }
    addCounts(clientTotal, counts)
    addCounts(totals.get(agentId)!, counts)
    addCounts(overall, counts)

    const model = textOr(entry.model, '未知模型')
    const provider = textOr(entry.provider, '未知 provider')
    const modelKey = `${agentId}\0${model}\0${provider}`
    let modelRow = modelMap.get(modelKey)
    if (!modelRow) {
      modelRow = {
        key: modelKey,
        agent: agentId,
        agentLabel: agentLabel(agentId),
        model,
        provider,
        counts: emptyCounts()
      }
      modelMap.set(modelKey, modelRow)
    }
    addCounts(modelRow.counts, counts)

    const workspaceKey = textOr(entry.workspaceKey, '未关联工作区')
    const workspaceLabel = textOr(entry.workspaceLabel, workspaceKey)
    const projectKey = `${agentId}\0${workspaceKey}`
    let project = projectMap.get(projectKey)
    if (!project) {
      project = {
        key: projectKey,
        agent: agentId,
        agentLabel: agentLabel(agentId),
        workspaceKey,
        workspaceLabel,
        counts: emptyCounts()
      }
      projectMap.set(projectKey, project)
    }
    addCounts(project.counts, counts)
  }

  const dayMap = new Map<string, PeriodUsageRow>()
  const graph = objectRecord(options.graph)
  for (const contributionValue of arrayValue(graph.contributions)) {
    const contribution = objectRecord(contributionValue)
    const date = textOr(contribution.date, '未知日期')
    for (const rowValue of arrayValue(contribution.clients)) {
      const row = objectRecord(rowValue)
      const client = row.client
      if (typeof client !== 'string') continue
      const agentId = agentForClient(client)
      if (!agentId) continue
      const tokens = objectRecord(row.tokens)
      const counts = cloneCounts({
        input: numberOrZero(tokens.input),
        output: numberOrZero(tokens.output),
        cacheRead: numberOrZero(tokens.cacheRead),
        cacheWrite: numberOrZero(tokens.cacheWrite),
        reasoning: numberOrZero(tokens.reasoning),
        messages: numberOrZero(row.messages)
      })

      const dayKey = `${date}\0${agentId}`
      let dayRow = dayMap.get(dayKey)
      if (!dayRow) {
        dayRow = {
          key: dayKey,
          period: date,
          agent: agentId,
          agentLabel: agentLabel(agentId),
          counts: emptyCounts()
        }
        dayMap.set(dayKey, dayRow)
      }
      addCounts(dayRow.counts, counts)
    }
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
    const source = options.sources[agent.id]
    const status = !source.exists ? 'missing' : counts.total === 0 ? 'empty' : 'ok'
    const statusText = !source.exists
      ? `未找到本地数据：${source.detail}`
      : counts.total === 0
        ? '本地数据源存在，但此时间范围没有记录。'
        : source.detail
    return {
      id: agent.id,
      label: agent.label,
      tokscaleClients: AGENT_CLIENTS[agent.id],
      source,
      status,
      statusText,
      counts
    } satisfies AgentSummary
  })

  return {
    version: 1,
    generatedAt: options.generatedAt ?? Date.now(),
    tokscaleVersion: options.tokscaleVersion,
    tokscalePath: options.tokscalePath,
    range: options.range,
    agents,
    overall,
    clientTotals: Object.fromEntries(clientTotals),
    models: [...modelMap.values()].sort((a, b) => b.counts.total - a.counts.total),
    days,
    weeks,
    projects: [...projectMap.values()].sort((a, b) => b.counts.total - a.counts.total),
    warnings: options.warnings,
    diagnostics: options.diagnostics,
    timings: options.timings
  }
}

export function zeroPulseVector(): PulseVector {
  return [0, 0, 0, 0, 0, 0]
}

export function addPulseVector(target: PulseVector, source: Partial<TokenCounts>): PulseVector {
  target[0] += numberOrZero(source.input)
  target[1] += numberOrZero(source.output)
  target[2] += numberOrZero(source.cacheRead)
  target[3] += numberOrZero(source.cacheWrite)
  target[4] += numberOrZero(source.reasoning)
  target[5] += numberOrZero(source.messages)
  return target
}

export function pulseVectorTotal(vector: PulseVector): number {
  return vector[0] + vector[1] + vector[2] + vector[3] + vector[4]
}

function pulseVectors(length: number): PulseVector[] {
  return Array.from({ length }, () => zeroPulseVector())
}

function parseHourIndex(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const match = value.match(/^\d{4}-\d{2}-\d{2}[T ](\d{2}):/)
  if (!match) return null
  const hour = Number(match[1])
  return hour >= 0 && hour < 24 ? hour : null
}


export function pulseNotesFromWarnings(warnings: string[]): {
  byAgent: Record<AgentId, string[]>
  general: string[]
} {
  const byAgent: Record<AgentId, string[]> = { codex: [], claude: [], antigravity: [], 'devin-cli': [] }
  let unmapped = 0
  for (const warning of warnings) {
    const codexRollouts = warning.match(/(\d+)\s+of\s+\d+\s+inspected\s+rollout\s+files\s+contain\s+Codex\s+activity/i)
    if (codexRollouts) {
      byAgent.codex.push(`${Number(codexRollouts[1]).toLocaleString('zh-CN')} 个会话没有用量记录，未计入`)
      continue
    }
    if (/codex/i.test(warning)) byAgent.codex.push('部分会话可能没有完整计入')
    else if (/claude/i.test(warning)) byAgent.claude.push('部分会话可能没有完整计入')
    else if (/antigravity/i.test(warning)) byAgent.antigravity.push('部分会话可能没有完整计入')
    else if (/devin/i.test(warning)) byAgent['devin-cli'].push('部分会话可能没有完整计入')
    else unmapped += 1
  }
  return {
    byAgent,
    general: unmapped
      ? [`有 ${unmapped} 条来源完整性提示，部分记录可能未计入`]
      : []
  }
}

export function buildPulseData(options: {
  graph: unknown
  hourlyByAgent: Record<AgentId, unknown>
  dates: string[]
  sources: Record<AgentId, SourceStatus>
  tokscaleVersion: string
  tokscalePath: string
  warnings: string[]
  diagnostics: string[]
  generatedAt?: string
  timings: PulseData['timings']
}): PulseData {
  const dateIndex = new Map(options.dates.map((date, index) => [date, index]))
  const daily = Object.fromEntries(
    AGENTS.map((agent) => [agent.id, pulseVectors(options.dates.length)])
  ) as Record<AgentId, PulseVector[]>
  const hourly = Object.fromEntries(
    AGENTS.map((agent) => [agent.id, pulseVectors(24)])
  ) as Record<AgentId, PulseVector[]>

  const graph = objectRecord(options.graph)
  for (const contributionValue of arrayValue(graph.contributions)) {
    const contribution = objectRecord(contributionValue)
    const index = dateIndex.get(textOr(contribution.date, ''))
    if (index === undefined) continue
    for (const rowValue of arrayValue(contribution.clients)) {
      const row = objectRecord(rowValue)
      const client = row.client
      if (typeof client !== 'string') continue
      const agentId = agentForClient(client)
      if (!agentId) continue
      const tokens = objectRecord(row.tokens)
      addPulseVector(daily[agentId][index], {
        input: numberOrZero(tokens.input),
        output: numberOrZero(tokens.output),
        cacheRead: numberOrZero(tokens.cacheRead),
        cacheWrite: numberOrZero(tokens.cacheWrite),
        reasoning: numberOrZero(tokens.reasoning),
        messages: numberOrZero(row.messages)
      })
    }
  }

  for (const agent of AGENTS) {
    const hourlyReport = objectRecord(options.hourlyByAgent[agent.id])
    for (const entryValue of arrayValue(hourlyReport.entries)) {
      const entry = objectRecord(entryValue)
      const hour = parseHourIndex(entry.hour)
      if (hour === null) continue
      addPulseVector(hourly[agent.id][hour], {
        input: numberOrZero(entry.input),
        output: numberOrZero(entry.output),
        cacheRead: numberOrZero(entry.cacheRead),
        cacheWrite: numberOrZero(entry.cacheWrite),
        reasoning: numberOrZero(entry.reasoning),
        messages: numberOrZero(entry.messageCount)
      })
    }
  }

  const notes = pulseNotesFromWarnings(options.warnings)

  const agents = AGENTS.map((agent) => {
    const source = options.sources[agent.id]
    const total = daily[agent.id].reduce((sum, vector) => sum + pulseVectorTotal(vector), 0)
    const status = !source.exists ? 'missing' : total === 0 ? 'empty' : 'ok'
    const statusText = !source.exists
      ? `未找到本地数据：${source.detail}`
      : total === 0
        ? '本地数据源存在，但近 60 天没有记录。'
        : source.detail
    return {
      id: agent.id,
      name: agent.label,
      clients: AGENT_CLIENTS[agent.id],
      source,
      status,
      statusText,
      notes: notes.byAgent[agent.id]
    } satisfies PulseAgent
  })

  return {
    version: 1,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    source: `tokscale graph --since ${options.dates[0] ?? ''} --offline; tokscale hourly --today --json -c <logical-agent clients> --offline`,
    fields: ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'messages'],
    tokscaleVersion: options.tokscaleVersion,
    tokscalePath: options.tokscalePath,
    agents,
    dates: options.dates,
    daily,
    hourly,
    warnings: options.warnings,
    diagnostics: options.diagnostics,
    generalNotes: notes.general,
    timings: options.timings
  }
}
