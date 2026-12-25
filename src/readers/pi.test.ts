import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { readPi } from './pi.ts'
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
  rows: result.rows,
  diagnostics: result.diagnostics
})

function usage(overrides: Record<string, unknown> = {}) {
  return {
    input: 10,
    output: 8,
    cacheRead: 20,
    cacheWrite: 2,
    cacheWrite1h: 4,
    reasoning: 3,
    totalTokens: 40,
    ...overrides
  }
}

function assistant(overrides: Record<string, unknown> = {}, message: Record<string, unknown> = {}) {
  return {
    type: 'message',
    id: 'entry-1',
    parentId: 'parent-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    ...overrides,
    message: {
      role: 'assistant',
      provider: 'PiProvider',
      model: 'PiProvider/Upper-Model',
      responseId: 'response-secret-1',
      timestamp: Date.parse('2026-01-01T00:00:00.000Z'),
      stopReason: 'stop',
      usage: usage(),
      content: [{ type: 'text', text: '敏感会话正文 secret-content' }],
      ...message
    }
  }
}

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'pi-reader-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, '.pi', 'agent', 'sessions')
  const save = async (name: string, events: Array<object | string>, subdir = 'a') => {
    const dir = join(root, subdir)
    await mkdir(dir, { recursive: true })
    const path = join(dir, name)
    await writeFile(path, events.map((event) => typeof event === 'string' ? event : JSON.stringify(event)).join('\n') + '\n')
    return path
  }
  return { home, root, save }
}

test('splits reasoning out of output, preserves zero-token usage rows and normalizes models', async t => {
  const { home, save } = await fixture(t)
  await save('usage.jsonl', [
    { type: 'session', id: 'session-secret', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/repo/pi-app' },
    assistant(),
    assistant({ id: 'entry-zero' }, {
      model: 'MiniMax-M4', responseId: 'response-zero', usage: usage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, totalTokens: 0 })
    }),
    { type: 'message', id: 'user-1', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: 'ignored' } }
  ])

  const result = await readPi(home)
  assert.equal(result.rows.length, 2)
  assert.deepEqual(result.rows[0], {
    agent: 'pi',
    model: 'upper-model',
    time: Date.parse('2026-01-01T00:00:00.000Z'),
    input: 10,
    output: 5,
    cacheRead: 20,
    cacheWrite: 2,
    reasoning: 3,
    messages: 1,
    workspace: '/repo/pi-app'
  })
  assert.equal(result.rows[1].model, 'minimax-m4')
  assert.equal(result.rows[1].messages, 1)
  assert.equal(result.rows[1].input + result.rows[1].output + result.rows[1].cacheRead + result.rows[1].cacheWrite + result.rows[1].reasoning, 0)
  assert.equal(result.diagnostics.files, 1)
})

test('model_change fallback fills missing message model and unresolved model is diagnostic', async t => {
  const { home, save } = await fixture(t)
  await save('models.jsonl', [
    { type: 'model_change', id: 'mc-1', timestamp: '2026-01-01T00:00:00.000Z', provider: 'deepseek', modelId: 'DeepSeek/DeepSeek-V4.1-Flash-1017' },
    assistant({ id: 'fallback', timestamp: '2026-01-01T00:00:00.000Z' }, { model: undefined, responseId: 'response-fallback' }),
    assistant({ id: 'override', timestamp: '2026-01-01T00:01:00.000Z' }, { model: 'GPT-6.1-SOL', responseId: 'response-override' })
  ])
  await save('missing.jsonl', [
    assistant({ id: 'missing-model' }, { model: undefined, responseId: 'response-missing-model' })
  ], 'b')

  const result = await readPi(home)
  assert.equal(result.rows.length, 2)
  assert.equal(result.rows.find((row) => row.time === Date.parse('2026-01-01T00:00:00.000Z'))?.model, 'deepseek-v4.1-flash-1017')
  assert.equal(result.rows.find((row) => row.time === Date.parse('2026-01-01T00:01:00.000Z'))?.model, 'gpt-6.1-sol')
  assert.equal(result.diagnostics.missingModel, 1)
})

