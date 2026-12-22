import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { PanelSnapshot, PanelView } from './protocol.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  AGENT_CLIENTS,
  AGENTS,
  buildPulseData,
  buildSnapshot,
  pulseVectorTotal,
  TOKSCALE_CLIENTS,
  type AgentId,
  type PulseData,
  type SourceStatus,
  type UsageRangeInput,
  type UsageSnapshot
} from './usage.ts'

const CLIENTS = TOKSCALE_CLIENTS.join(',')
const CACHE_TTL_MS = 5 * 60 * 1000
const TOKSCALE_TIMEOUT_MS = 120_000
const PULSE_DAYS = 180

type TokscaleRun = { stdout: string; stderr: string }

function objectRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function tokscaleBinary(): string {
  if (process.env.TOKSCALE_PATH) return process.env.TOKSCALE_PATH
  const home = homedir()
  for (const candidate of [
    '/opt/homebrew/bin/tokscale',
    '/usr/local/bin/tokscale',
    join(home, '.bun', 'bin', 'tokscale'),
    join(home, '.local', 'bin', 'tokscale')
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return 'tokscale'
}

function runTokscale(args: string[], timeoutMs = TOKSCALE_TIMEOUT_MS): Promise<TokscaleRun> {
  const binary = tokscaleBinary()
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' }
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr?.trim() || error.message
          reject(new Error(`tokscale ${args.join(' ')} 失败：${detail}`))
          return
        }
        resolve({ stdout, stderr })
      }
    )
  })
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function localDateText(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

export function pulseDates(now = new Date(), days = PULSE_DAYS): string[] {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  start.setDate(start.getDate() - (days - 1))
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(start)
    date.setDate(start.getDate() + index)
    return localDateText(date)
  })
}

function normalizeRange(input?: UsageRangeInput): UsageRangeInput {
  if (!input) return { preset: 'week' }
  if (input.preset === 'custom') {
    const valid = /^\d{4}-\d{2}-\d{2}$/
    if (valid.test(input.since) && valid.test(input.until)) return input
    return { preset: 'week' }
  }
  if (['today', 'week', 'month', 'all'].includes(input.preset)) return input
  return { preset: 'week' }
}

function rangeArgs(range: UsageRangeInput): string[] {
  if (range.preset === 'today') return ['--today']
  if (range.preset === 'week') return ['--week']
  if (range.preset === 'month') return ['--month']
  if (range.preset === 'custom') return ['--since', range.since, '--until', range.until]
  return []
}

function rangeDescription(range: UsageRangeInput): UsageSnapshot['range'] {
  const labels = {
    today: '今天',
    week: '最近 7 天',
    month: '本月',
    all: '全部本地记录',
    custom: `${(range as { since?: string }).since} 至 ${(range as { until?: string }).until}`
  } as const
  const result: UsageSnapshot['range'] = { preset: range.preset, label: labels[range.preset] }
  if (range.preset === 'custom') {
    result.since = range.since
    result.until = range.until
  }
  return result
}

function parseJson(stdout: string, label: string): unknown {
  try {
    return JSON.parse(stdout)
  } catch (error) {
    throw new Error(`tokscale ${label} 没有返回可解析的 JSON：${(error as Error).message}`)
  }
}

function cleanWarnings(stderrs: string[]): string[] {
  const seen = new Set<string>()
  const warnings: string[] = []
  for (const stderr of stderrs) {
    for (const line of stderr.split(/\r?\n/)) {
      const text = line.trim()
      if (!text || seen.has(text)) continue
      if (/pricing|cost totals|unpriced/i.test(text)) continue
      seen.add(text)
      warnings.push(text)
      if (warnings.length >= 8) return warnings
    }
  }
  return warnings
}

function diagnosticsFrom(workspaceJson: unknown): string[] {
  const diagnostics = objectRecord(workspaceJson).diagnostics
  if (!Array.isArray(diagnostics)) return []
  const result: string[] = []
  for (const itemValue of diagnostics) {
    const item = objectRecord(itemValue)
    const message = typeof item.message === 'string' ? item.message : ''
    if (!message) continue
    const client = typeof item.client === 'string' ? `${item.client}: ` : ''
    const severity = typeof item.severity === 'string' ? `[${item.severity}] ` : ''
    result.push(`${severity}${client}${message}`)
    if (result.length >= 8) break
  }
  return result
}

function pathList(paths: string[]): string[] {
  return paths.filter((path) => path.length > 0)
}

