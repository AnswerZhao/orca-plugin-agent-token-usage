import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { readDevin } from './devin.ts'
import type { CachedFile, FileCache } from './types.ts'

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

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'usage-devin-'))
  const root = join(home, '.local', 'share', 'devin', 'cli')
  mkdirSync(root, { recursive: true })
  const db = new DatabaseSync(join(root, 'sessions.db'))
  t.after(() => { db.close(); rmSync(home, { recursive: true, force: true }) })
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE sessions(id TEXT PRIMARY KEY, model TEXT);
    CREATE TABLE message_nodes(row_id INTEGER PRIMARY KEY, session_id TEXT, created_at INT, chat_message TEXT);
    INSERT INTO sessions VALUES ('a','adaptive'), ('b','default'), ('c','fusion-test');
  `)
  const stmt = db.prepare('INSERT INTO message_nodes(session_id,created_at,chat_message) VALUES(?,?,?)')
  function add(session: string, metadata: unknown, role = 'assistant') {
    stmt.run(session, 1700000000, JSON.stringify({ role, metadata }))
  }
  return { home, root, db, add }
}

test('Devin reads uncheckpointed WAL, attributes model per response, and deduplicates by session + request', async t => {
  const { home, db, add } = fixture(t)
  const usage = {
    request_id: 'r', generation_model: 'actual',
    metrics: { input_tokens: 10, output_tokens: 3, cache_read_tokens: 15, cache_creation_tokens: 4, total_time_ms: 100 }
  }
  add('a', usage, 'user')
  add('a', usage)
  add('a', usage)
  add('b', { ...usage, generation_model: 'Fusion' })
  add('c', { num_tokens: 5 })
  const { rows, diagnostics } = await readDevin(home)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0], {
    agent: 'devin-cli', model: 'actual', time: 1699999999900, input: 10,
    output: 3, cacheRead: 15, cacheWrite: 4, reasoning: 0, messages: 1
  })
  assert.equal(rows[1].model, 'default')
  assert.equal(diagnostics.duplicates, 1)
  assert.equal(diagnostics.missingModel, 1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM message_nodes').get()?.n, 5)
})

test('Devin preserves request-less rows, handles malformed data, and uses output fallback', async t => {
  const { home, db, add } = fixture(t)
  db.exec("INSERT INTO message_nodes(session_id,chat_message) VALUES('b','{')")
  add('b', { num_tokens: 20, metrics: { output_tokens: -1 } })
  add('b', { num_tokens: 20 })
  add('b', {})
  const { rows, diagnostics } = await readDevin(home)
  assert.deepEqual(rows.map(r => r.output), [20, 20])
  assert.equal(diagnostics.fallbackTokens, 2)
  assert.equal(diagnostics.malformed, 1)
  assert.equal(diagnostics.noUsage, 1)
})

test('Devin merges logs with SQLite and prefers latest node version and own timestamp', async t => {
  const { home, root, add } = fixture(t)
  add('b', { request_id: 'same', num_tokens: 3 })
  const dir = join(root, 'sessions', 'copy')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ id: 'b', model: 'from-meta' }))
  const log = ['same', 'new', 'new'].map((request_id, i) => JSON.stringify({
    kind: 'node', at: 1800000000,
    node: { id: i ? 1 : 0, message: { role: 'assistant', metadata: {
      request_id, num_tokens: i + 3, created_at: '2026-01-01T00:00:00Z'
    } } }
  }))
  writeFileSync(join(dir, 'log.jsonl'), log.join('\n'))
  const { rows, diagnostics } = await readDevin(home)
  assert.equal(diagnostics.duplicates, 1)
  assert.deepEqual(rows.map(r => r.output), [3, 5])
  assert.equal(rows[1].model, 'from-meta')
  assert.equal(rows[1].time, Date.UTC(2026, 0, 1))
})

test('Devin FileCache hits static sessions.db, invalidates changes, prunes deletions and hashes session keys', async t => {
  const home = mkdtempSync(join(tmpdir(), 'usage-devin-cache-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, '.local', 'share', 'devin', 'cli')
  mkdirSync(root, { recursive: true })
  const path = join(root, 'sessions.db')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE sessions(id TEXT PRIMARY KEY, model TEXT);
    CREATE TABLE message_nodes(row_id INTEGER PRIMARY KEY, session_id TEXT, created_at INT, chat_message TEXT);
    INSERT INTO sessions VALUES ('secret-session','session-model');
  `)
  const insert = db.prepare('INSERT INTO message_nodes(session_id,created_at,chat_message) VALUES(?,?,?)')
  insert.run('secret-session', 1700000000, JSON.stringify({ role: 'assistant', metadata: {
    request_id: 'secret-request', generation_model: 'actual',
    metrics: { input_tokens: 10, output_tokens: 3, total_time_ms: 100 }
  } }))
  db.close()
  const cache = memoryCache()

  const cold = await readDevin(home, { cache })
  assert.equal(cold.cacheStats?.misses, 1)
  assert.equal(cold.cacheStats?.hits, 0)
  assert.equal(cold.rows.length, 1)

  const hot = await readDevin(home, { cache })
  assert.equal(hot.cacheStats?.hits, 1)
  assert.equal(hot.cacheStats?.misses, 0)
  assert.deepEqual(comparable(hot), comparable(cold))

  const entry = cache.entries.get(path)
  assert.ok(entry)
  assert.ok(entry.rows.every(row => typeof row.dedupKey === 'string' && /^[\da-f]{24}$/.test(row.dedupKey)))
  const serialized = JSON.stringify(entry.rows)
  assert.ok(!serialized.includes('secret-session'))
  assert.ok(!serialized.includes('secret-request'))
  assert.ok(hot.rows.every(row => !('dedupKey' in row) && !('split' in row)))

  const update = new DatabaseSync(path)
  update.prepare('INSERT INTO message_nodes(session_id,created_at,chat_message) VALUES(?,?,?)')
    .run('secret-session', 1700000001, JSON.stringify({ role: 'assistant', metadata: {
      request_id: 'next-request', generation_model: 'actual', metrics: { output_tokens: 5 }
    } }))
  update.close()
  const changed = await readDevin(home, { cache })
  assert.equal(changed.cacheStats?.misses, 1)
  assert.equal(changed.cacheStats?.hits, 0)
  assert.equal(changed.rows.length, 2)

  rmSync(path)
  const pruned = await readDevin(home, { cache })
  assert.equal(pruned.rows.length, 0)
  assert.deepEqual(cache.keys(), [])
})

