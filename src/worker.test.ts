import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue } from 'orca'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { buildPulseData, buildSnapshot, emptyCounts, isoWeekKey } from './usage.ts'
import { fixturePulse, missingPulse } from './fixture.ts'
import { createCacheBundle } from './readers/cache.ts'
import { collectPulse, collectUsage, encodePanelSnapshot, historyDates, pulseDates } from './worker.ts'
import * as main from './worker'

type NativeTimings = { cacheStats?: { hits: number; misses: number } }

function cacheTimings(data: { timings: unknown }): NativeTimings['cacheStats'] {
  return (data.timings as NativeTimings).cacheStats
}

function withoutVolatile<T extends { generatedAt: unknown; timings: unknown }>(data: T): Omit<T, 'generatedAt' | 'timings'> {
  const { generatedAt: _generatedAt, timings: _timings, ...stable } = data
  return stable
}

async function writeClaudeFixture(home: string): Promise<void> {
  const dir = join(home, '.claude', 'projects', 'worker-test')
  await mkdir(dir, { recursive: true })
  const now = Date.now()
  const lines = [
    { type: 'user', timestamp: new Date(now - 1000).toISOString() },
    {
      type: 'assistant',
      timestamp: new Date(now).toISOString(),
      requestId: 'worker-request',
      message: {
        id: 'worker-message',
        model: 'claude-sonnet-5-20260101',
        usage: {
          input_tokens: 7,
          output_tokens: 4,
          cache_read_input_tokens: 11,
          cache_creation_input_tokens: 2
        }
      }
    }
  ]
  await writeFile(join(dir, 'worker.jsonl'), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
}

async function writeLargeClaudeFixture(home: string): Promise<void> {
  const dir = join(home, '.claude', 'projects', 'worker-test')
  await mkdir(dir, { recursive: true })
  const now = Date.now()
  const lines = Array.from({ length: 700 }, (_, index) => JSON.stringify({
    type: 'assistant',
    timestamp: new Date(now + index).toISOString(),
    requestId: `large-worker-request-${index}`,
    message: {
      id: `large-worker-message-${index}`,
      model: randomBytes(500).toString('hex'),
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 1,
        cache_creation_input_tokens: 1
      }
    }
  }))
  await writeFile(join(dir, 'worker.jsonl'), `${lines.join('\n')}\n`)
}

function readerCacheChunkKeys(storage: Record<string, unknown>): string[] {
  return Object.keys(storage)
    .filter((key) => key.startsWith('reader-cache-v1:chunk:'))
    .sort((a, b) => Number(a.slice('reader-cache-v1:chunk:'.length)) - Number(b.slice('reader-cache-v1:chunk:'.length)))
}

function packedReaderCacheChunks(storage: Record<string, unknown>): string {
  return readerCacheChunkKeys(storage).map((key) => storage[key]).join('')
}

async function withHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.HOME
  process.env.HOME = home
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.HOME
    else process.env.HOME = previous
  }
}

test('uses model rows for totals and graph rows for periods', () => {
  const snapshot = buildSnapshot({
    graph: {
      contributions: [
        {
          date: '2026-12-18',
          clients: [
            {
              client: 'codex',
              modelId: 'gpt-test',
              providerId: 'openai',
              tokens: { input: 10, output: 2, cacheRead: 20, cacheWrite: 3, reasoning: 1 },
              messages: 2
            }
          ]
        }
      ]
    },
    workspaceModels: {
      entries: [
        {
          client: 'codex',
          workspaceKey: '/repo/app',
          workspaceLabel: 'app',
          model: 'gpt-test',
          provider: 'openai',
          input: 10,
          output: 2,
          cacheRead: 20,
          cacheWrite: 3,
          reasoning: 1,
          messageCount: 2
        }
      ]
    },
    range: { preset: 'week', label: '最近 7 天' },
    sources: {
      codex: { exists: true, paths: [], detail: 'ok' },
      claude: { exists: true, paths: [], detail: 'ok' },
      antigravity: { exists: false, paths: [], detail: 'missing db' },
      'devin-cli': { exists: true, paths: [], detail: 'ok' },
      pi: { exists: true, paths: [], detail: 'ok' }
    },
    tokscaleVersion: '4.25.0',
    tokscalePath: '/opt/homebrew/bin/tokscale',
    warnings: [],
    diagnostics: [],
    generatedAt: 1,
    timings: { totalMs: 1 }
  })

  const codex = snapshot.agents.find((agent) => agent.id === 'codex')
  assert.equal(codex?.counts.input, 10)
  assert.equal(codex?.counts.total, 36)
  assert.equal(snapshot.models[0]?.model, 'gpt-test')
  assert.equal(snapshot.days[0]?.period, '2026-12-18')
  assert.equal(snapshot.weeks[0]?.period, '2026-W51')
  assert.equal(snapshot.agents.find((agent) => agent.id === 'antigravity')?.status, 'missing')
})