function countDbFiles(dir: string): number {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.db')).length
  } catch {
    return 0
  }
}

function t3AntigravityConversationDirs(home: string): string[] {
  const providersDir = join(home, '.t3', 'userdata', 'providers', 'antigravity')
  try {
    return readdirSync(providersDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(providersDir, entry.name, 'antigravity-acp', 'conversations'))
      .filter((dir) => existsSync(dir))
  } catch {
    return []
  }
}

export function inspectSources(): Record<AgentId, SourceStatus> {
  const home = homedir()
  const codexSessions = join(home, '.codex', 'sessions')
  const codexArchived = join(home, '.codex', 'archived_sessions')
  const claudeProjects = join(home, '.claude', 'projects')
  const claudeTranscripts = join(home, '.claude', 'transcripts')
  const antigravityDir = join(home, '.gemini', 'antigravity', 'conversations')
  const antigravityCliDir = join(home, '.gemini', 'antigravity-cli', 'conversations')
  const t3ConversationDirs = t3AntigravityConversationDirs(home)
  const antigravityDbCount = countDbFiles(antigravityDir)
  const antigravityCliDbCount = countDbFiles(antigravityCliDir)
  const t3DbCount = t3ConversationDirs.reduce((sum, dir) => sum + countDbFiles(dir), 0)
  const antigravitySourceParts = [
    antigravityDbCount > 0 ? `${antigravityDbCount} 个 IDE .db` : 'IDE .db 缺失',
    antigravityCliDbCount > 0 ? `${antigravityCliDbCount} 个 CLI .db` : 'CLI .db 缺失',
    ...(t3DbCount > 0 ? [`T3 provider home 中 ${t3DbCount} 个 .db`] : [])
  ]
  const devinDb = join(home, '.local', 'share', 'devin', 'cli', 'sessions.db')
  const devinSessions = join(home, '.local', 'share', 'devin', 'cli', 'sessions')

  return {
    codex: {
      exists: existsSync(codexSessions) || existsSync(codexArchived),
      paths: pathList([codexSessions, codexArchived]),
      detail: '读取本地 sessions / archived_sessions。'
    },
    claude: {
      exists: existsSync(claudeProjects),
      paths: pathList([claudeProjects, claudeTranscripts]),
      detail: '读取本地 projects / transcripts。'
    },
    antigravity: {
      exists: antigravityDbCount + antigravityCliDbCount + t3DbCount > 0,
      paths: pathList([antigravityDir, antigravityCliDir, ...t3ConversationDirs]),
      detail: `本地数据源：${antigravitySourceParts.join('、')}；同一报告内按 responseId 去重，未使用 RPC sync。`
    },
    'devin-cli': {
      exists: existsSync(devinDb) || existsSync(devinSessions),
      paths: pathList([devinDb, devinSessions]),
      detail: '读取本地 sessions.db / sessions 日志。'
    }
  }
}

export async function collectUsage(rangeInput?: UsageRangeInput): Promise<UsageSnapshot> {
  const range = normalizeRange(rangeInput)
  const periodArgs = rangeArgs(range)
  const started = Date.now()
  const versionRun = await runTokscale(['--version'], 10_000)
  const version = versionRun.stdout.trim().replace(/^tokscale\s+/i, '') || versionRun.stdout.trim()

  const graphArgs = [
    'graph',
    '--offline',
    '--no-spinner',
    '--client',
    CLIENTS,
    ...periodArgs
  ]
  const graphStarted = Date.now()
  const graphRun = await runTokscale(graphArgs)
  const graphMs = Date.now() - graphStarted
  const graph = parseJson(graphRun.stdout, 'graph')
  const workspaceArgs = [
    'models',
    '--json',
    '--offline',
    '--no-spinner',
    '--client',
    CLIENTS,
    '--group-by',
    'workspace,model',
    '--merge-worktrees',
    ...periodArgs
  ]
  const workspaceStarted = Date.now()
  const workspaceRun = await runTokscale(workspaceArgs)
  const workspaceMs = Date.now() - workspaceStarted
  const workspace = parseJson(workspaceRun.stdout, 'models --group-by workspace,model')

  return buildSnapshot({
    graph,
    workspaceModels: workspace,
    range: rangeDescription(range),
    sources: inspectSources(),
    tokscaleVersion: version,
    tokscalePath: tokscaleBinary(),
    warnings: cleanWarnings([graphRun.stderr, workspaceRun.stderr]),
    diagnostics: diagnosticsFrom(workspace),
    timings: {
      graphMs,
      workspaceMs,
      totalMs: Date.now() - started
    }
  })
}

