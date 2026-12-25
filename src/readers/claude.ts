// Based on tokscale 4.25.0 claudecode.rs, see NOTICE.tokscale.md.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { CachedRecord, Diagnostics, FileSignature, Reader, Usage } from './types.ts'

const tokens = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)

function normalize(id: string) {
  const name = id.toLowerCase()
  if (name === 'k3') return 'kimi-k3'
  if (name === 'stealth/ox-alpha') return 'opencode-go/ox-alpha-free'
  return name.replace(/^(claude-.+)-\d{8}$/, '$1')
}

const emptyFileStats = (): Diagnostics => ({ files: 0, malformed: 0, missing: 0, synthetic: 0 })

async function parseFile(path: string, stats: Diagnostics): Promise<CachedRecord[]> {
  const input = createReadStream(path, { encoding: 'utf8' })
  const lines = createInterface({ input, crlfDelay: Infinity })
  const rows: CachedRecord[] = []
  const local = new Map<string, { time: number; model: string }>()
  let pending: number | undefined

  function record(key: string | undefined, model: string, time: number, u: Record<string, unknown>, messages: number) {
    const split = u.cache_creation_input_tokens != null || u.cache_read_input_tokens != null
    const dedupKey = key ? digest(key) : undefined
    const row: CachedRecord = {
      agent: 'claude', time, model: normalize(model), messages,
      input: tokens(u.input_tokens), output: tokens(u.output_tokens), reasoning: 0,
      cacheRead: tokens(u.cache_read_input_tokens), cacheWrite: tokens(u.cache_creation_input_tokens),
      dedupKey, split
    }
    rows.push(row)
    if (dedupKey && !local.has(dedupKey)) local.set(dedupKey, { time: row.time, model: row.model })
  }

  try {
    for await (const line of lines) {
      if (!line.includes('"usage"') && !line.includes('"user"') && !line.includes('"tool_result"')) continue
      let event
      try { event = JSON.parse(line) } catch { stats.malformed++; continue }
      if (event?.type === 'user' || event?.type === 'tool_result') {
        const start = Date.parse(event.timestamp)
        if (Number.isFinite(start)) pending = start
        continue
      }
      const msg = event?.message
      const u = msg?.usage
      if (event?.type !== 'assistant' || !u) continue
      if (msg.model === '<synthetic>') { pending = undefined; stats.synthetic++; continue }
      const key = msg.id ? JSON.stringify([msg.id, event.requestId ?? null]) : undefined
      const dedupKey = key ? digest(key) : undefined
      const prior = dedupKey ? local.get(dedupKey) : undefined
      const time = prior?.time ?? pending ?? Date.parse(event.timestamp)
      if (!prior) pending = undefined
      const model = prior?.model ?? msg.model
      if (!Number.isFinite(time) || typeof model !== 'string' || !model) {
        stats.missing++
        continue
      }
      record(key, model, time, u, 1)
      // Main iterations are already in the top-level counters. Advisor calls add
      // billable tokens but no additional assistant messages.
      if (Array.isArray(u.iterations)) {
        for (const [i, it] of u.iterations.entries()) {
          if (it?.type !== 'advisor_message' || typeof it.model !== 'string' ||
              !it.model.trim() || it.model === '<synthetic>') continue
          record(key && key + ':advisor:' + i, it.model, time, it, 0)
        }
      }
    }
    stats.files++
  } finally {
    lines.close()
    input.destroy()
  }
  return rows
}

function signatureOf(st: { size: number; mtimeMs: number; ctimeMs: number; ino: number }): FileSignature {
  return { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino }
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

export const readClaude: Reader = async (home, options) => {
  const root = join(home, '.claude')
  const diagnostics: Diagnostics = { files: 0, unreadable: 0, absent: 0, malformed: 0, missing: 0, duplicates: 0, synthetic: 0 }
  const filesOut: { rows: CachedRecord[]; stats: Diagnostics }[] = []
  const activePaths = new Set<string>()
  const cache = options?.cache
  let hits = 0, misses = 0

  const dirs = [join(root, 'projects'), join(root, 'transcripts')]
  const desktop = join(home, 'Library/Application Support/Claude')
  for (const folder of ['local-agent-mode-sessions', 'claude-code-sessions']) {
    try {
      for (const f of await readdir(join(desktop, folder), { recursive: true, withFileTypes: true })) {
        if (f.isDirectory() && f.parentPath.endsWith('/.claude') && ['projects', 'transcripts'].includes(f.name))
          dirs.push(join(f.parentPath, f.name))
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') diagnostics.unreadable++
    }
  }

  for (const dir of dirs) {
    let entries
    try { entries = await readdir(dir, { recursive: true, withFileTypes: true }) }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') diagnostics.absent++
      else diagnostics.unreadable++
      continue
    }
    for (const file of entries.filter(f => f.isFile() && f.name.endsWith('.jsonl')).map(f => join(f.parentPath, f.name)).sort()) {
      activePaths.add(file)
      let sig: FileSignature
      try { sig = signatureOf(await stat(file)) }
      catch { diagnostics.unreadable++; if (cache) misses++; continue }

      let cached
      if (cache) {
        try { cached = cache.get(file) } catch { cached = undefined }
      }
      if (cache && cached && sameSignature(cached.sig, sig)) {
        hits++
        filesOut.push({ rows: cached.rows, stats: cached.stats })
        continue
      }

      if (cache) misses++
      const stats = emptyFileStats()
      try {
        const rows = await parseFile(file, stats)
        if (cache) {
          try { cache.set(file, { sig, rows, stats }) } catch { /* cache write failure degrades to cold scans */ }
        }
        filesOut.push({ rows, stats })
      } catch {
        mergeDiagnostics(diagnostics, stats)
        diagnostics.unreadable++
      }
    }
  }

  const rows: Usage[] = []
  const seen = new Map<string, { row: Usage; split: boolean }>()
  for (const file of filesOut) {
    mergeDiagnostics(diagnostics, file.stats)
    for (const item of file.rows) {
      const key = item.dedupKey
      const split = item.split === true
      const prior = key ? seen.get(key) : undefined
      if (prior) {
        diagnostics.duplicates++
        const row = prior.row
        // Input is the whole prompt in an unsplit snapshot but only the remainder in a split one.
        if (split === prior.split) row.input = Math.max(row.input, item.input)
        else if (split) row.input = item.input
        prior.split ||= split
        row.output = Math.max(row.output, item.output)
        row.cacheRead = Math.max(row.cacheRead, item.cacheRead)
        row.cacheWrite = Math.max(row.cacheWrite, item.cacheWrite)
        continue
      }
      const row = stripCache(item)
      rows.push(row)
      if (key) seen.set(key, { row, split })
    }
  }

  if (cache) {
    try { cache.prune(activePaths) } catch { /* pruning failure does not affect reads */ }
    return { rows, diagnostics, cacheStats: { hits, misses } }
  }
  return { rows, diagnostics }
}