test('combines Antigravity clients into one agent while preserving client totals', () => {
  const snapshot = buildSnapshot({
    graph: {
      contributions: [
        {
          date: '2026-12-18',
          clients: [
            {
              client: 'antigravity-extension',
              modelId: 'gemini-test',
              providerId: 'google',
              tokens: { input: 10, output: 2, cacheRead: 20, cacheWrite: 0, reasoning: 0 },
              messages: 2
            },
            {
              client: 'antigravity-cli',
              modelId: 'gemini-test',
              providerId: 'google',
              tokens: { input: 30, output: 4, cacheRead: 40, cacheWrite: 0, reasoning: 0 },
              messages: 3
            }
          ]
        }
      ]
    },
    workspaceModels: {
      entries: [
        {
          client: 'antigravity-extension',
          workspaceKey: '/repo/app',
          workspaceLabel: 'app',
          model: 'gemini-test',
          provider: 'google',
          input: 10,
          output: 2,
          cacheRead: 20,
          cacheWrite: 0,
          reasoning: 0,
          messageCount: 2
        },
        {
          client: 'antigravity-cli',
          workspaceKey: '/repo/app',
          workspaceLabel: 'app',
          model: 'gemini-test',
          provider: 'google',
          input: 30,
          output: 4,
          cacheRead: 40,
          cacheWrite: 0,
          reasoning: 0,
          messageCount: 3
        }
      ]
    },
    range: { preset: 'week', label: '最近 7 天' },
    sources: {
      codex: { exists: true, paths: [], detail: 'ok' },
      claude: { exists: true, paths: [], detail: 'ok' },
      antigravity: { exists: true, paths: [], detail: 'ok' },
      'devin-cli': { exists: true, paths: [], detail: 'ok' },
      pi: { exists: true, paths: [], detail: 'ok' }
    },
    tokscaleVersion: '4.25.0',
    tokscalePath: '/opt/homebrew/bin/tokscale',
    warnings: [],
    diagnostics: [],
    generatedAt: 1,
    timings: { totalMs: 1 }
  })

  const antigravity = snapshot.agents.find((agent) => agent.id === 'antigravity')
  assert.equal(snapshot.agents.length, 5)
  assert.equal(antigravity?.counts.total, 106)
  assert.equal(antigravity?.counts.messages, 5)
  assert.equal(snapshot.clientTotals['antigravity-extension']?.total, 32)
  assert.equal(snapshot.clientTotals['antigravity-cli']?.total, 74)
  assert.equal(snapshot.models.length, 1)
  assert.equal(snapshot.models[0]?.agent, 'antigravity')
  assert.equal(snapshot.models[0]?.counts.total, 106)
  assert.equal(snapshot.days.length, 1)
  assert.equal(snapshot.days[0]?.agent, 'antigravity')
  assert.equal(snapshot.days[0]?.counts.total, 106)
})

test('computes ISO week keys', () => {
  assert.equal(isoWeekKey('2026-12-18'), '2026-W51')
  assert.equal(isoWeekKey('2026-01-01'), '2026-W01')
})

test('worker activates without touching the host', async () => {
  const worker = await mountWorker(main)
  assert.deepEqual(worker.refusals, [])
  assert.deepEqual(worker.logs, [])
  await worker.deactivate()
})

test('empty counts are zeroed', () => {
  assert.deepEqual(emptyCounts(), {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 0,
    messages: 0
  })
})