// Extend the comparison window only when history contains earlier records.
export function historyDates(now: Date, graph: unknown): string[] {
  const rows = objectRecord(graph).contributions
  const today = localDateText(now)
  let first = today
  for (const row of Array.isArray(rows) ? rows : []) {
    const { date, clients } = objectRecord(row)
    if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        date >= '1970-01-01' && date < first && Array.isArray(clients) && clients.length) first = date
  }
  // ISO date-only strings parse at UTC midnight, independent of local DST.
  const days = 1 + (Date.parse(today) - Date.parse(first)) / 86400000
  return pulseDates(now, Math.max(PULSE_DAYS, days))
}

export async function collectPulse(history = false): Promise<PulseData> {
  const started = Date.now()
  const now = new Date(started)
  const dates = pulseDates(now)
  const versionRun = await runTokscale(['--version'], 10_000)
  const version = versionRun.stdout.trim().replace(/^tokscale\s+/i, '') || versionRun.stdout.trim()

  const graphStarted = Date.now()
  const graphRun = await runTokscale([
    'graph',
    '--offline',
    '--no-spinner',
    '--client',
    CLIENTS,
    '--since',
    history ? '1970-01-01' : dates[0],
    '--until',
    dates[dates.length - 1]
  ])
  const graphMs = Date.now() - graphStarted
  const graph = parseJson(graphRun.stdout, 'graph')

  const hourlyStarted = Date.now()
  const hourlyEntries = await Promise.all(
    AGENTS.map(async (agent) => {
      const run = await runTokscale([
        'hourly',
        '--today',
        '--json',
        '--offline',
        '--no-spinner',
        '-c',
        AGENT_CLIENTS[agent.id].join(',')
      ])
      return [agent.id, parseJson(run.stdout, `hourly (${agent.id})`), run.stderr] as const
    })
  )
  const hourlyMs = Date.now() - hourlyStarted
  const hourlyByAgent = Object.fromEntries(
    hourlyEntries.map(([agent, report]) => [agent, report])
  ) as Record<AgentId, unknown>

  return buildPulseData({
    graph,
    hourlyByAgent,
    dates: history ? historyDates(now, graph) : dates,
    sources: inspectSources(),
    tokscaleVersion: version,
    tokscalePath: tokscaleBinary(),
    warnings: cleanWarnings([graphRun.stderr, ...hourlyEntries.map((entry) => entry[2])]),
    diagnostics: diagnosticsFrom(graph),
    timings: {
      graphMs,
      hourlyMs,
      totalMs: Date.now() - started
    }
  })
}

const cached = new Map<string, { at: number; snapshot: UsageSnapshot }>()
const pending = new Map<string, Promise<UsageSnapshot>>()
const pulseCache = new Map<boolean, { at: number; data: PulseData }>()
const pulsePending = new Map<boolean, Promise<PulseData>>()

function cacheKey(range: UsageRangeInput): string {
  return JSON.stringify(range)
}

async function usageFor(input: { range?: UsageRangeInput; refresh?: boolean }): Promise<UsageSnapshot> {
  const range = normalizeRange(input.range)
  const key = cacheKey(range)
  const now = Date.now()
  const hit = cached.get(key)
  if (!input.refresh && hit && now - hit.at < CACHE_TTL_MS) return hit.snapshot
  const existing = pending.get(key)
  if (existing) return existing

  const promise = collectUsage(range)
  pending.set(key, promise)
  try {
    const snapshot = await promise
    cached.set(key, { at: Date.now(), snapshot })
    return snapshot
  } finally {
    pending.delete(key)
  }
}

async function pulseFor({ refresh, history = false }: { refresh?: boolean; history?: boolean }): Promise<PulseData> {
  if (refresh) pulseCache.clear()
  const hit = pulseCache.get(history)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS && hit.data.dates.at(-1) === localDateText(new Date())) return hit.data
  const pending = pulsePending.get(history)
  if (pending) return pending

  const request = collectPulse(history)
  pulsePending.set(history, request)
  try {
    const data = await request
    pulseCache.set(history, { at: Date.now(), data })
    return data
  } finally {
    pulsePending.delete(history)
  }
}

function pulseWeekTotal(data: PulseData): number {
  let total = 0
  for (const agent of data.agents) {
    for (const vector of data.daily[agent.id].slice(-7)) total += pulseVectorTotal(vector)
  }
  return total
}

