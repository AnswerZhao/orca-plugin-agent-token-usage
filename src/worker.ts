import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { PanelSnapshot, PanelView } from './protocol.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  AGENTS,
  pulseVectorTotal,
  type AgentId,
  type PulseData,
  type SourceStatus,
  type UsageRangeInput,
  type UsageSnapshot
} from './usage.ts'
import { buildNativePulse, buildNativeSnapshot, localDateKey } from './readers/aggregate.ts'
import {
  createCacheBundle,
  deserializeCacheBundle,
  type ReaderCacheBundle
} from './readers/cache.ts'
import type { CacheStats, Diagnostics, Reader, Usage } from './readers/types.ts'

const CACHE_TTL_MS = 5 * 60 * 1000
const PULSE_DAYS = 180
const READER_CACHE_KEY = 'reader-cache-v1'
const READER_CACHE_META_KEY = 'reader-cache-v1:meta'
const READER_CACHE_CHUNK_PREFIX = 'reader-cache-v1:chunk:'
const READER_CACHE_CHUNK_BYTES = 220_000

type ReaderCacheMeta = { version: 1; chunks: number; bytes: number }

type CollectOptions = { home?: string; cache?: ReaderCacheBundle }
type ReadersModule = typeof import('./readers/index.ts')
type NativeRead = {
  rows: Usage[]
  diagnostics: Record<AgentId, Diagnostics>
  sources: Record<AgentId, SourceStatus>
  cacheStats: CacheStats
  scanMs: number
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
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

function localDayStart(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate())
}

function shiftLocalDate(now: Date, days: number): string {
  const date = localDayStart(now)
  date.setDate(date.getDate() + days)
  return localDateText(date)
}

