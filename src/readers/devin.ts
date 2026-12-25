// Devin CLI usage conventions: tokscale 4.25.0, sessions/devin.rs (MIT, Junho Yeo).
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import type { CachedRecord, Diagnostics, FileSignature, Reader, Usage } from './types.ts'

type Metadata = {
  request_id?: string
  generation_model?: string
  num_tokens?: number
  created_at?: string
  metrics?: {
    input_tokens?: number
    output_tokens?: number
    cache_read_tokens?: number
    cache_creation_tokens?: number
    total_time_ms?: number
  }
}
type LogNode = { at?: number; metadata: Metadata }
const tokens = (n?: number) => n != null && Number.isSafeInteger(n) && n > 0 ? n : 0
const text = (s: unknown) => typeof s === 'string' ? s.trim() : ''
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)
function modelId(raw: unknown) {
  const id = text(raw)
  return /^(adaptive$|fusion(?:-|$))/i.test(id) ? '' : id
}
function timestamp(value: unknown) {
  const n = Number(value)
  if (n > 0 && Number.isFinite(n)) return Math.round(n >= 1e12 ? n : n * 1000)
  const parsed = Date.parse(text(value))
  return Number.isFinite(parsed) ? parsed : undefined
}

// Project metadata in SQLite. No chat content is returned to the worker.
// One ordered statement reads sessions and nodes in the same WAL snapshot.
const query = `
  SELECT m.session_id AS sid, s.model, m.created_at AS end,
         CASE WHEN json_valid(m.chat_message) THEN
           json_extract(m.chat_message, '$.role', '$.metadata.request_id',
             '$.metadata.generation_model', '$.metadata.num_tokens',
             '$.metadata.metrics.input_tokens', '$.metadata.metrics.output_tokens',
             '$.metadata.metrics.cache_read_tokens', '$.metadata.metrics.cache_creation_tokens',
             '$.metadata.metrics.total_time_ms') END AS fields
  FROM message_nodes m JOIN sessions s ON s.id = m.session_id
  ORDER BY m.row_id`

const emptyFileStats = (): Diagnostics => ({
  databases: 0, logs: 0, nodes: 0, missingModel: 0, noUsage: 0,
  fallbackTokens: 0, fallbackTime: 0, malformed: 0
})

function makeRecord(sid: string, sessionModel: unknown, end: number | undefined, fallback: number,
    meta: Metadata, stats: Diagnostics, local: Set<string>): CachedRecord | undefined {
  const model = modelId(meta.generation_model) || modelId(sessionModel)
  if (!model) { stats.missingModel++; return }
  const metrics = meta.metrics
  const input = tokens(metrics?.input_tokens)
  let output = tokens(metrics?.output_tokens)
  const cacheRead = tokens(metrics?.cache_read_tokens)
  const cacheWrite = tokens(metrics?.cache_creation_tokens)
  if (!(input || output || cacheRead || cacheWrite)) {
    output = tokens(meta.num_tokens)
    if (!output) { stats.noUsage++; return }
    stats.fallbackTokens++
  }
  const request = text(meta.request_id)
  const dedupKey = request ? digest(JSON.stringify([sid, request])) : undefined
  const localDuplicate = dedupKey ? local.has(dedupKey) : false
  if (dedupKey) local.add(dedupKey)
  // Without a request ID each SQLite row or distinct log node stands alone.
  const duration = tokens(metrics?.total_time_ms)
  if (end === undefined && !localDuplicate) stats.fallbackTime++
  const time = end === undefined ? fallback : duration < end ? end - duration : end
  return { agent: 'devin-cli', model, time, input, output, cacheRead, cacheWrite,
    reasoning: 0, messages: 1, dedupKey }
}

function scanDatabase(file: string, stats: Diagnostics): CachedRecord[] {
  const fallback = Math.trunc(statSync(file).mtimeMs)
  const rows: CachedRecord[] = []
  const local = new Set<string>()
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    for (const value of db.prepare(query).iterate()) {
      const row = value as { sid?: unknown; model?: unknown; end?: unknown; fields?: unknown }
      stats.nodes++
      if (typeof row.fields !== 'string') { stats.malformed++; continue }
      const [role, request_id, generation_model, num_tokens, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, total_time_ms] = JSON.parse(row.fields)
      if (role !== 'assistant') continue
      const sid = String(row.sid)
      const item = makeRecord(sid, row.model, timestamp(row.end), fallback, {
        request_id, generation_model, num_tokens,
        metrics: { input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_time_ms }
      }, stats, local)
      if (item) rows.push(item)
    }
    stats.databases++
    return rows
  } finally {
    db.close()
  }
}

