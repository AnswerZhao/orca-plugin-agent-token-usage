import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { readAntigravity } from './antigravity.ts'
import type { CachedFile, FileCache } from './types.ts'

const sec = 1_790_000_000
const ide = '.gemini/antigravity/conversations'
const cli = '.gemini/antigravity-cli/conversations'
const t3 = '.t3/userdata/providers/antigravity/sample/antigravity-acp/conversations'

type MemoryCache = FileCache & { entries: Map<string, CachedFile> }
function memoryCache(): MemoryCache {
  const entries = new Map<string, CachedFile>()
  return {
    entries,
    get: path => entries.get(path),
    set: (path, entry) => { entries.set(path, entry) },
    delete: path => { entries.delete(path) },
    keys: () => [...entries.keys()],
    prune: activePaths => {
      let removed = 0
      for (const key of [...entries.keys()]) {
        if (!activePaths.has(key)) { entries.delete(key); removed++ }
      }
      return removed
    }
  }
}

const comparable = (result: { rows: unknown; diagnostics: unknown }) => ({
  rows: result.rows, diagnostics: result.diagnostics
})

function homeDir(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'agy-reader-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

function database(home: string, dir: string, name: string) {
  mkdirSync(join(home, dir), { recursive: true })
  const db = new DatabaseSync(join(home, dir, name))
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(step_type INTEGER, metadata BLOB); CREATE TABLE trajectory_metadata_blob(data BLOB)')
  return db
}

function varint(n: number): Buffer {
  const bytes: number[] = []
  while (n >= 128) {
    bytes.push((n % 128) + 128)
    n = Math.floor(n / 128)
  }
  return Buffer.from([...bytes, n])
}

function proto(values: Record<number, string | Buffer | number>) {
  return Buffer.concat(Object.entries(values).flatMap(([key, v]) => {
    const tag = Number(key) * 8
    if (typeof v === 'number') return [varint(tag), varint(v)]
    const b = Buffer.from(v)
    return [varint(tag + 2), varint(b.length), b]
  }))
}

function generation(response: string, model = 'test-id', label = 'Test Label', seconds = 0) {
  const tokens = proto({ 1: 999, 2: 50, 3: 27, 4: 6, 5: 1000, 9: 15, 11: response })
  const time = seconds ? proto({ 4: proto({ 1: seconds, 2: 123_000_000 }) }) : Buffer.alloc(0)
  return proto({ 1: proto({ 4: tokens, 9: time, 19: model, 21: label }) })
}

test('Antigravity deduplicates IDs across IDE, CLI and T3, preserving anonymous generations', async t => {
  const home = homeDir(t)
  for (const root of [ide, cli, t3]) {
    const db = database(home, root, 'sample.db')
    const insert = db.prepare('INSERT INTO gen_metadata VALUES (?,?)')
    insert.run(0, generation('shared', 'claude-opus-5-5-high', 'Example', sec))
    insert.run(1, generation('', 'gemini-default', 'Example', sec))
    db.close()
  }
  const { rows, diagnostics } = await readAntigravity(home)
  assert.equal(diagnostics.duplicates, 2)
  assert.equal(diagnostics.noResponseId, 3)
  assert.equal(rows.length, 4)
  for (const row of rows) {
    assert.deepEqual(row, {
      agent: 'antigravity', time: sec * 1000 + 123, model: 'claude-opus-5-5', messages: 1,
      input: 50, cacheRead: 1000, cacheWrite: 6, output: 12, reasoning: 15
    })
  }
})

test('Antigravity sees committed WAL frames, excludes uncommitted rows and recovers step times', async t => {
  const home = homeDir(t)
  const db = database(home, cli, 'live.db')
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
  try {
    const insert = db.prepare('INSERT INTO gen_metadata VALUES (?,?)')
    const step = db.prepare('INSERT INTO steps VALUES (15,?)')
    insert.run(0, generation('r'))
    insert.run(1, generation('r2'))
    step.run(proto({ 1: proto({ 1: sec }), 9: proto({ 11: 'r' }) }))
    step.run(proto({ 1: proto({ 1: sec + 1 }), 20: proto({ 3: 1 }) }))
    db.exec('BEGIN IMMEDIATE')
    insert.run(2, generation('pending'))
    const walPath = join(home, cli, 'live.db-wal')
    const before = statSync(walPath)
    assert.ok(before.size > 0)
    const { rows, diagnostics } = await readAntigravity(home)
    assert.equal(diagnostics.stepTime, 2)
    assert.deepEqual(rows.map(r => r.time), [sec * 1000, (sec + 1) * 1000])
    assert.equal(statSync(walPath).mtimeMs, before.mtimeMs)
  } finally { db.close() }
})

test('Antigravity reports malformed data, does not guess ambiguous labels or create sidecars', async t => {
  const home = homeDir(t)
  const db = database(home, cli, 'closed.db')
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?)').run(proto({ 2: proto({ 1: sec }) }))
  const insert = db.prepare('INSERT INTO gen_metadata VALUES (?,?)')
  insert.run(0, generation('a', 'm1'))
  insert.run(1, generation('b', 'm2'))
  insert.run(2, generation('c', ''))
  insert.run(3, Buffer.from([0x0a, 0x80]))
  insert.run(4, proto({ 1: proto({ 4: proto({ 1: 123 }) }) }))
  db.close()
  writeFileSync(join(home, cli, 'bad.db'), Buffer.from('invalid db'))
  const { rows, diagnostics } = await readAntigravity(home)
  assert.deepEqual(rows.map(r => r.model), ['m1', 'm2', 'unknown'])
  assert.ok(rows.every(r => r.time === sec * 1000))
  assert.equal(diagnostics.malformedGenerations, 1)
  assert.equal(diagnostics.noUsage, 1)
  assert.equal(diagnostics.unreadableFiles, 1)
  assert.equal(diagnostics.unresolvedModels, 1)
  assert.deepEqual(readdirSync(join(home, cli)).sort(), ['bad.db', 'closed.db'])
})