function rangeBounds(range: UsageRangeInput, now = new Date()): { since?: string; until?: string } {
  const today = localDateText(now)
  if (range.preset === 'today') return { since: today, until: today }
  if (range.preset === 'week') return { since: shiftLocalDate(now, -6), until: today }
  if (range.preset === 'month') {
    return { since: localDateText(new Date(now.getFullYear(), now.getMonth(), 1)), until: today }
  }
  if (range.preset === 'custom') return { since: range.since, until: range.until }
  return {}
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

export function inspectSources(home = homedir()): Record<AgentId, SourceStatus> {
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
  const piSessions = join(home, '.pi', 'agent', 'sessions')

  return {
    codex: {
      exists: existsSync(codexSessions) || existsSync(codexArchived),
      paths: pathList([codexSessions, codexArchived]),
      detail: '读取本地 sessions / archived_sessions。'
    },
    claude: {
      exists: existsSync(claudeProjects) || existsSync(claudeTranscripts),
      paths: pathList([claudeProjects, claudeTranscripts]),
      detail: '读取本地 projects / transcripts。'
    },
    antigravity: {
      exists: antigravityDbCount + antigravityCliDbCount + t3DbCount > 0,
      paths: pathList([antigravityDir, antigravityCliDir, ...t3ConversationDirs]),
      detail: `本地数据源：${antigravitySourceParts.join('、')}；同一报告内按 responseId 去重。`
    },
    'devin-cli': {
      exists: existsSync(devinDb) || existsSync(devinSessions),
      paths: pathList([devinDb, devinSessions]),
      detail: '读取本地 sessions.db / sessions 日志。'
    },
    pi: {
      exists: existsSync(piSessions),
      paths: pathList([piSessions]),
      detail: '读取本地 agent sessions JSONL。'
    }
  }
}

let sharedReaderCache: ReaderCacheBundle | undefined
let readerCacheRestore: Promise<ReaderCacheBundle> | undefined
let readerCacheStorage: OrcaWorkerApi['storage'] | undefined
let readerCacheLog: ((message: string) => void) | undefined

function configureReaderCache(storage: OrcaWorkerApi['storage'], log: (message: string) => void): void {
  readerCacheStorage = storage
  readerCacheLog = log
  sharedReaderCache = createCacheBundle()
  readerCacheRestore = undefined
}

function readerCacheChunkKey(index: number): string {
  return `${READER_CACHE_CHUNK_PREFIX}${index}`
}

function readReaderCacheMeta(value: unknown): ReaderCacheMeta | null {
  const meta = objectRecord(value)
  if (meta.version !== 1 ||
      typeof meta.chunks !== 'number' || !Number.isSafeInteger(meta.chunks) || meta.chunks < 1 ||
      typeof meta.bytes !== 'number' || !Number.isSafeInteger(meta.bytes) || meta.bytes < 1) return null
  return { version: 1, chunks: meta.chunks, bytes: meta.bytes }
}

function splitReaderCache(packed: string): string[] {
  const chunks: string[] = []
  for (let offset = 0; offset < packed.length; offset += READER_CACHE_CHUNK_BYTES) {
    chunks.push(packed.slice(offset, offset + READER_CACHE_CHUNK_BYTES))
  }
  return chunks
}

function unpackReaderCache(packed: unknown): ReaderCacheBundle {
  const restored = deserializeCacheBundle(packed)
  if (!restored.restored) {
    readerCacheLog?.('本地用量增量缓存已损坏或版本不匹配，已降级为冷扫描。')
  }
  return restored.bundle
}

async function restoreReaderCache(): Promise<ReaderCacheBundle> {
  if (readerCacheRestore) return readerCacheRestore
  readerCacheRestore = (async () => {
    let bundle = sharedReaderCache ?? createCacheBundle()
    if (readerCacheStorage) {
      try {
        const meta = readReaderCacheMeta(await readerCacheStorage.get(READER_CACHE_META_KEY))
        if (meta) {
          const parts: string[] = []
          let complete = true
          for (let index = 0; index < meta.chunks; index++) {
            const part = await readerCacheStorage.get(readerCacheChunkKey(index))
            if (typeof part !== 'string') {
              complete = false
              break
            }
            parts.push(part)
          }
          const packed = parts.join('')
          if (!complete || packed.length !== meta.bytes) {
            readerCacheLog?.('本地用量增量缓存分片缺失或长度不匹配，已降级为冷扫描。')
            bundle = createCacheBundle()
          } else {
            bundle = unpackReaderCache(packed)
          }
        } else {
          const packed = await readerCacheStorage.get(READER_CACHE_KEY)
          if (packed !== null && packed !== undefined) bundle = unpackReaderCache(packed)
        }
      } catch (error) {
        readerCacheLog?.(`无法读取本地用量增量缓存：${(error as Error).message}；已降级为冷扫描。`)
      }
    }
    sharedReaderCache = bundle
    return bundle
  })()
  return readerCacheRestore
}

async function removeOldReaderCacheKey(key: string): Promise<void> {
  if (!readerCacheStorage) return
  try {
    await readerCacheStorage.delete(key)
  } catch (error) {
    readerCacheLog?.(`无法清理本地用量增量缓存旧数据 ${key}：${(error as Error).message}；不影响本次读取。`)
  }
}

async function persistReaderCache(bundle: ReaderCacheBundle): Promise<void> {
  if (!readerCacheStorage) return
  const packed = bundle.serialize()
  const chunks = splitReaderCache(packed)
  try {
    let existingChunkKeys: string[] = []
    try {
      existingChunkKeys = (await readerCacheStorage.keys()).filter((key) => key.startsWith(READER_CACHE_CHUNK_PREFIX))
    } catch {
      existingChunkKeys = []
    }

    for (const [index, chunk] of chunks.entries()) {
      await readerCacheStorage.set(readerCacheChunkKey(index), chunk)
    }
    await readerCacheStorage.set(READER_CACHE_META_KEY, {
      version: 1,
      chunks: chunks.length,
      bytes: packed.length
    })

    for (const key of existingChunkKeys) {
      const index = Number(key.slice(READER_CACHE_CHUNK_PREFIX.length))
      if (Number.isSafeInteger(index) && index >= chunks.length) await removeOldReaderCacheKey(key)
    }
    await removeOldReaderCacheKey(READER_CACHE_KEY)
  } catch (error) {
    readerCacheLog?.(
      `无法保存本地用量增量缓存：${(error as Error).message}（总字节 ${packed.length}，分片 ${chunks.length}）；继续使用内存缓存。`
    )
  }
}

async function assertNativeRuntime(): Promise<void> {
  const missing: string[] = []
  try {
    const zlib = await import('node:zlib')
    if (typeof zlib.createZstdDecompress !== 'function') missing.push('zlib.createZstdDecompress（zstd 解压）')
  } catch {
    missing.push('zlib.createZstdDecompress（zstd 解压）')
  }
  try {
    await import('node:sqlite')
  } catch {
    missing.push('node:sqlite（SQLite 读取）')
  }
  if (missing.length > 0) {
    throw new Error(
      `当前宿主 Node.js ${process.version} 不支持本地用量读取所需的 ${missing.join('、')}；请使用带有更新 Node.js 运行时的 Orca。`
    )
  }
}

async function loadNativeReaders(): Promise<ReadersModule> {
  await assertNativeRuntime()
  try {
    return await import('./readers/index.ts')
  } catch (error) {
    throw new Error(`无法加载内置本地用量读取器（当前 Node.js ${process.version}）：${(error as Error).message}`)
  }
}

let nativeScanQueue: Promise<void> = Promise.resolve()

async function readNativeUsageUncached(options?: CollectOptions): Promise<NativeRead> {
  const scanStarted = Date.now()
  const home = options?.home ?? homedir()
  const cache = options?.cache ?? await restoreReaderCache()
  const module = await loadNativeReaders()
  const readers: Record<AgentId, Reader> = {
    codex: module.readCodex,
    claude: module.readClaude,
    antigravity: module.readAntigravity,
    'devin-cli': module.readDevin,
    pi: module.readPi
  }
  const diagnostics = Object.fromEntries(AGENTS.map((agent) => [agent.id, {}])) as Record<AgentId, Diagnostics>
  const rows: Usage[] = []
  const cacheStats: CacheStats = { hits: 0, misses: 0 }

  for (const agent of AGENTS) {
    const result = await readers[agent.id](home, { cache: cache.forAgent(agent.id) })
    rows.push(...result.rows)
    diagnostics[agent.id] = result.diagnostics
    cacheStats.hits += result.cacheStats?.hits ?? 0
    cacheStats.misses += result.cacheStats?.misses ?? 0
  }

  await persistReaderCache(cache)
  return {
    rows,
    diagnostics,
    sources: inspectSources(home),
    cacheStats,
    scanMs: Date.now() - scanStarted
  }
}

function readNativeUsage(options?: CollectOptions): Promise<NativeRead> {
  const scan = nativeScanQueue.then(() => readNativeUsageUncached(options))
  nativeScanQueue = scan.then(() => undefined, () => undefined)
  return scan
}

function nativeTimings(native: NativeRead, totalMs: number): UsageSnapshot['timings'] {
  const timings = {
    scanMs: native.scanMs,
    cacheStats: { hits: native.cacheStats.hits, misses: native.cacheStats.misses },
    totalMs
  }
  return timings as UsageSnapshot['timings']
}

export async function collectUsage(
  rangeInput?: UsageRangeInput,
  options?: CollectOptions
): Promise<UsageSnapshot> {
  const started = Date.now()
  const range = normalizeRange(rangeInput)
  const native = await readNativeUsage(options)
  const bounds = rangeBounds(range, new Date(started))
  return buildNativeSnapshot({
    rows: native.rows,
    diagnostics: native.diagnostics,
    range: rangeDescription(range),
    since: bounds.since,
    until: bounds.until,
    sources: native.sources,
    timings: nativeTimings(native, Date.now() - started)
  })
}

// Extend the comparison window only when history contains earlier records. Accepts
// native Usage rows, and keeps the legacy graph shape for existing callers.
export function historyDates(now: Date, source: unknown): string[] {
  const today = localDateText(now)
  let first = today

  if (Array.isArray(source)) {
    for (const rowValue of source) {
      const row = objectRecord(rowValue)
      const time = row.time
      if (typeof time !== 'number' || !Number.isFinite(time)) continue
      const date = localDateKey(time)
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && date >= '1970-01-01' && date < first) first = date
    }
  } else {
    const rows = objectRecord(source).contributions
    for (const row of Array.isArray(rows) ? rows : []) {
      const { date, clients } = objectRecord(row)
      if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
          date >= '1970-01-01' && date < first && Array.isArray(clients) && clients.length) first = date
    }
  }

  // ISO date-only strings parse at UTC midnight, independent of local DST.
  const days = 1 + (Date.parse(today) - Date.parse(first)) / 86400000
  return pulseDates(now, Math.max(PULSE_DAYS, days))
}