test('builds Pulse daily series and today hourly series per logical agent', () => {
  const dates = ['2026-12-18', '2026-12-19']
  const pulse = buildPulseData({
    graph: {
      contributions: [
        {
          date: '2026-12-19',
          clients: [
            {
              client: 'antigravity-extension',
              modelId: 'gemini-test',
              tokens: { input: 10, output: 2, cacheRead: 20, cacheWrite: 1, reasoning: 1 },
              messages: 2
            },
            {
              client: 'antigravity-cli',
              tokens: { input: 30, output: 4, cacheRead: 40, cacheWrite: 3, reasoning: 2 },
              messages: 3
            }
          ]
        }
      ]
    },
    hourlyByAgent: {
      codex: { entries: [] },
      claude: { entries: [] },
      antigravity: {
        entries: [
          { hour: '2026-12-19 09:00', input: 5, output: 1, cacheRead: 8, cacheWrite: 2, messageCount: 1 }
        ]
      },
      'devin-cli': { entries: [] },
      pi: { entries: [] }
    },
    dates,
    sources: {
      codex: { exists: true, paths: [], detail: 'ok' },
      claude: { exists: true, paths: [], detail: 'ok' },
      antigravity: { exists: true, paths: [], detail: 'ok' },
      'devin-cli': { exists: true, paths: [], detail: 'ok' },
      pi: { exists: true, paths: [], detail: 'ok' }
    },
    tokscaleVersion: '4.25.0',
    tokscalePath: '/opt/homebrew/bin/tokscale',
    warnings: [],
    diagnostics: [],
    generatedAt: '2026-12-19T07:00:00.000Z',
    timings: { totalMs: 1 }
  })

  assert.deepEqual(pulse.modelSamples, [
    { day: 1, agent: 'antigravity', model: 'gemini-test', counts: [10, 2, 20, 1, 1, 2] },
    { day: 1, agent: 'antigravity', model: '未知模型', counts: [30, 4, 40, 3, 2, 3] }
  ])
  assert.deepEqual(pulse.daily.antigravity[0], [0, 0, 0, 0, 0, 0])
  assert.deepEqual(pulse.daily.antigravity[1], [40, 6, 60, 4, 3, 5])
  assert.deepEqual(pulse.hourly.antigravity[9], [5, 1, 8, 2, 0, 1])
  assert.equal(pulse.hourly.antigravity.length, 24)
  assert.equal(pulse.agents.length, 5)
})

test('pulse fixtures cover all five agents and preserve honest missing state', () => {
  const pulse = fixturePulse()
  assert.equal(pulse.dates.length, 180)
  assert.deepEqual(pulse.agents.map((agent) => agent.id), ['codex', 'claude', 'antigravity', 'devin-cli', 'pi'])
  assert.ok(pulse.daily.antigravity.some((vector) => vector[0] > 0))
  const missing = missingPulse()
  const antigravity = missing.agents.find((agent) => agent.id === 'antigravity')
  assert.equal(antigravity?.status, 'missing')
  assert.match(antigravity?.statusText ?? '', /未找到本地数据/)
})

test('pulse date helper returns sixty consecutive local dates ending today', () => {
  const dates = pulseDates(new Date(2026, 11, 19, 15, 30), 60)
  assert.equal(dates.length, 60)
  assert.equal(dates[0], '2026-10-21')
  assert.equal(dates.at(-1), '2026-12-19')
})

test('recent Pulse covers two exact 90-day windows including today', () => {
  const dates = pulseDates(new Date(2026, 11, 20))
  assert.equal(dates.length, 180)
  assert.equal(dates.at(-91), '2026-09-21')
  assert.equal(dates.at(-90), '2026-09-22')
  assert.equal(dates.at(-1), '2026-12-20')
})

test('history includes the earliest active day, leap day and gaps without truncating recent ranges', () => {
  const now = new Date(2025, 0, 1)
  const dates = historyDates(now, { contributions: [
    { date: '2024-12-31', clients: [{}] },
    { date: '2020-01-01', clients: [] },
    { date: '2024-02-28', clients: [{}] }
  ] })
  assert.deepEqual(dates.slice(0, 3), ['2024-02-28', '2024-02-29', '2024-03-01'])
  assert.equal(dates.at(-1), '2025-01-01')
  assert.deepEqual(historyDates(now, { contributions: [] }), pulseDates(now))
})

