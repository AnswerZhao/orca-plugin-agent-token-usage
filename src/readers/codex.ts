// Accounting semantics adapted from tokscale v4.25.0, crates/tokscale-core/src/sessions/codex.rs.
// Copyright (c) 2025 Junho Yeo, MIT.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createZstdDecompress } from 'node:zlib'
import type { CachedRecord, Diagnostics, FileSignature, Reader, Usage } from './types.ts'

type Totals = number[] // input, output, cached input, reasoning (last two overlap the first two)
type Counters = Record<string, number>
type Info = { last_token_usage?: Counters; total_token_usage?: Counters; model?: string; model_name?: string }
type Payload = {
  type?: string; id?: string; thread_id?: string; turn_id?: string; response_id?: string
  model?: string; model_name?: string; model_info?: { slug?: string }; model_provider?: string
  originator?: string; thread_source?: string; forked_from_id?: string
  source?: { subagent?: { thread_spawn?: { parent_thread_id?: string } } }
  state?: { model?: string }; message?: string; started_at?: number
  usage?: Counters; info?: Info
}
type Pending = { usage: Totals; turn?: string; response?: string; time: number; model?: string; compacted: boolean }

const nonnegative = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0 ? Number(n) : 0
function totals(c?: Counters): Totals | undefined {
  if (!c) return
  return [nonnegative(c.input_tokens), nonnegative(c.output_tokens),
    Math.max(nonnegative(c.cached_input_tokens), nonnegative(c.cache_read_input_tokens)),
    nonnegative(c.reasoning_output_tokens)]
}

const sum = (v: Totals) => v.reduce((a, b) => a + b, 0)
const same = (a: Totals, b: Totals) => a[0] === b[0] && a[1] === b[1]
const uuidTime = (id?: string) => id && /^[\da-f]{8}-[\da-f]{4}-7/i.test(id)
  ? parseInt(id.slice(0, 13).replace('-', ''), 16) : undefined
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)

function increment(previous?: Totals, total?: Totals, last?: Totals): Totals | undefined {
  if (!previous || !total) return last || total
  const delta = total.map((value, i) => value - previous[i])
  if (delta.every(n => n === 0)) return
  if (delta.some(n => n < 0)) {
    if (!last) return
    const old = sum(previous), current = sum(total), step = sum(last)
    if (old && current && step && (current * 100 >= old * 98 || current + step * 2 >= old)) return
  }
  return last || delta
}

