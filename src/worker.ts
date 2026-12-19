import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  buildSnapshot,
  type AgentId,
  type SourceStatus,
  type UsageRangeInput,
  type UsageSnapshot
} from './usage.ts'

const CLIENTS = 'codex,claude,antigravity-extension,antigravity-cli,devin-cli'
const CACHE_TTL_MS = 5 * 60 * 1000
const TOKSCALE_TIMEOUT_MS = 120_000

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
  const devinDb = join(home, '.local', 'share', 'devin', 'cli', 'sessions.db')
  const devinSessions = join(home, '.local', 'share', 'devin', 'cli', 'sessions')

  return {
    codex: {
      exists: existsSync(codexSessions) || existsSync(codexArchived),
      paths: pathList([codexSessions, codexArchived]),
      detail: 'tokscale client: codex；读取本地 sessions / archived_sessions。'
    },
    claude: {
      exists: existsSync(claudeProjects),
      paths: pathList([claudeProjects, claudeTranscripts]),
      detail: 'tokscale client: claude；读取本地 projects / transcripts。'
    },
    'antigravity-extension': {
      exists: antigravityDbCount > 0,
      paths: [antigravityDir],
      detail:
        antigravityDbCount > 0
          ? `tokscale client: antigravity-extension；直接读取 ${antigravityDbCount} 个本地 .db，未使用 RPC sync。`
          : 'tokscale client: antigravity-extension；未找到可读取的 .db。'
    },
    'antigravity-cli': {
      exists: antigravityCliDbCount + t3DbCount > 0,
      paths: pathList([antigravityCliDir, ...t3ConversationDirs]),
      detail:
        antigravityCliDbCount + t3DbCount > 0
          ? `tokscale client: antigravity-cli；直接读取 ${antigravityCliDbCount} 个 CLI .db${t3DbCount > 0 ? `，以及 T3 provider home 中 ${t3DbCount} 个 .db` : ''}；同一报告内按 responseId 去重。`
          : 'tokscale client: antigravity-cli；未找到可读取的 CLI .db。'
    },
    'devin-cli': {
      exists: existsSync(devinDb) || existsSync(devinSessions),
      paths: pathList([devinDb, devinSessions]),
      detail: 'tokscale client: devin-cli；读取本地 sessions.db / sessions 日志。'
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

const cached = new Map<string, { at: number; snapshot: UsageSnapshot }>()
const pending = new Map<string, Promise<UsageSnapshot>>()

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

function compactTokens(value: number): string {
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}

async function updateStatusBar(orca: OrcaWorkerApi, snapshot: UsageSnapshot): Promise<void> {
  await orca.host.call('statusBar.update', {
    id: 'agent-tokens',
    text: `Tokens ${compactTokens(snapshot.overall.total)}`,
    tone: 'accent',
    tooltip: `本机 coding agent 的${snapshot.range.label} token 总量；点击重新读取`,
    visible: true
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('usage.get', async (input) => usageFor(input ?? {}))

  orca.commands.register('usage.refresh', async () => {
    const snapshot = await usageFor({ range: { preset: 'week' }, refresh: true })
    orca.panels.post('usage.changed', { snapshot })
    try {
      await updateStatusBar(orca, snapshot)
    } catch (error) {
      orca.log(`statusBar.update failed: ${(error as Error).message}`)
    }
    return `已刷新：最近 7 天共 ${compactTokens(snapshot.overall.total)} tokens`
  })
}