test('new panels resume the shared view without loading usage or crossing history scopes', async () => {
  const worker = await mountWorker(main)
  const view = { range: 'all', model: true, cache: false, expanded: 'test-model', more: true, scrollY: 720 } as const
  await worker.request('usage.remember', view, { panel: 'first' })
  const saved = await worker.request('usage.resume', {}, { panel: 'second' })
  assert.deepEqual(saved.view, view)
  assert.equal(saved.history, true)
  assert.equal(saved.pulse, null)
  await worker.deactivate()
})

test('remembers and restores the panel language across worker restarts', async () => {
  for (const lang of ['en', 'zh'] as const) {
    const host = mockHost()
    const view = { range: '7d', model: false, cache: true, expanded: null, more: false, scrollY: 0, lang } as const
    const first = await mountWorker(main, { host })
    await first.request('usage.remember', view)
    await first.deactivate()

    const second = await mountWorker(main, { host })
    const saved = await second.request('usage.resume', {})
    assert.deepEqual(saved.view, view)
    await second.deactivate()
  }
})

test('restores legacy panel views without a language field', async () => {
  const legacy = { range: '90d', model: true, cache: false, expanded: 'legacy-model', more: true, scrollY: 120 } as const
  const host = mockHost({ storage: { 'panel-view-v1': legacy } })
  const worker = await mountWorker(main, { host })
  const saved = await worker.request('usage.resume', {})
  assert.deepEqual(saved.view, legacy)
  await worker.deactivate()
})

test('restart restores stale same-day aggregates without source metadata, and rejects yesterday', async () => {
  const data = fixturePulse()
  data.generatedAt = new Date(Date.now() - 301_000).toISOString()
  const view = { range: '90d', model: true, cache: false, expanded: null, more: true, scrollY: 720 }
  const storage = { 'panel-view-v1': view, 'pulse-recent-v1': encodePanelSnapshot(data) }
  const first = await mountWorker(main, { host: mockHost({ storage }) })
  const result = await first.request('usage.resume', {})
  assert.deepEqual(result.view, view)
  assert.equal(result.stale, true)
  assert.deepEqual(result.pulse?.daily, data.daily)
  assert.deepEqual(result.pulse?.modelSamples, data.modelSamples)
  assert.ok(result.pulse && !('warnings' in result.pulse) && !('source' in result.pulse.agents[0]))
  await first.deactivate()

  data.dates.pop()
  storage['pulse-recent-v1'] = encodePanelSnapshot(data)
  const next = await mountWorker(main, { host: mockHost({ storage }) })
  const after = await next.request('usage.resume', {})
  assert.deepEqual(after.view, view)
  assert.equal(after.pulse, null)
  await next.deactivate()
})

test('native readers collect pulse and usage offline with hot cache parity', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-worker-native-'))
  const previousPath = process.env.PATH
  const previousTokscale = process.env.TOKSCALE_PATH
  try {
    await writeClaudeFixture(home)
    process.env.PATH = ''
    process.env.TOKSCALE_PATH = join(home, 'missing-tokscale')

    const pulseCache = createCacheBundle()
    const coldPulse = await collectPulse(false, { home, cache: pulseCache })
    const hotPulse = await collectPulse(false, { home, cache: pulseCache })
    assert.deepEqual(withoutVolatile(hotPulse), withoutVolatile(coldPulse))
    assert.equal(cacheTimings(coldPulse)?.misses, 1)
    assert.equal(cacheTimings(hotPulse)?.hits, 1)
    assert.equal(pulseCache.entryCount(), 1)
    assert.ok(coldPulse.daily.claude.at(-1)?.some((value) => value > 0))
    assert.ok(coldPulse.hourly.claude.some((vector) => vector[0] === 7))

    const usageCache = createCacheBundle()
    const coldUsage = await collectUsage({ preset: 'all' }, { home, cache: usageCache })
    const hotUsage = await collectUsage({ preset: 'all' }, { home, cache: usageCache })
    assert.deepEqual(withoutVolatile(hotUsage), withoutVolatile(coldUsage))
    assert.equal(cacheTimings(coldUsage)?.misses, 1)
    assert.equal(cacheTimings(hotUsage)?.hits, 1)
    assert.equal(coldUsage.overall.input, 7)
    assert.equal(coldUsage.overall.output, 4)
    assert.equal(coldUsage.overall.cacheRead, 11)
    assert.equal(coldUsage.overall.cacheWrite, 2)
    assert.equal(coldUsage.agents.find((agent) => agent.id === 'claude')?.status, 'ok')
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    if (previousTokscale === undefined) delete process.env.TOKSCALE_PATH
    else process.env.TOKSCALE_PATH = previousTokscale
    await rm(home, { recursive: true, force: true })
  }
})