async function scanLog(log: string, metaFile: string, directoryName: string, stats: Diagnostics): Promise<CachedRecord[]> {
  let sid = directoryName
  let sessionModel = ''
  if (existsSync(metaFile)) {
    try {
      const meta = JSON.parse(readFileSync(metaFile, 'utf8'))
      sid = text(meta.id) || sid
      sessionModel = text(meta.model)
    } catch { stats.malformed++ }
  }
  const fallback = Math.trunc(statSync(log).mtimeMs)
  const nodes = new Map<number, LogNode>()
  const input = createReadStream(log)
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (!line.trim()) continue
      try {
        const event = JSON.parse(line.trim())
        if (event.kind !== 'node') continue
        const node = event.node
        if (!Number.isSafeInteger(node?.id)) { stats.malformed++; continue }
        // Later append-only node updates supersede earlier versions.
        if (node.message?.role !== 'assistant') { nodes.delete(node.id); continue }
        const metadata: Metadata = node.message.metadata ?? {}
        nodes.set(node.id, { at: timestamp(metadata.created_at) ?? timestamp(event.at), metadata })
      } catch { stats.malformed++ }
    }
  } finally {
    lines.close()
    input.destroy()
  }
  const rows: CachedRecord[] = []
  const local = new Set<string>()
  for (const id of [...nodes.keys()].sort((a, b) => a - b)) {
    const node = nodes.get(id)!
    const item = makeRecord(sid, sessionModel, node.at, fallback, node.metadata, stats, local)
    if (item) rows.push(item)
  }
  stats.logs++
  return rows
}

function signatureOf(st: { size: number; mtimeMs: number; ctimeMs: number; ino: number }): FileSignature {
  return { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino }
}

function logSignature(log: string, metaFile: string): FileSignature {
  const sig = signatureOf(statSync(log))
  const meta = statSync(metaFile, { throwIfNoEntry: false })
  if (meta) sig.wal = `${meta.size}:${meta.mtimeMs}:${meta.ino}`
  return sig
}

function sameSignature(a: FileSignature, b: FileSignature) {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs &&
    a.ino === b.ino && a.wal === b.wal
}

function mergeDiagnostics(target: Diagnostics, source: Diagnostics) {
  for (const [key, value] of Object.entries(source)) target[key] = (target[key] ?? 0) + value
}

function stripCache(row: CachedRecord): Usage {
  const { dedupKey: _dedupKey, split: _split, ...usage } = row
  return usage
}

function hasSidecar(path: string) {
  return !!statSync(path + '-wal', { throwIfNoEntry: false }) ||
    !!statSync(path + '-journal', { throwIfNoEntry: false })
}

export const readDevin: Reader = async (home, options) => {
  const root = join(home, '.local', 'share', 'devin', 'cli')
  const diagnostics: Diagnostics = {
    databases: 0, logs: 0, nodes: 0, duplicates: 0, missingModel: 0, noUsage: 0,
    fallbackTokens: 0, fallbackTime: 0, malformed: 0, unreadable: 0
  }
  const filesOut: { rows: CachedRecord[]; stats: Diagnostics }[] = []
  const activePaths = new Set<string>()
  const cache = options?.cache
  let hits = 0, misses = 0

  async function readCachedFile(path: string, sig: FileSignature, cacheable: boolean,
      parse: (stats: Diagnostics) => Promise<CachedRecord[]> | CachedRecord[]) {
    let cached
    if (cache && cacheable) {
      try { cached = cache.get(path) } catch { cached = undefined }
    }
    if (cache && cacheable && cached && sameSignature(cached.sig, sig)) {
      hits++
      filesOut.push({ rows: cached.rows, stats: cached.stats })
      return
    }
    if (cache) misses++
    const stats = emptyFileStats()
    try {
      const rows = await parse(stats)
      if (cache && cacheable) {
        try { cache.set(path, { sig, rows, stats }) } catch { /* cache write failure degrades to cold scans */ }
      }
      filesOut.push({ rows, stats })
    } catch {
      mergeDiagnostics(diagnostics, stats)
      diagnostics.unreadable++
    }
  }

  const file = join(root, 'sessions.db')
  if (existsSync(file)) {
    activePaths.add(file)
    try {
      const sig = signatureOf(statSync(file))
      await readCachedFile(file, sig, !hasSidecar(file), stats => scanDatabase(file, stats))
    } catch {
      diagnostics.unreadable++
      if (cache) misses++
    }
  }

  const logs = join(root, 'sessions')
  if (existsSync(logs)) {
    let dirs: Dirent[]
    try { dirs = readdirSync(logs, { withFileTypes: true }).filter(d => d.isDirectory()) }
    catch { dirs = []; diagnostics.unreadable++ }
    for (const dir of dirs) {
      const log = join(logs, dir.name, 'log.jsonl')
      if (!existsSync(log)) continue
      activePaths.add(log)
      const metaFile = join(logs, dir.name, 'meta.json')
      try {
        const sig = logSignature(log, metaFile)
        await readCachedFile(log, sig, true, stats => scanLog(log, metaFile, dir.name, stats))
      } catch {
        diagnostics.unreadable++
        if (cache) misses++
      }
    }
  }

  const rows: Usage[] = []
  const seen = new Set<string>()
  for (const fileOut of filesOut) {
    mergeDiagnostics(diagnostics, fileOut.stats)
    for (const item of fileOut.rows) {
      if (item.dedupKey) {
        if (seen.has(item.dedupKey)) { diagnostics.duplicates++; continue }
        seen.add(item.dedupKey)
      }
      rows.push(stripCache(item))
    }
  }

  if (cache) {
    try { cache.prune(activePaths) } catch { /* pruning failure does not affect reads */ }
    return { rows, diagnostics, cacheStats: { hits, misses } }
  }
  return { rows, diagnostics }
}