export async function collectPulse(history = false, options?: CollectOptions): Promise<PulseData> {
  const started = Date.now()
  const now = new Date(started)
  const native = await readNativeUsage(options)
  const dates = history ? historyDates(now, native.rows) : pulseDates(now)
  return buildNativePulse({
    rows: native.rows,
    diagnostics: native.diagnostics,
    dates,
    sources: native.sources,
    timings: nativeTimings(native, Date.now() - started) as PulseData['timings'],
    today: localDateText(now)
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

type PanelLang = NonNullable<PanelView['lang']>

function hostLang(): PanelLang {
  return Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

function preferredLang(view: PanelView | null): PanelLang {
  return view?.lang ?? hostLang()
}

async function updateStatusBar(orca: OrcaWorkerApi, data: PulseData, lang: PanelLang): Promise<void> {
  await orca.host.call('statusBar.update', {
    id: 'agent-tokens',
    text: `Tokens ${compactTokens(pulseWeekTotal(data))}`,
    tone: 'accent',
    tooltip: lang === 'zh'
      ? '本机 coding agent 最近 7 天 token 总量；点击重新读取'
      : 'Local coding agent tokens in the last 7 days; click to refresh',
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
  const lang = v.lang === 'zh' || v.lang === 'en' ? v.lang : undefined
  return {
    range: v.range as PanelView['range'], cache: v.cache, model: v.model,
    more: v.more, expanded: v.expanded, scrollY: Math.max(0, v.scrollY),
    ...(lang ? { lang } : {})
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  configureReaderCache(orca.storage, (message) => orca.log(message))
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
    const lang = preferredLang(view)
    try {
      await updateStatusBar(orca, data, lang)
    } catch (error) {
      orca.log(`statusBar.update failed: ${(error as Error).message}`)
    }
    const tokens = compactTokens(pulseWeekTotal(data))
    return lang === 'zh'
      ? `已刷新：最近 7 天共 ${tokens} tokens`
      : `Refreshed: ${tokens} tokens in the last 7 days`
  })
}
