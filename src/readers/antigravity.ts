// Wire layout and usage semantics: tokscale v4.25.0, sessions/antigravity_cli.rs
// (MIT, Copyright (c) 2025 Junho Yeo). Only generation metadata is projected.
import { createHash } from 'node:crypto'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import type { CachedRecord, Diagnostics, FileSignature, Reader, Usage } from './types.ts'

type Fields = Map<number, bigint | Uint8Array>
type Generation = {
  id: string
  label: string
  response: string
  usage: Usage
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)

function record(stats: Diagnostics, key: string) {
  stats[key] = (stats[key] ?? 0) + 1
}

// Parse one protobuf level, skipping payloads by length. Do not decode arbitrary
// nested messages as strings. Values can include uint64 sentinels.
function fields(bytes: Uint8Array = new Uint8Array(0)): Fields {
  const result: Fields = new Map()
  let pos = 0
  function varint() {
    let value = 0n
    for (let shift = 0n; shift <= 63n; shift += 7n) {
      if (pos >= bytes.length) throw new RangeError('Truncated varint')
      const byte = bytes[pos++]!
      if (shift === 63n && byte > 1) throw new RangeError('Oversized varint')
      value |= BigInt(byte & 127) << shift
      if (byte < 128) return value
    }
    throw new RangeError('Invalid varint')
  }
  while (pos < bytes.length) {
    const key = Number(varint())
    const index = Math.floor(key / 8), wire = key % 8
    if (index < 1 || index > 0x1fffffff) throw new RangeError('Invalid field')
    if (wire === 0) {
      const value = varint()
      if (!result.has(index)) result.set(index, value)
      continue
    }
    const size = wire === 1 ? 8 : wire === 2 ? Number(varint()) : wire === 5 ? 4 : -1
    if (size < 0 || size > bytes.length - pos) throw new RangeError('Invalid wire payload')
    if (wire === 2 && !result.has(index)) result.set(index, bytes.subarray(pos, pos + size))
    pos += size
  }
  return result
}

function nested(parent: Fields, i: number) {
  const value = parent.get(i)
  return value instanceof Uint8Array ? value : undefined
}

function numeric(parent: Fields, i: number) {
  const value = parent.get(i)
  if (typeof value !== 'bigint') return 0
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Unsafe count')
  return Number(value)
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
function textField(parent: Fields, i: number) {
  const value = nested(parent, i)
  return value ? utf8.decode(value).trim() : ''
}

function timestamp(bytes?: Uint8Array) {
  const stamp = fields(bytes)
  const seconds = numeric(stamp, 1)
  const nanos = numeric(stamp, 2)
  if (!seconds || seconds > 253402300799 || nanos >= 1e9) return 0
  return seconds * 1000 + Math.floor(nanos / 1e6)
}

// Keep routing aliases local to this reader, never strip tiers generically.
function canonicalModel(id: string) {
  if (/^claude-opus-5[.-]5(?:-(?:low|medium|high|thinking))?$/.test(id)) return 'claude-opus-5-5'
  if (/^gemini-pro-(?:agent|default)$/.test(id)) return 'gemini-3.1-pro'
  return id
}

function scan(db: DatabaseSync, modified: number, stats: Diagnostics): CachedRecord[] {
  const has = (name: string) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
  if (!has('gen_metadata')) throw new Error('Missing generation table')
  let created = 0
  if (has('trajectory_metadata_blob')) {
    const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get()
    try {
      if (row?.data instanceof Uint8Array) created = timestamp(nested(fields(row.data), 2))
    } catch { record(stats, 'malformedSessionTime') }
  }
  const responses = new Map<string, number>(), indices = new Map<number, number>()
  if (has('steps')) {
    const steps = db.prepare('SELECT metadata FROM steps WHERE step_type = 15 AND metadata IS NOT NULL')
    for (const step of steps.iterate()) {
      if (!(step.metadata instanceof Uint8Array)) continue
      try {
        const payload = fields(step.metadata)
        const time = timestamp(nested(payload, 1))
        if (!time) continue
        const response = textField(fields(nested(payload, 9)), 11)
        if (response) responses.set(response, time)
        const meta = fields(nested(payload, 20))
        if (meta.has(3)) indices.set(numeric(meta, 3), time)
      } catch { record(stats, 'malformedSteps') }
    }
  }

  const models = new Set<string>()
  const labels = new Map<string, Set<string>>()
  const generations: Generation[] = []
  for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').iterate()) {
    record(stats, 'generations')
    try {
      if (!(row.data instanceof Uint8Array)) throw new Error('No blob')
      const chat = fields(nested(fields(row.data), 1))
      const id = canonicalModel(textField(chat, 19)), label = textField(chat, 21)
      if (label && !labels.has(label)) labels.set(label, new Set())
      if (id && id.toLowerCase() !== 'gemini-default') {
        models.add(id)
        labels.get(label)?.add(id)
      }
      const usage = fields(nested(chat, 4))
      const input = numeric(usage, 2), reasoning = numeric(usage, 9)
      const cacheRead = numeric(usage, 5), cacheWrite = numeric(usage, 4)
      const output = numeric(usage, 10) || Math.max(0, numeric(usage, 3) - reasoning)
      if (!(input || output || cacheRead || cacheWrite || reasoning)) {
        record(stats, 'noUsage')
        continue
      }
      const response = textField(usage, 11)
      let explicit = 0
      try { explicit = timestamp(nested(fields(nested(chat, 9)), 4)) }
      catch { record(stats, 'malformedGenerationTime') }
      const step = (response && responses.get(response)) || indices.get(Number(row.idx))
      const time = explicit || step || created || modified
      record(stats, explicit ? 'generationTime' : step ? 'stepTime' : created ? 'sessionTime' : 'fileTime')
      generations.push({ id, label, response, usage: {
        agent: 'antigravity', model: id, time, input, output, reasoning, cacheRead, cacheWrite, messages: 1
      } })
    } catch { record(stats, 'malformedGenerations') }
  }
  const sole = models.size === 1 && [...labels.values()].every(ids => ids.size === 1)
    ? [...models][0] : undefined
  for (const generation of generations) {
    const { id, label, usage } = generation
    if (id && id.toLowerCase() !== 'gemini-default') continue
    const options = labels.get(label)
    const sibling = label ? (options?.size === 1 ? [...options][0] : undefined) : sole
    const tier = /^Gemini 3\.5 Flash \((Low|Medium|High)\)$/.exec(label)?.[1]?.toLowerCase()
    usage.model = sibling || (tier && 'gemini-3.5-flash-' + (tier === 'low' ? 'extra-low' : tier)) || id || 'unknown'
    if (!sibling && !tier) record(stats, 'unresolvedModels')
  }
  return generations.map(({ response, usage }) => ({
    ...usage,
    dedupKey: response ? digest(response) : undefined
  }))
}