test('Devin log cache includes meta.json in the file signature', async t => {
  const home = mkdtempSync(join(tmpdir(), 'usage-devin-meta-cache-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, '.local', 'share', 'devin', 'cli')
  const dir = join(root, 'sessions', 'copy')
  mkdirSync(dir, { recursive: true })
  const metaPath = join(dir, 'meta.json')
  const logPath = join(dir, 'log.jsonl')
  writeFileSync(metaPath, JSON.stringify({ id: 'log-session', model: 'meta-model' }))
  writeFileSync(logPath, JSON.stringify({ kind: 'node', at: 1800000000, node: {
    id: 0, message: { role: 'assistant', metadata: { request_id: 'log-request', num_tokens: 3 } }
  } }))
  const cache = memoryCache()

  const cold = await readDevin(home, { cache })
  assert.equal(cold.cacheStats?.misses, 1)
  assert.equal(cold.rows[0].model, 'meta-model')
  const hot = await readDevin(home, { cache })
  assert.equal(hot.cacheStats?.hits, 1)
  assert.equal(hot.cacheStats?.misses, 0)
  assert.deepEqual(comparable(hot), comparable(cold))

  writeFileSync(metaPath, JSON.stringify({ id: 'log-session', model: 'meta-model-longer' }))
  const changed = await readDevin(home, { cache })
  assert.equal(changed.cacheStats?.misses, 1)
  assert.equal(changed.cacheStats?.hits, 0)
  assert.equal(changed.rows[0].model, 'meta-model-longer')
})

test('Devin does not read or write cache entries for sessions.db while a WAL sidecar exists', async t => {
  const { home, add } = fixture(t)
  add('b', { request_id: 'wal-request', num_tokens: 3 })
  const cache = memoryCache()
  const first = await readDevin(home, { cache })
  assert.equal(first.rows.length, 1)
  assert.equal(first.cacheStats?.misses, 1)
  assert.equal(first.cacheStats?.hits, 0)
  const second = await readDevin(home, { cache })
  assert.equal(second.cacheStats?.misses, 1)
  assert.equal(second.cacheStats?.hits, 0)
  assert.deepEqual(cache.keys(), [])
})
