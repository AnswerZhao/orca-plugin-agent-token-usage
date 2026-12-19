export type AgentId =
  | 'codex'
  | 'claude'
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
  tokscaleClient: AgentId
  source: SourceStatus
  status: 'ok' | 'empty' | 'missing'
  statusText: string
  counts: TokenCounts
}

export type ModelUsageRow = {
  key: string
  client: AgentId
  clientLabel: string
  model: string
  provider: string
  counts: TokenCounts
}

export type PeriodUsageRow = {
  key: string
  period: string
  client: AgentId
  clientLabel: string
  counts: TokenCounts
}

export type ProjectUsageRow = {
  key: string
  client: AgentId
  clientLabel: string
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

export const AGENTS: readonly { id: AgentId; label: string }[] = [
  { id: 'codex', label: 'Codex' },
  { id: 'claude', label: 'Claude Code' },
  { id: 'antigravity-extension', label: 'Antigravity IDE' },
  { id: 'antigravity-cli', label: 'Antigravity CLI' },
  { id: 'devin-cli', label: 'Devin CLI' }
]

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

function isAgentId(value: unknown): value is AgentId {
  return AGENTS.some((agent) => agent.id === value)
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

  const modelMap = new Map<string, ModelUsageRow>()
  const projectMap = new Map<string, ProjectUsageRow>()
  const overall = emptyCounts()
  const workspace = objectRecord(options.workspaceModels)

  for (const entryValue of arrayValue(workspace.entries)) {
    const entry = objectRecord(entryValue)
    const client = entry.client
    if (!isAgentId(client)) continue
    const counts = cloneCounts({
      input: numberOrZero(entry.input),
      output: numberOrZero(entry.output),
      cacheRead: numberOrZero(entry.cacheRead),
      cacheWrite: numberOrZero(entry.cacheWrite),
      reasoning: numberOrZero(entry.reasoning),
      messages: numberOrZero(entry.messageCount)
    })

    addCounts(totals.get(client)!, counts)
    addCounts(overall, counts)

    const model = textOr(entry.model, '未知模型')
    const provider = textOr(entry.provider, '未知 provider')
    const modelKey = `${client}\0${model}\0${provider}`
    let modelRow = modelMap.get(modelKey)
    if (!modelRow) {
      modelRow = {
        key: modelKey,
        client,
        clientLabel: agentLabel(client),
        model,
        provider,
        counts: emptyCounts()
      }
      modelMap.set(modelKey, modelRow)
    }
    addCounts(modelRow.counts, counts)

    const workspaceKey = textOr(entry.workspaceKey, '未关联工作区')
    const workspaceLabel = textOr(entry.workspaceLabel, workspaceKey)
    const projectKey = `${client}\0${workspaceKey}`
    let project = projectMap.get(projectKey)
    if (!project) {
      project = {
        key: projectKey,
        client,
        clientLabel: agentLabel(client),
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
      if (!isAgentId(client)) continue
      const tokens = objectRecord(row.tokens)
      const counts = cloneCounts({
        input: numberOrZero(tokens.input),
        output: numberOrZero(tokens.output),
        cacheRead: numberOrZero(tokens.cacheRead),
        cacheWrite: numberOrZero(tokens.cacheWrite),
        reasoning: numberOrZero(tokens.reasoning),
        messages: numberOrZero(row.messages)
      })

      const dayKey = `${date}\0${client}`
      let dayRow = dayMap.get(dayKey)
      if (!dayRow) {
        dayRow = {
          key: dayKey,
          period: date,
          client,
          clientLabel: agentLabel(client),
          counts: emptyCounts()
        }
        dayMap.set(dayKey, dayRow)
      }
      addCounts(dayRow.counts, counts)
    }
  }

  const days = [...dayMap.values()].sort((a, b) =>
    a.period === b.period ? a.client.localeCompare(b.client) : b.period.localeCompare(a.period)
  )

  const weekMap = new Map<string, PeriodUsageRow>()
  for (const day of days) {
    const week = isoWeekKey(day.period)
    const key = `${week}\0${day.client}`
    let row = weekMap.get(key)
    if (!row) {
      row = {
        key,
        period: week,
        client: day.client,
        clientLabel: day.clientLabel,
        counts: emptyCounts()
      }
      weekMap.set(key, row)
    }
    addCounts(row.counts, day.counts)
  }
  const weeks = [...weekMap.values()].sort((a, b) =>
    a.period === b.period ? a.client.localeCompare(b.client) : b.period.localeCompare(a.period)
  )

  const agents = AGENTS.map((agent) => {
    const counts = totals.get(agent.id) ?? emptyCounts()
    const source = options.sources[agent.id]
    const status = !source.exists ? 'missing' : counts.total === 0 ? 'empty' : 'ok'
    const statusText = !source.exists
      ? `未找到本地数据：${source.detail}`
      : counts.total === 0
        ? '本地数据源存在，但此时间范围没有 tokscale 已记录的 token。'
        : source.detail
    return {
      id: agent.id,
      label: agent.label,
      tokscaleClient: agent.id,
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
    models: [...modelMap.values()].sort((a, b) => b.counts.total - a.counts.total),
    days,
    weeks,
    projects: [...projectMap.values()].sort((a, b) => b.counts.total - a.counts.total),
    warnings: options.warnings,
    diagnostics: options.diagnostics,
    timings: options.timings
  }
}
