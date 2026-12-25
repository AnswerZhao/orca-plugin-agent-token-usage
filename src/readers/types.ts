export type Agent = 'codex' | 'claude' | 'antigravity' | 'devin-cli' | 'pi'

export type Usage = {
  agent: Agent
  model: string
  time: number // UTC epoch milliseconds
  input: number // excludes cache
  output: number // excludes reasoning
  cacheRead: number
  cacheWrite: number
  reasoning: number
  messages: number
  workspace?: string
}

export type Diagnostics = Record<string, number>

export type CachedRecord = Usage & {
  /** SHA-256 truncated hex key for cross-file deduplication; never raw content. */
  dedupKey?: string
  /** Reader-specific flag (e.g. Claude split vs unsplit input snapshot). */
  split?: boolean
}

export type FileSignature = {
  size: number
  mtimeMs: number
  ctimeMs: number
  ino: number
  /** Extra signature for sidecars such as SQLite WAL or companion meta.json. */
  wal?: string
}

export type CachedFile = {
  sig: FileSignature
  rows: CachedRecord[]
  stats: Diagnostics
}

export type FileCache = {
  get(path: string): CachedFile | undefined
  set(path: string, entry: CachedFile): void
  delete(path: string): void
  keys(): string[]
  /** Remove cached paths absent from activePaths. Returns removed entry count. */
  prune(activePaths: Set<string>): number
}

export type ReaderOptions = {
  cache?: FileCache
}

export type CacheStats = {
  hits: number
  misses: number
}

export type Result = {
  rows: Usage[]
  diagnostics: Diagnostics
  cacheStats?: CacheStats
}

export type Reader = (home: string, options?: ReaderOptions) => Promise<Result>
