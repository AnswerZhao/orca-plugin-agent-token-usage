import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readClaude } from './claude.ts'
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

test('Claude combines split records and counts an advisor once across files at request start', async t => {
  const home = await mkdtemp(join(tmpdir(), 'usage-claude-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, '.claude', 'projects', 'x')
  await mkdir(dir, { recursive: true })
  const start = '2026-01-01T23:59:59Z'
  const request = { type: 'user', timestamp: start }
  const response = (usage: object) => ({ type: 'assistant', timestamp: '2026-01-02T00:00:01Z',
    requestId: 'r', message: { id: 'm', model: 'k3', usage } })
  const full = response({ input_tokens: 1, output_tokens: 4, cache_read_input_tokens: 99, iterations: [
    { type: 'message', input_tokens: 1 }, { type: 'advisor_message', model: 'claude-opus-5', input_tokens: 3 }
  ] })
  await writeFile(join(dir, 'a.jsonl'), [request, response({ input_tokens: 100 }), full].map(x => JSON.stringify(x)).join('\n'))
  await writeFile(join(dir, 'b.jsonl'), JSON.stringify(full) + '\n{"usage":')
  const { rows, diagnostics } = await readClaude(home)
  assert.equal(diagnostics.malformed, 1)
  assert.deepEqual(rows.map(r => [r.model, r.time, r.input, r.output, r.cacheRead, r.messages]), [
    ['kimi-k3', Date.parse(start), 1, 4, 99, 1], ['claude-opus-5', Date.parse(start), 3, 0, 0, 0]
  ])
})

test('Claude desktop avoids synthetic usage and keeps separate request IDs', async t => {
  const home = await mkdtemp(join(tmpdir(), 'usage-desktop-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, 'Library/Application Support/Claude/local-agent-mode-sessions/a/b/c/.claude/projects')
  await mkdir(dir, { recursive: true })
  const lines = ['<synthetic>', 'deepseek-v4-pro', 'deepseek-v4-pro'].map((model, i) => JSON.stringify({
    type: 'assistant', timestamp: '2026-01-02T00:00:01Z', requestId: String(i),
    message: { id: 'm', model, usage: { output_tokens: 1 } }
  }))
  await writeFile(join(dir, 'a.jsonl'), lines.join('\n'))
  const { rows, diagnostics } = await readClaude(home)
  assert.equal(rows.length, 2)
  assert.equal(diagnostics.synthetic, 1)
})

test('Claude FileCache hits, invalidates changed files, prunes deletions and stores only hashed keys', async t => {
  const home = await mkdtemp(join(tmpdir(), 'usage-claude-cache-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, '.claude', 'projects', 'x')
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'cache.jsonl')
  const start = '2026-01-01T23:59:59Z'
  const request = { type: 'user', timestamp: start }
  const response = (id: string, requestId: string, usage: object) => ({
    type: 'assistant', timestamp: '2026-01-02T00:00:01Z', requestId,
    message: { id, model: 'claude-sonnet-5-20260101', usage }
  })
  const first = response('secret-message', 'secret-request', {
    input_tokens: 7, output_tokens: 4, cache_read_input_tokens: 11, iterations: [
      { type: 'advisor_message', model: 'claude-opus-5', input_tokens: 3 }
    ]
  })
  await writeFile(path, [request, first].map(x => JSON.stringify(x)).join('\n'))
  const cache = memoryCache()

  const cold = await readClaude(home, { cache })
  assert.equal(cold.cacheStats?.misses, 1)
  assert.equal(cold.cacheStats?.hits, 0)
  assert.equal(cold.rows.length, 2)

  const hot = await readClaude(home, { cache })
  assert.equal(hot.cacheStats?.hits, 1)
  assert.equal(hot.cacheStats?.misses, 0)
  assert.deepEqual(comparable(hot), comparable(cold))

  const entry = cache.entries.get(path)
  assert.ok(entry)
  assert.equal(entry.rows.length, 2)
  assert.ok(entry.rows.every(row => typeof row.dedupKey === 'string' && /^[\da-f]{24}$/.test(row.dedupKey)))
  const serialized = JSON.stringify(entry.rows)
  assert.ok(!serialized.includes('secret-message'))
  assert.ok(!serialized.includes('secret-request'))
  assert.ok(hot.rows.every(row => !('dedupKey' in row) && !('split' in row)))

  await appendFile(path, '\n' + JSON.stringify(response('next-message', 'next-request', { output_tokens: 2 })))
  const changed = await readClaude(home, { cache })
  assert.equal(changed.cacheStats?.misses, 1)
  assert.equal(changed.cacheStats?.hits, 0)
  assert.equal(changed.rows.length, 3)

  await rm(path, { force: true })
  const pruned = await readClaude(home, { cache })
  assert.equal(pruned.rows.length, 0)
  assert.deepEqual(cache.keys(), [])
})