function rollout(file: string, mtime: number, diagnostics: Counters) {
  const rows = new Map<string, Usage>()
  let session = basename(file).replace(/\.jsonl(?:\.zst)?$/, '')
  let parent: string | undefined, provider = 'openai', model = '', turn: string | undefined
  let previous: Totals | undefined, inherited: Totals | undefined, inheritedSum: number | undefined
  let waiting = false, replay = false, userFork = false, ignored = false, supported = false
  let cursor: number | undefined, pending: Pending | undefined, ordinal = 0
  const started = new Set<string>(), settled: Totals[] = []

  function emit(key: string, time: number, id: string, v: Totals) {
    const [input, output] = v
    if (!input && !output) return
    const cacheRead = Math.min(input, v[2]), reasoning = Math.min(output, v[3])
    rows.set(key, { agent: 'codex', time, model: id || 'unknown', input: input - cacheRead,
      output: output - reasoning, cacheRead, cacheWrite: 0, reasoning, messages: 1 })
  }

  // A request record is provisional until the next token_count confirms it.
  // Compaction or a turn boundary can leave it as the only usage report.
  function flush() {
    if (!pending) return
    const { usage, time, response } = pending
    emit(JSON.stringify(['record', parent || session, response || [time, usage]]), time, pending.model || model, usage)
    settled.push(usage)
    if (settled.length > 16) settled.shift()
    pending = undefined
  }

  function line(bytes: Buffer) {
    if (ignored || !bytes.length) return
    // Skip large response bodies and non-ledger events before decoding UTF-8.
    const header = bytes.toString('utf8', 0, 220)
    const kind = header.match(/"type"\s*:\s*"([^"]+)"/)?.[1]
    if (kind === 'response_item' || kind === 'inter_agent_communication_metadata') return
    if (kind === 'event_msg' && !/token_count|user_message|task_started|task_complete|turn_aborted/.test(header)
        && header.includes('"payload":{"type":')) return
    let entry: { type: string; timestamp?: string; payload?: Payload }
    try { entry = JSON.parse(bytes.toString()) }
    catch { diagnostics.invalid++; return }
    const p = entry?.payload
    if (!p) return
    const type = entry.type
    const event = type === 'event_msg' ? p.type : undefined
    const parsed = Date.parse(entry.timestamp || '')
    const time = Number.isFinite(parsed) ? parsed : mtime
    const selected = p.model_info?.slug || p.model || p.model_name || p.info?.model || p.info?.model_name
    if (waiting) {
      const born = uuidTime(session), turnTime = uuidTime(p.turn_id)
      if (event === 'task_started' && p.turn_id && (born === undefined ||
        (turnTime !== undefined ? turnTime >= born : (p.started_at ?? 0) >= Math.floor(born / 1000)))) started.add(p.turn_id)
      if (type === 'session_meta' && p.id && p.id !== session) replay = true
      if (event === 'token_count' && p.info?.total_token_usage) {
        previous = inherited = totals(p.info.total_token_usage)
        inheritedSum = p.info.total_token_usage.total_tokens
      }
      if (type !== 'turn_context') return
      if (replay && born !== undefined && p.turn_id) {
        if (turnTime !== undefined && turnTime < born) return
        if ((turnTime === undefined || turnTime === born) && !userFork && !started.has(p.turn_id)) return
      }
      waiting = false
    }
    if (type === 'session_meta') {
      if (p.originator?.trim().toLowerCase() === 'openclaw') { ignored = true; return }
      const fork = p.forked_from_id || p.source?.subagent?.thread_spawn?.parent_thread_id
      if (fork && !(parent && p.id === session)) {
        parent = fork
        waiting = true
        userFork = p.thread_source === 'user'
        diagnostics.forks++
      }
      session = p.id || session
      provider = p.model_provider || provider
    }
    if (type === 'token_usage_record') {
      if (p.thread_id && p.thread_id !== session) return
      flush()
      const usage = totals(p.usage)
      if (usage) {
        supported = true
        pending = { usage, time, turn: p.turn_id || turn, response: p.response_id, model: selected, compacted: false }
      }
      return
    }
    if (pending && type === 'compacted') pending.compacted = true
    if (event === 'task_started' || (type === 'turn_context' && pending?.turn !== p.turn_id) ||
      ((event === 'task_complete' || event === 'turn_aborted') && (!p.turn_id || p.turn_id === pending?.turn))) flush()
    if (type === 'world_state' && !model) model = p.state?.model || ''
    if (type === 'turn_context') {
      model = selected || ''
      cursor = time
      turn = p.turn_id
    }
    if (event === 'task_started') {
      turn = p.turn_id
      cursor = p.started_at ? p.started_at * 1000 : time
    }
    if (event === 'user_message' && typeof p.message === 'string' &&
        !/^\s*<(environment_context|system-reminder|user_instructions)>/.test(p.message)) cursor = time
    if (event !== 'token_count' || !p.info) return
    ordinal++
    model = selected || model
    const total = totals(p.info.total_token_usage), last = totals(p.info.last_token_usage)
    if (total && inherited && ((inheritedSum !== undefined &&
      (p.info.total_token_usage?.total_tokens ?? Infinity) <= inheritedSum) ||
      total.every((n, i) => n <= inherited![i]))) {
      pending = undefined
      return
    }
    inherited = undefined
    if (total || last) supported = true
    const delta = increment(previous, total, last)
    if (!delta || (!delta[0] && !delta[1])) {
      if (!last && previous && total?.some((n, i) => n < previous![i])) previous = total
      if (pending?.compacted) flush()
      return
    }
    previous = total || previous?.map((n, i) => n + delta[i])
    if (pending && same(pending.usage, delta)) pending = undefined
    else {
      const index = settled.findIndex(v => same(v, delta))
      if (index >= 0) { settled.splice(index, 1); return }
      if (pending?.compacted) flush()
      pending = undefined
    }
    const key = total ? [parent || session, provider, model, total] :
      [Number.isFinite(parsed) ? cursor ?? time : [session, ordinal], provider, model, delta]
    emit(JSON.stringify(key), cursor ?? time, model, delta)
    if (Number.isFinite(parsed)) cursor = Math.max(cursor ?? time, time)
  }
  return { line, rows, supported: () => supported }
}

