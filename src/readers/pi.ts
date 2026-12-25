// Pi usage conventions checked against tokscale 4.25.0 on local data; see NOTICE.tokscale.md.
import { createReadStream, type Dirent } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { hashDedupKey, signatureEquals, statSignature } from './cache.ts'
import type { CachedRecord, Diagnostics, FileSignature, Reader, Usage } from './types.ts'

const nonnegative = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : 0

function normalizeModel(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim().toLowerCase()
  if (!trimmed) return ''
  const parts = trimmed.split('/')
  return parts.length === 2 && parts[0] && parts[1] ? parts[1] : trimmed
}

function timestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value)
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
    const numeric = Number(value)
    if (Number.isFinite(numeric) && numeric > 0) return Math.round(numeric)
  }
  return undefined
}

const emptyFileStats = (): Diagnostics => ({ files: 0, malformed: 0, missing: 0, missingModel: 0 })

async function parseFile(path: string, fallbackTime: number, stats: Diagnostics): Promise<CachedRecord[]> {
  const input = createReadStream(path, { encoding: 'utf8' })
  const lines = createInterface({ input, crlfDelay: Infinity })
  const rows: CachedRecord[] = []
  let workspace: string | undefined
  let changedModel = ''

  try {
    for await (const line of lines) {
      if (!line.trim()) continue
      let entry
      try { entry = JSON.parse(line) } catch { stats.malformed++; continue }

      if (entry?.type === 'session') {
        workspace = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd : undefined
        changedModel = ''
        continue
      }
      if (entry?.type === 'model_change') {
        changedModel = normalizeModel(entry.modelId) || changedModel
        continue
      }
      const message = entry?.message
      if (entry?.type !== 'message' || message?.role !== 'assistant') continue
      const usage = message.usage
      if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) {
        stats.missing++
        continue
      }

      const model = normalizeModel(message.model) || changedModel
      if (!model) {
        stats.missingModel++
        continue
      }

      const rawOutput = nonnegative(usage.output)
      const reasoning = Math.min(rawOutput, nonnegative(usage.reasoning))
      const row: CachedRecord = {
        agent: 'pi',
        model,
        time: timestampMs(entry.timestamp) ?? timestampMs(message.timestamp) ?? Math.trunc(fallbackTime),
        input: nonnegative(usage.input),
        output: rawOutput - reasoning,
        cacheRead: nonnegative(usage.cacheRead),
        cacheWrite: nonnegative(usage.cacheWrite),
        reasoning,
        messages: 1
      }
      if (workspace) row.workspace = workspace

      const responseId = typeof message.responseId === 'string' && message.responseId.trim()
        ? message.responseId.trim()
        : undefined
      const entryId = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : undefined
      const identity = responseId ? `responseId:${responseId}` : entryId ? `entryId:${entryId}` : undefined
      if (identity) row.dedupKey = hashDedupKey(identity)
      rows.push(row)
    }
    stats.files++
  } finally {
    lines.close()
    input.destroy()
  }
  return rows
}

function signatureOf(st: { size: number; mtimeMs: number; ctimeMs: number; ino: number }): FileSignature {
  return statSignature(st)
}

function mergeDiagnostics(target: Diagnostics, source: Diagnostics) {
  for (const [key, value] of Object.entries(source)) target[key] = (target[key] ?? 0) + value
}

function stripCache(row: CachedRecord): Usage {
  const { dedupKey: _dedupKey, split: _split, ...usage } = row
  return usage
}

export const readPi: Reader = async (home, options) => {
  const root = join(home, '.pi', 'agent', 'sessions')
  const diagnostics: Diagnostics = {
    files: 0, unreadable: 0, absent: 0, malformed: 0, missing: 0, duplicates: 0, missingModel: 0
  }
  const filesOut: { rows: CachedRecord[]; stats: Diagnostics }[] = []
  const activePaths = new Set<string>()
  const cache = options?.cache
  let hits = 0, misses = 0

  let entries: Dirent[]
  try { entries = await readdir(root, { recursive: true, withFileTypes: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') diagnostics.absent++
    else diagnostics.unreadable++
    entries = []
  }

  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()

  for (const file of files) {
    activePaths.add(file)
    let sig: FileSignature
    try { sig = signatureOf(await stat(file)) }
    catch {
      diagnostics.unreadable++
      if (cache) misses++
      continue
    }

    let cached
    if (cache) {
      try { cached = cache.get(file) } catch { cached = undefined }
    }
    if (cache && cached && signatureEquals(cached.sig, sig)) {
      hits++
      filesOut.push({ rows: cached.rows, stats: cached.stats })
      continue
    }

    if (cache) misses++
    const stats = emptyFileStats()
    try {
      const rows = await parseFile(file, sig.mtimeMs, stats)
      if (cache) {
        try { cache.set(file, { sig, rows, stats }) } catch { /* cache write failure degrades to cold scans */ }
      }
      filesOut.push({ rows, stats })
    } catch {
      mergeDiagnostics(diagnostics, stats)
      diagnostics.unreadable++
    }
  }

  const rows: Usage[] = []
  const seen = new Set<string>()
  for (const file of filesOut) {
    mergeDiagnostics(diagnostics, file.stats)
    for (const item of file.rows) {
      if (item.dedupKey) {
        if (seen.has(item.dedupKey)) {
          diagnostics.duplicates++
          continue
        }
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