test('Antigravity rejects journal and orphan WAL snapshots without creating sidecars', async t => {
  const home = homeDir(t)
  const journalDb = database(home, cli, 'journal.db')
  journalDb.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(0, generation('j'))
  journalDb.close()
  writeFileSync(join(home, cli, 'journal.db-journal'), Buffer.from('hot'))

  const orphanWalDb = database(home, cli, 'orphan.db')
  orphanWalDb.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(0, generation('w'))
  orphanWalDb.close()
  writeFileSync(join(home, cli, 'orphan.db-wal'), Buffer.from('wal'))

  const { rows, diagnostics } = await readAntigravity(home)
  assert.equal(rows.length, 0)
  assert.equal(diagnostics.files, 2)
  assert.equal(diagnostics.unsafeSnapshots, 2)
  assert.equal(diagnostics.unreadableFiles, 2)
  assert.deepEqual(
    readdirSync(join(home, cli)).sort(),
    ['journal.db', 'journal.db-journal', 'orphan.db', 'orphan.db-wal']
  )
})

test('Antigravity handles protobuf edge cases, model aliases, fileTime fallback and directory errors', async t => {
  const home = homeDir(t)
  // Place a regular file at the IDE conversations path to trigger ENOTDIR.
  mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true })
  writeFileSync(join(home, ide), 'not-a-directory')

  const db = database(home, cli, 'edges.db')
  const insert = db.prepare('INSERT INTO gen_metadata VALUES (?,?)')
  // Uint64 max sentinel (10 bytes) as explicit timestamp seconds -> malformedGenerationTime, falls back to fileTime.
  const sentinel = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01])
  const badTime = proto({ 1: proto({
    4: proto({ 2: 10, 3: 5, 11: 't1' }),
    9: proto({ 4: Buffer.concat([Buffer.from([0x08]), sentinel]) }),
    19: 'gemini-pro-agent',
    21: 'Pro'
  }) })
  insert.run(0, badTime)
  // Gemini 3.5 Flash (Low) tier mapping when id is gemini-default.
  insert.run(1, generation('t2', 'gemini-default', 'Gemini 3.5 Flash (Low)'))
  // Invalid UTF-8 in model id -> malformedGenerations.
  insert.run(2, proto({ 1: proto({ 4: proto({ 2: 1, 11: 'bad-utf8' }), 19: Buffer.from([0xff, 0xfe]) }) }))
  // Uint64 sentinel in token count -> malformedGenerations.
  insert.run(3, proto({ 1: proto({ 4: Buffer.concat([Buffer.from([0x10]), sentinel]) }) }))
  // Unsupported wire type (wire type 3 = start group for field 1) -> malformedGenerations.
  insert.run(4, Buffer.from([0x0b]))
  db.close()

  const expectedMtime = Math.floor(statSync(join(home, cli, 'edges.db')).mtimeMs)
  const { rows, diagnostics } = await readAntigravity(home)
  assert.deepEqual(rows.map(r => r.model), ['gemini-3.1-pro', 'gemini-3.5-flash-extra-low'])
  assert.ok(rows.every(r => r.time === expectedMtime))
  assert.equal(diagnostics.unreadableDirectories, 1)
  assert.equal(diagnostics.malformedGenerationTime, 1)
  assert.equal(diagnostics.malformedGenerations, 3)
  assert.equal(diagnostics.fileTime, 2)
})

