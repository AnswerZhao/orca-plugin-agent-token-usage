import { createHash } from 'node:crypto'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { Agent, CachedFile, FileCache, FileSignature } from './types.ts'

export const CACHE_SCHEMA_VERSION = 2

const AGENT_IDS = ['codex', 'claude', 'antigravity', 'devin-cli', 'pi'] as const satisfies readonly Agent[]
const MAX_CACHE_OUTPUT_BYTES = 64 * 1024 * 1024

export type ReaderCacheBundle = {
  forAgent(agent: Agent): FileCache
  serialize(): string
  entryCount(): number
  byteEstimate(): number
}

export function hashDedupKey(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 24)
}

export function statSignature(
  stat: { size: number; mtimeMs: number; ctimeMs: number; ino: number },
  wal?: string
): FileSignature {
  const signature: FileSignature = {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino
  }
  if (wal !== undefined) signature.wal = wal
  return signature
}

export function signatureEquals(a: FileSignature, b: FileSignature): boolean {
  return a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.ino === b.ino &&
    (a.wal ?? '') === (b.wal ?? '')
}

export function createFileCache(initial?: Record<string, CachedFile>): FileCache {
  const entries = new Map<string, CachedFile>(Object.entries(initial ?? {}))
  return {
    get(path) {
      return entries.get(path)
    },
    set(path, entry) {
      entries.set(path, entry)
    },
    delete(path) {
      entries.delete(path)
    },
    keys() {
      return [...entries.keys()]
    },
    prune(activePaths) {
      let removed = 0
      for (const path of [...entries.keys()]) {
        if (activePaths.has(path)) continue
        entries.delete(path)
        removed++
      }
      return removed
    }
  }
}

function cachePayload(caches: Map<Agent, FileCache>): unknown {
  const agents: Record<string, Record<string, CachedFile>> = {}
  for (const agent of AGENT_IDS) {
    const files: Record<string, CachedFile> = {}
    const cache = caches.get(agent)!
    for (const path of cache.keys()) {
      const entry = cache.get(path)
      if (entry) files[path] = entry
    }
    agents[agent] = files
  }
  return { version: CACHE_SCHEMA_VERSION, agents }
}

export function createCacheBundle(): ReaderCacheBundle {
  const caches = new Map<Agent, FileCache>()
  for (const agent of AGENT_IDS) caches.set(agent, createFileCache())

  return {
    forAgent(agent) {
      return caches.get(agent)!
    },
    serialize() {
      return gzipSync(JSON.stringify(cachePayload(caches))).toString('base64')
    },
    entryCount() {
      let count = 0
      for (const cache of caches.values()) count += cache.keys().length
      return count
    },
    byteEstimate() {
      return Buffer.byteLength(this.serialize(), 'utf8')
    }
  }
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function validSignature(value: unknown): value is FileSignature {
  const signature = objectRecord(value)
  if (!signature) return false
  return finiteNumber(signature.size) &&
    finiteNumber(signature.mtimeMs) &&
    finiteNumber(signature.ctimeMs) &&
    finiteNumber(signature.ino) &&
    (signature.wal === undefined || typeof signature.wal === 'string')
}

function validDiagnostics(value: unknown): boolean {
  const stats = objectRecord(value)
  if (!stats) return false
  return Object.values(stats).every(finiteNumber)
}

function validCachedRecord(value: unknown): boolean {
  const row = objectRecord(value)
  if (!row) return false
  return typeof row.agent === 'string' &&
    (AGENT_IDS as readonly string[]).includes(row.agent) &&
    typeof row.model === 'string' &&
    finiteNumber(row.time) &&
    finiteNumber(row.input) &&
    finiteNumber(row.output) &&
    finiteNumber(row.cacheRead) &&
    finiteNumber(row.cacheWrite) &&
    finiteNumber(row.reasoning) &&
    finiteNumber(row.messages) &&
    (row.workspace === undefined || typeof row.workspace === 'string') &&
    (row.dedupKey === undefined || typeof row.dedupKey === 'string') &&
    (row.split === undefined || typeof row.split === 'boolean')
}

function validCachedFile(value: unknown): value is CachedFile {
  const entry = objectRecord(value)
  if (!entry) return false
  return validSignature(entry.sig) &&
    Array.isArray(entry.rows) &&
    entry.rows.every(validCachedRecord) &&
    validDiagnostics(entry.stats)
}

export function deserializeCacheBundle(packed: unknown): { bundle: ReaderCacheBundle; restored: boolean } {
  const fallback = () => ({ bundle: createCacheBundle(), restored: false })
  if (typeof packed !== 'string' || packed.length === 0) return fallback()

  try {
    const inflated = gunzipSync(Buffer.from(packed, 'base64'), { maxOutputLength: MAX_CACHE_OUTPUT_BYTES })
    const parsed = objectRecord(JSON.parse(inflated.toString('utf8')))
    if (!parsed || parsed.version !== CACHE_SCHEMA_VERSION) return fallback()
    const agents = objectRecord(parsed.agents)
    if (!agents) return fallback()

    const bundle = createCacheBundle()
    for (const agent of AGENT_IDS) {
      const files = objectRecord(agents[agent])
      if (!files) return fallback()
      const cache = bundle.forAgent(agent)
      for (const [path, entry] of Object.entries(files)) {
        if (!validCachedFile(entry)) return fallback()
        cache.set(path, entry)
      }
    }
    return { bundle, restored: true }
  } catch {
    return fallback()
  }
}