function compactTokens(value: number): string {
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}

async function updateStatusBar(orca: OrcaWorkerApi, data: PulseData): Promise<void> {
  await orca.host.call('statusBar.update', {
    id: 'agent-tokens',
    text: `Tokens ${compactTokens(pulseWeekTotal(data))}`,
    tone: 'accent',
    tooltip: '本机 coding agent 最近 7 天 token 总量；点击重新读取',
    visible: true
  })
}

const VIEW_KEY = 'panel-view-v1'
const snapshotKey = (history: boolean) => history ? 'pulse-history-v1' : 'pulse-recent-v1'

// Only save fields the panel renders. Exclude diagnostics, paths and source details.
export function encodePanelSnapshot(data: PulseData): string {
  const { generatedAt, dates, daily, hourly, modelSamples } = data
  const agents = data.agents.map(({ id, name, status }) => ({
    id, name, status, statusText: status === 'missing' ? '未找到本地数据。' : ''
  }))
  const json = JSON.stringify({ generatedAt, dates, daily, hourly, modelSamples, agents })
  return gzipSync(json).toString('base64')
}

function readView(value: unknown): PanelView | null {
  const v = objectRecord(value)
  if (typeof v.range !== 'string' || !['today', '7d', '30d', '90d', 'all'].includes(v.range) ||
      typeof v.cache !== 'boolean' || typeof v.model !== 'boolean' || typeof v.more !== 'boolean' ||
      typeof v.scrollY !== 'number' || !Number.isFinite(v.scrollY) ||
      !(v.expanded === null || typeof v.expanded === 'string')) return null
  return {
    range: v.range as PanelView['range'], cache: v.cache, model: v.model,
    more: v.more, expanded: v.expanded, scrollY: Math.max(0, v.scrollY)
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  // Usage is machine-wide. Workspace changes may recreate the frame or the worker.
  let view: PanelView | null = null
  const snapshots = new Map<boolean, PanelSnapshot>()
  let restored: Promise<void> | undefined

  async function restore() {
    const saved = await orca.storage.get(VIEW_KEY)
    view ??= readView(saved)
    await Promise.all([false, true].map(async history => {
      const packed = await orca.storage.get(snapshotKey(history))
      if (typeof packed !== 'string' || snapshots.has(history)) return
      const json = gunzipSync(Buffer.from(packed, 'base64'), { maxOutputLength: 16 * 1024 * 1024 })
      const data: PanelSnapshot = JSON.parse(json.toString())
      if (data.dates.at(-1) === localDateText(new Date())) snapshots.set(history, data)
    }))
  }

  async function loadPulse(input: { refresh?: boolean; history?: boolean }) {
    const history = input.history === true
    const data = await pulseFor(input)
    if (snapshots.get(history)?.generatedAt !== data.generatedAt) {
      snapshots.set(history, data)
      try {
        await orca.storage.set(snapshotKey(history), encodePanelSnapshot(data))
      } catch {
        orca.log('Could not save usage snapshot; keeping the in-memory copy.')
      }
    }
    return data
  }

  orca.panels.handle('usage.remember', async input => {
    const next = readView(input)
    if (!next) return null
    view = next
    await orca.storage.set(VIEW_KEY, next)
    return null
  })
  orca.panels.handle('usage.resume', async () => {
    restored ??= restore().catch(() => orca.log('Panel cache unavailable; reloading usage.'))
    await restored
    const full = snapshots.get(true)
    const recent = snapshots.get(false)
    const history = view?.range === 'all' || (full?.generatedAt ?? '') > (recent?.generatedAt ?? '')
    const saved = history ? full : recent
    const pulse = saved?.dates.at(-1) === localDateText(new Date()) ? saved : null
    const age = pulse ? Date.now() - Date.parse(pulse.generatedAt) : Infinity
    return { view, pulse, history, stale: !(age >= 0 && age < CACHE_TTL_MS) }
  })
  orca.panels.handle('usage.get', async (input) => usageFor(input ?? {}))
  orca.panels.handle('usage.pulse', async (input) => loadPulse(input ?? {}))

  orca.commands.register('usage.refresh', async () => {
    const data = await loadPulse({ refresh: true })
    orca.panels.post('usage.changed', { pulse: data })
    try {
      await updateStatusBar(orca, data)
    } catch (error) {
      orca.log(`statusBar.update failed: ${(error as Error).message}`)
    }
    return `已刷新：最近 7 天共 ${compactTokens(pulseWeekTotal(data))} tokens`
  })
}