test('deduplicates responseId and entry id across files without exposing raw keys', async t => {
  const { home, save } = await fixture(t)
  const original = assistant()
  const sameResponse = assistant({ id: 'different-entry' })
  const entryOriginal = assistant({ id: 'entry-only' }, { responseId: undefined })
  const sameEntry = assistant({ id: 'entry-only' }, { responseId: undefined })
  await save('first.jsonl', [original, entryOriginal], 'a')
  await save('second.jsonl', [sameResponse], 'b')
  await save('third.jsonl', [sameEntry], 'c')

  const result = await readPi(home)
  assert.equal(result.rows.length, 2)
  assert.equal(result.diagnostics.duplicates, 2)
})

test('timestamp falls back from entry timestamp to message timestamp then file mtime', async t => {
  const { home, save } = await fixture(t)
  const messageTime = Date.parse('2026-01-02T03:04:05.000Z')
  const entryTime = Date.parse('2026-01-04T05:06:07.000Z')
  const preferred = assistant({ id: 'entry-preferred', timestamp: '2026-01-04T05:06:07.000Z' }, { timestamp: messageTime, responseId: 'time-entry' })
  const noEntry = assistant({ id: 'no-entry-time', timestamp: 'not-a-date' }, { timestamp: messageTime, responseId: 'time-message' })
  const noTimes = assistant({ id: 'no-times', timestamp: 'not-a-date' }, { timestamp: undefined, responseId: 'time-file' })
  const path = await save('times.jsonl', [preferred, noEntry, noTimes])
  const mtime = new Date('2026-01-03T04:05:06.000Z')
  await utimes(path, mtime, mtime)

  const result = await readPi(home)
  assert.equal(result.rows.length, 3)
  assert.ok(result.rows.some((row) => row.time === entryTime))
  assert.equal(result.rows.filter((row) => row.time === messageTime).length, 1)
  assert.ok(result.rows.some((row) => row.time === Math.trunc(mtime.getTime())))
})

test('malformed lines and assistant messages without usage are diagnosed', async t => {
  const { home, save } = await fixture(t)
  await save('bad.jsonl', [
    '{bad json',
    assistant({ id: 'no-usage' }, { usage: undefined, responseId: 'no-usage-response' }),
    assistant({ id: 'kept' }, { responseId: 'kept-response' })
  ])

  const result = await readPi(home)
  assert.equal(result.rows.length, 1)
  assert.equal(result.diagnostics.malformed, 1)
  assert.equal(result.diagnostics.missing, 1)
})

test('missing sessions root is absent rather than unreadable', async t => {
  const home = await mkdtemp(join(tmpdir(), 'pi-reader-empty-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const result = await readPi(home)
  assert.equal(result.rows.length, 0)
  assert.equal(result.diagnostics.absent, 1)
  assert.equal(result.diagnostics.unreadable, 0)
})

test('Pi FileCache hits, invalidates changed files, prunes deletions and stores only hashed keys', async t => {
  const { home, save } = await fixture(t)
  const path = await save('cache.jsonl', [
    { type: 'session', id: 'session-secret', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/repo/pi-app' },
    assistant()
  ])
  const cache = memoryCache()

  const cold = await readPi(home, { cache })
  assert.equal(cold.cacheStats?.misses, 1)
  assert.equal(cold.cacheStats?.hits, 0)
  assert.equal(cold.rows.length, 1)

  const hot = await readPi(home, { cache })
  assert.equal(hot.cacheStats?.hits, 1)
  assert.equal(hot.cacheStats?.misses, 0)
  assert.deepEqual(comparable(hot), comparable(cold))

  const entry = cache.entries.get(path)
  assert.ok(entry)
  assert.equal(entry.rows.length, 1)
  assert.match(entry.rows[0].dedupKey ?? '', /^[0-9a-f]{24}$/)
  const cachedJson = JSON.stringify(entry.rows)
  assert.equal(cachedJson.includes('response-secret-1'), false)
  assert.equal(cachedJson.includes('entry-1'), false)
  assert.equal(cachedJson.includes('secret-content'), false)
  assert.equal(cachedJson.includes('session-secret'), false)
  assert.ok(hot.rows.every((row) => !('dedupKey' in row) && !('split' in row)))

  await appendFile(path, JSON.stringify(assistant({ id: 'entry-2' }, { responseId: 'response-2' })) + '\n')
  const changed = await readPi(home, { cache })
  assert.equal(changed.cacheStats?.misses, 1)
  assert.equal(changed.cacheStats?.hits, 0)
  assert.equal(changed.rows.length, 2)

  await rm(path, { force: true })
  const pruned = await readPi(home, { cache })
  assert.equal(pruned.rows.length, 0)
  assert.deepEqual(cache.keys(), [])
})