async function scan(file: string, consume: (line: Buffer) => void, stats: Counters) {
  const compressed = file.endsWith('.zst')
  const source = createReadStream(file, { highWaterMark: 128 * 1024 })
  async function parse(chunks: AsyncIterable<Buffer>) {
    let length = 0, decoded = 0
    const parts: Buffer[] = []
    for await (const buf of chunks) {
      decoded += buf.length
      if (compressed && decoded > 1024 ** 3) throw new Error('Codex archive too large')
      let start = 0
      while (start < buf.length) {
        const end = buf.indexOf(10, start)
        const part = buf.subarray(start, end < 0 ? buf.length : end)
        length += part.length
        if (length <= 16 * 1024 ** 2) {
          if (end < 0) parts.push(part)
          else consume(parts.length ? Buffer.concat([...parts, part]) : part)
        } else if (end >= 0) stats.oversize++
        if (end < 0) break
        parts.length = 0
        length = 0
        start = end + 1
      }
    }
    if (length > 16 * 1024 ** 2) stats.oversize++
    else if (length) consume(Buffer.concat(parts))
  }
  if (compressed) await pipeline(source, createZstdDecompress({ chunkSize: 128 * 1024 }), parse)
  else await pipeline(source, parse)
}

const emptyFileStats = (): Diagnostics => ({ plain: 0, compressed: 0, invalid: 0, oversize: 0, forks: 0, noUsage: 0 })

async function parseFile(path: string, mtimeMs: number, stats: Diagnostics): Promise<CachedRecord[]> {
  const parser = rollout(path, Math.trunc(mtimeMs), stats)
  await scan(path, parser.line, stats)
  if (path.endsWith('.zst')) stats.compressed++
  else stats.plain++
  if (!parser.supported()) stats.noUsage++
  return [...parser.rows].map(([key, row]) => ({ ...row, dedupKey: digest(key) }))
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

export const readCodex: Reader = async (home, options) => {
  const diagnostics: Diagnostics = { plain: 0, compressed: 0, unreadable: 0, invalid: 0, oversize: 0,
    forks: 0, noUsage: 0, duplicates: 0, unknownModel: 0 }
  const filesOut: { rows: CachedRecord[]; stats: Diagnostics }[] = []
  const activePaths = new Set<string>()
  const cache = options?.cache
  let hits = 0, misses = 0

  for (const subdir of ['sessions', 'archived_sessions']) {
    const root = join(home, '.codex', subdir)
    let files
    try { files = await readdir(root, { recursive: true, withFileTypes: true }) }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') diagnostics.unreadable++; continue }
    // Process parents before later sibling replays to keep the original date.
    files.sort((a, b) => a.name.localeCompare(b.name))
    for (const file of files) {
      if (!file.isFile() || !/\.jsonl(?:\.zst)?$/.test(file.name)) continue
      const path = join(file.parentPath, file.name)
      activePaths.add(path)
      let sig: FileSignature
      try { sig = signatureOf(await stat(path)) }
      catch { diagnostics.unreadable++; if (cache) misses++; continue }

      let cached
      if (cache) {
        try { cached = cache.get(path) } catch { cached = undefined }
      }
      if (cache && cached && sameSignature(cached.sig, sig)) {
        hits++
        filesOut.push({ rows: cached.rows, stats: cached.stats })
        continue
      }

      if (cache) misses++
      const stats = emptyFileStats()
      try {
        const rows = await parseFile(path, sig.mtimeMs, stats)
        if (cache) {
          try { cache.set(path, { sig, rows, stats }) } catch { /* cache write failure degrades to cold scans */ }
        }
        filesOut.push({ rows, stats })
      } catch {
        mergeDiagnostics(diagnostics, stats)
        diagnostics.unreadable++
      }
    }
  }

  const unique = new Map<string, Usage>()
  for (const file of filesOut) {
    mergeDiagnostics(diagnostics, file.stats)
    for (const row of file.rows) {
      const key = row.dedupKey
      if (!key) continue
      if (unique.has(key)) diagnostics.duplicates++
      else {
        if (row.model === 'unknown') diagnostics.unknownModel++
        unique.set(key, stripCache(row))
      }
    }
  }
  if (cache) {
    try { cache.prune(activePaths) } catch { /* pruning failure does not affect reads */ }
    return { rows: [...unique.values()], diagnostics, cacheStats: { hits, misses } }
  }
  return { rows: [...unique.values()], diagnostics }
}