function scanFile(path: string, stats: Diagnostics) {
  const before = statSync(path)
  const hasJournal = () => !!statSync(path + '-journal', { throwIfNoEntry: false })
  const wal = statSync(path + '-wal', { throwIfNoEntry: false })
  // Do not let SQLite create WAL/SHM sidecars for a closed database. Reject
  // racing writes instead of returning an old main-file-only snapshot.
  if (hasJournal() || (wal && !statSync(path + '-shm', { throwIfNoEntry: false }))) {
    record(stats, 'unsafeSnapshots')
    throw new Error('Cannot establish read-only snapshot')
  }
  const source = wal ? path : pathToFileURL(path).href + '?immutable=1'
  const db = new DatabaseSync(source, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN')
    const data = scan(db, Math.floor(before.mtimeMs), stats)
    if (!wal) {
      const after = statSync(path)
      if (hasJournal() || statSync(path + '-wal', { throwIfNoEntry: false }) || before.ino !== after.ino ||
          before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
        record(stats, 'unsafeSnapshots')
        throw new Error('Source changed')
      }
    }
    record(stats, wal ? 'walSnapshots' : 'staticSnapshots')
    return data
  } finally {
    db.close()
  }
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

function hasSidecar(path: string) {
  return !!statSync(path + '-wal', { throwIfNoEntry: false }) ||
    !!statSync(path + '-journal', { throwIfNoEntry: false })
}

export const readAntigravity: Reader = async (home, options) => {
  const diagnostics: Diagnostics = {}
  const filesOut: { rows: CachedRecord[]; stats: Diagnostics }[] = []
  const activePaths = new Set<string>()
  const cache = options?.cache
  let hits = 0, misses = 0

  const directories = (path: string) => {
    try { return readdirSync(path, { withFileTypes: true }) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') record(diagnostics, 'unreadableDirectories')
      return []
    }
  }
  const providers = join(home, '.t3', 'userdata', 'providers', 'antigravity')
  const roots = [
    join(home, '.gemini', 'antigravity', 'conversations'),
    join(home, '.gemini', 'antigravity-cli', 'conversations'),
    ...directories(providers).filter(d => d.isDirectory()).map(d =>
      join(providers, d.name, 'antigravity-acp', 'conversations')).sort()
  ]

  for (const root of roots) {
    const files = directories(root).filter(d => d.isFile() && d.name.endsWith('.db')).map(d => d.name).sort()
    for (const file of files) {
      const path = join(root, file)
      activePaths.add(path)
      const stats: Diagnostics = { files: 1 }
      let sig: FileSignature
      try { sig = signatureOf(statSync(path)) }
      catch {
        mergeDiagnostics(diagnostics, stats)
        record(diagnostics, 'unreadableFiles')
        if (cache) misses++
        continue
      }

      const cacheable = !hasSidecar(path)
      let cached
      if (cache && cacheable) {
        try { cached = cache.get(path) } catch { cached = undefined }
      }
      if (cache && cacheable && cached && sameSignature(cached.sig, sig)) {
        hits++
        filesOut.push({ rows: cached.rows, stats: cached.stats })
        continue
      }

      if (cache) misses++
      try {
        const rows = scanFile(path, stats)
        if (cache && cacheable) {
          try { cache.set(path, { sig, rows, stats }) } catch { /* cache write failure degrades to cold scans */ }
        }
        filesOut.push({ rows, stats })
      } catch {
        mergeDiagnostics(diagnostics, stats)
        record(diagnostics, 'unreadableFiles')
      }
    }
  }

  const rows: Usage[] = []
  const seen = new Set<string>()
  for (const file of filesOut) {
    mergeDiagnostics(diagnostics, file.stats)
    for (const item of file.rows) {
      if (item.dedupKey) {
        if (seen.has(item.dedupKey)) {
          record(diagnostics, 'duplicates')
          continue
        }
        seen.add(item.dedupKey)
      } else record(diagnostics, 'noResponseId')
      rows.push(stripCache(item))
    }
  }

  if (cache) {
    try { cache.prune(activePaths) } catch { /* pruning failure does not affect reads */ }
    return { rows, diagnostics, cacheStats: { hits, misses } }
  }
  return { rows, diagnostics }
}
