import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { readCodex } from './codex.ts'
import type { CachedFile, FileCache } from './types.ts'

const at = '2026-01-01T00:00:00Z'
const event = (type: string, payload: object, timestamp = at) => ({ type, timestamp, payload })
const context = event('turn_context', { model: 'm' })
const meta = event('session_meta', { id: 'p' })
const usage = (input_tokens: number, output_tokens = 4) => ({
  input_tokens, output_tokens, cached_input_tokens: 3, reasoning_output_tokens: 1
})
const snapshot = (total_token_usage?: object, last_token_usage?: object) => event('event_msg', {
  type: 'token_count', info: { total_token_usage, last_token_usage }
})
const record = (input: number) => event('token_usage_record', { thread_id: 'p', usage: usage(input) })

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

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'codex-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const save = async (name: string, events: object[], dir = 'sessions') => {
    const root = join(home, '.codex', dir)
    await mkdir(root, { recursive: true })
    const data = Buffer.from(events.map(v => JSON.stringify(v)).join('\n'))
    await writeFile(join(root, name), name.endsWith('.zst') ? zstdCompressSync(data) : data)
  }
  return { home, save }
}

test('archive and live copies contribute once; cached input and reasoning are disjoint', async t => {
  const { home, save } = await fixture(t)
  const rows = [meta, context, snapshot(usage(500), usage(12)), snapshot(usage(500), usage(12))]
  await save('rollout-x.jsonl', rows)
  await save('rollout-x.jsonl.zst', rows, 'archived_sessions')
  const result = await readCodex(home)
  assert.deepEqual(result.rows, [{ agent: 'codex', model: 'm', time: Date.parse(at),
    input: 9, output: 3, cacheRead: 3, cacheWrite: 0, reasoning: 1, messages: 1 }])
  assert.equal(result.diagnostics.duplicates, 1)
})

test('later replay retains parent timestamp and child only adds its new response', async t => {
  const { home, save } = await fixture(t)
  const later = '2026-01-02T00:00:00Z'
  const baseline = snapshot(usage(10), usage(10))
  await save('rollout-2026-01-02.jsonl', [
    event('session_meta', { id: 'c', forked_from_id: 'p' }),
    event('turn_context', { model: 'm' }, later), baseline, snapshot(usage(20), usage(8))
  ], 'sessions/02')
  await save('rollout-2026-01-01.jsonl.zst', [meta, context, baseline], 'sessions/01')
  const { rows } = await readCodex(home)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].time, Date.parse(at))
  assert.equal(rows[1].input, 5)
})

test('fork gate skips inherited history and snapshots within inherited totals', async t => {
  const { home, save } = await fixture(t)
  await save('rollout-c.jsonl', [
    event('session_meta', { id: 'c', forked_from_id: 'p' }), snapshot(usage(100), usage(100)),
    context, snapshot(usage(50), usage(2)), snapshot(usage(120), usage(9))
  ])
  assert.deepEqual((await readCodex(home)).rows.map(r => r.input), [6])
})

test('pending records, non-advancing compactions and late confirmation count once', async t => {
  const { home, save } = await fixture(t)
  await save('rollout-r.jsonl', [
    meta, context, record(9), snapshot(usage(9), usage(9)),
    record(12), event('compacted', {}), snapshot(usage(9), usage(9)),
    snapshot(usage(21), usage(12)), record(17)
  ])
  assert.deepEqual((await readCodex(home)).rows.map(r => r.input), [6, 9])
})

test('cumulative-only messages, stale snapshots, damaged archives and malformed tails', async t => {
  const { home, save } = await fixture(t)
  await save('rollout-a.jsonl', [
    meta, context, snapshot(usage(1000)), snapshot(usage(999), usage(5)),
    snapshot(usage(1020)), snapshot(undefined, usage(4, 0))
  ])
  await writeFile(join(home, '.codex/sessions/rollout-b.jsonl.zst'), 'bad')
  await writeFile(join(home, '.codex/sessions/rollout-c.jsonl'), '{')
  const { rows, diagnostics } = await readCodex(home)
  assert.deepEqual(rows.map(r => r.input), [997, 20, 1])
  assert.equal(diagnostics.unreadable, 1)
  assert.equal(diagnostics.invalid, 1)
})

test('Codex FileCache hits, invalidates changed files, prunes deletions and stores only hashed keys', async t => {
  const { home, save } = await fixture(t)
  const secretMeta = event('session_meta', { id: 'secret-session' })
  await save('rollout-cache.jsonl', [secretMeta, context, snapshot(usage(10), usage(10))])
  const path = join(home, '.codex', 'sessions', 'rollout-cache.jsonl')
  const cache = memoryCache()

  const cold = await readCodex(home, { cache })
  assert.equal(cold.cacheStats?.misses, 1)
  assert.equal(cold.cacheStats?.hits, 0)
  assert.equal(cold.rows.length, 1)

  const hot = await readCodex(home, { cache })
  assert.equal(hot.cacheStats?.hits, 1)
  assert.equal(hot.cacheStats?.misses, 0)
  assert.deepEqual(comparable(hot), comparable(cold))

  const entry = cache.entries.get(path)
  assert.ok(entry)
  assert.ok(entry.rows.length > 0)
  assert.ok(entry.rows.every(row => typeof row.dedupKey === 'string' && /^[\da-f]{24}$/.test(row.dedupKey)))
  assert.ok(!JSON.stringify(entry.rows).includes('secret-session'))
  assert.ok(hot.rows.every(row => !('dedupKey' in row) && !('split' in row)))

  await appendFile(path, '\n' + JSON.stringify(snapshot(usage(20), usage(8))))
  const changed = await readCodex(home, { cache })
  assert.equal(changed.cacheStats?.misses, 1)
  assert.equal(changed.cacheStats?.hits, 0)
  assert.equal(changed.rows.length, 2)

  await rm(path, { force: true })
  const pruned = await readCodex(home, { cache })
  assert.equal(pruned.rows.length, 0)
  assert.deepEqual(cache.keys(), [])
})