test('Antigravity FileCache hits static databases, invalidates changes, prunes deletions and hashes response IDs', async t => {
  const home = homeDir(t)
  const db = database(home, cli, 'cache.db')
  db.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(0, generation('secret-response', 'cache-model', 'Cache', sec))
  db.close()
  const path = join(home, cli, 'cache.db')
  const cache = memoryCache()

  const cold = await readAntigravity(home, { cache })
  assert.equal(cold.cacheStats?.misses, 1)
  assert.equal(cold.cacheStats?.hits, 0)
  assert.equal(cold.rows.length, 1)

  const hot = await readAntigravity(home, { cache })
  assert.equal(hot.cacheStats?.hits, 1)
  assert.equal(hot.cacheStats?.misses, 0)
  assert.deepEqual(comparable(hot), comparable(cold))

  const entry = cache.entries.get(path)
  assert.ok(entry)
  assert.ok(entry.rows.every(row => typeof row.dedupKey === 'string' && /^[\da-f]{24}$/.test(row.dedupKey)))
  assert.ok(!JSON.stringify(entry.rows).includes('secret-response'))
  assert.ok(hot.rows.every(row => !('dedupKey' in row) && !('split' in row)))

  const update = new DatabaseSync(path)
  update.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(1, generation('next-response', 'cache-model', 'Cache', sec))
  update.close()
  const changed = await readAntigravity(home, { cache })
  assert.equal(changed.cacheStats?.misses, 1)
  assert.equal(changed.cacheStats?.hits, 0)
  assert.equal(changed.rows.length, 2)

  rmSync(path)
  const pruned = await readAntigravity(home, { cache })
  assert.equal(pruned.rows.length, 0)
  assert.deepEqual(cache.keys(), [])
})

test('Antigravity does not read or write cache entries for databases with WAL sidecars', async t => {
  const home = homeDir(t)
  const db = database(home, cli, 'wal-cache.db')
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
  try {
    db.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(0, generation('wal-response', 'cache-model', 'Cache', sec))
    const cache = memoryCache()
    const first = await readAntigravity(home, { cache })
    assert.equal(first.rows.length, 1)
    assert.equal(first.cacheStats?.misses, 1)
    assert.equal(first.cacheStats?.hits, 0)
    const second = await readAntigravity(home, { cache })
    assert.equal(second.cacheStats?.misses, 1)
    assert.equal(second.cacheStats?.hits, 0)
    assert.deepEqual(cache.keys(), [])
  } finally { db.close() }
})