test('historyDates uses the earliest native row while keeping the minimum pulse window', () => {
  const now = new Date(2026, 11, 25)
  const oldRow = { time: new Date(2024, 1, 28, 12).getTime() }
  const dates = historyDates(now, [oldRow])
  assert.deepEqual(dates.slice(0, 3), ['2024-02-28', '2024-02-29', '2024-03-01'])
  assert.equal(dates.at(-1), '2026-12-25')

  const recentOnly = historyDates(now, [{ time: new Date(2026, 11, 20, 12).getTime() }])
  assert.equal(recentOnly.length, 180)
  assert.deepEqual(recentOnly, pulseDates(now))
})

test('activate degrades a corrupt reader cache and refresh updates the status bar', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-worker-activate-'))
  try {
    await writeClaudeFixture(home)
    const host = mockHost({ storage: { 'reader-cache-v1': 'corrupted-cache' } })
    await withHome(home, async () => {
      const worker = await mountWorker(main, { host })
      assert.equal(worker.refusals.length, 0)
      assert.equal(worker.logs.length, 0)
      await worker.request('usage.remember', {
        range: '7d', model: false, cache: true, expanded: null, more: false, scrollY: 0, lang: 'zh'
      })

      const result = await worker.command('usage.refresh')
      assert.match(String(result), /已刷新/)
      assert.equal(host.callsOf('statusBar.update').length, 1)
      assert.equal(worker.posts.filter((post) => post.event === 'usage.changed').length, 1)
      assert.ok(worker.logs.some((line) => line.includes('增量缓存已损坏或版本不匹配')))

      await worker.request('usage.remember', {
        range: '7d', model: false, cache: true, expanded: null, more: false, scrollY: 0, lang: 'en'
      })
      const english = await worker.command('usage.refresh')
      assert.match(String(english), /^Refreshed: /)
      const updates = host.callsOf('statusBar.update') as { tooltip?: unknown }[]
      assert.equal(updates.length, 2)
      assert.equal(updates.at(-1)?.tooltip, 'Local coding agent tokens in the last 7 days; click to refresh')
      const storage = host.data().storage
      const meta = storage['reader-cache-v1:meta'] as { chunks?: number; bytes?: number } | undefined
      assert.equal(meta?.chunks, 1)
      assert.equal(typeof meta?.bytes, 'number')
      assert.equal(typeof storage['reader-cache-v1:chunk:0'], 'string')
      assert.equal(storage['reader-cache-v1'], undefined)
      await worker.deactivate()
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('large reader cache persists in chunks and restores across worker restarts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-worker-chunks-'))
  try {
    await writeLargeClaudeFixture(home)
    const host = mockHost()
    await withHome(home, async () => {
      const first = await mountWorker(main, { host })
      const cold = await first.request('usage.pulse', { history: true, refresh: true }) as { timings: unknown }
      assert.equal(cacheTimings(cold)?.misses, 1)

      const storage = host.data().storage
      const meta = storage['reader-cache-v1:meta'] as { chunks?: number; bytes?: number } | undefined
      const chunkKeys = readerCacheChunkKeys(storage)
      assert.ok((meta?.bytes ?? 0) > 220_000)
      assert.ok((meta?.chunks ?? 0) >= 2)
      assert.equal(chunkKeys.length, meta?.chunks)
      assert.equal(packedReaderCacheChunks(storage).length, meta?.bytes)
      for (const key of chunkKeys.slice(0, -1)) assert.equal((storage[key] as string).length, 220_000)
      await first.deactivate()

      const second = await mountWorker(main, { host })
      const hot = await second.request('usage.pulse', { history: true, refresh: true }) as { timings: unknown }
      assert.equal(cacheTimings(hot)?.hits, 1)
      assert.equal(cacheTimings(hot)?.misses, 0)
      await second.deactivate()
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('missing or length-mismatched reader cache chunks degrade to a cold scan', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-worker-bad-chunks-'))
  try {
    await writeClaudeFixture(home)
    const storages: Record<string, JsonValue>[] = [
      {
        'reader-cache-v1:meta': { version: 1, chunks: 2, bytes: 6 },
        'reader-cache-v1:chunk:0': 'abcdef'
      },
      {
        'reader-cache-v1:meta': { version: 1, chunks: 1, bytes: 99 },
        'reader-cache-v1:chunk:0': 'abc'
      }
    ]

    for (const [index, storage] of storages.entries()) {
      const host = mockHost({ storage })
      await withHome(home, async () => {
        const worker = await mountWorker(main, { host })
        const pulse = await worker.request('usage.pulse', { history: true, refresh: true }) as { timings: unknown }
        assert.equal(cacheTimings(pulse)?.hits, 0, `case ${index}`)
        assert.equal(cacheTimings(pulse)?.misses, 1, `case ${index}`)
        assert.ok(worker.logs.some((line) => line.includes('分片缺失或长度不匹配')), `case ${index}`)
        await worker.deactivate()
      })
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('reader cache chunk write quota errors degrade without blocking pulse or usage', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-worker-quota-'))
  try {
    await writeClaudeFixture(home)
    const storage: Record<string, JsonValue> = {}
    const host = mockHost({
      storage,
      results: {
        'storage.set': (params: { key: string; value: JsonValue }) => {
          if (params.key.startsWith('reader-cache-v1:chunk:')) throw hostError('too_large', 'quota exceeded')
          storage[params.key] = params.value
        }
      }
    })
    await withHome(home, async () => {
      const worker = await mountWorker(main, { host })
      const pulse = await worker.request('usage.pulse', { history: true, refresh: true }) as { dates?: unknown; timings: unknown }
      assert.ok(Array.isArray(pulse.dates))
      const usage = await worker.request('usage.get', { refresh: true, range: { preset: 'all' } }) as { overall: { input: number } }
      assert.equal(usage.overall.input, 7)
      assert.ok(worker.logs.some((line) =>
        line.includes('quota exceeded') && line.includes('总字节') && line.includes('分片') && line.includes('继续使用内存缓存')
      ))
      await worker.deactivate()
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('shrinking reader cache removes stale tail chunks', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-worker-shrink-'))
  try {
    await writeLargeClaudeFixture(home)
    const host = mockHost()
    await withHome(home, async () => {
      const worker = await mountWorker(main, { host })
      await worker.request('usage.pulse', { history: true, refresh: true })
      const storage = host.data().storage
      const largeMeta = storage['reader-cache-v1:meta'] as { chunks?: number; bytes?: number } | undefined
      assert.ok((largeMeta?.chunks ?? 0) >= 2)
      assert.ok(readerCacheChunkKeys(storage).length >= 2)

      await writeClaudeFixture(home)
      await worker.request('usage.pulse', { history: true, refresh: true })
      const smallMeta = host.data().storage['reader-cache-v1:meta'] as { chunks?: number; bytes?: number } | undefined
      assert.equal(smallMeta?.chunks, 1)
      assert.deepEqual(readerCacheChunkKeys(host.data().storage), ['reader-cache-v1:chunk:0'])
      assert.equal(packedReaderCacheChunks(host.data().storage).length, smallMeta?.bytes)
      await worker.deactivate()
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('worker source contains no child process or tokscale command execution', async () => {
  const source = await readFile(new URL('./worker.ts', import.meta.url), 'utf8')
  assert.equal(source.includes('node:child_process'), false)
  assert.equal(source.includes('child_process'), false)
  assert.equal(/\bexecFile\b/.test(source), false)
  assert.equal(/\brunTokscale\b/.test(source), false)
  assert.equal(/\btokscaleBinary\b/.test(source), false)
  assert.equal(source.includes('TOKSCALE_PATH'), false)
})
