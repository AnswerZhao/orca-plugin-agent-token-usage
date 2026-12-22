import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { buildPulseData, buildSnapshot, emptyCounts, isoWeekKey } from './usage.ts'
import { fixturePulse, missingPulse } from './fixture.ts'
import { encodePanelSnapshot, historyDates, pulseDates } from './worker.ts'
import * as main from './worker'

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
      'devin-cli': { exists: true, paths: [], detail: 'ok' }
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
      'devin-cli': { exists: true, paths: [], detail: 'ok' }
    },
    tokscaleVersion: '4.25.0',
    tokscalePath: '/opt/homebrew/bin/tokscale',
    warnings: [],
    diagnostics: [],
    generatedAt: 1,
    timings: { totalMs: 1 }
  })

  const antigravity = snapshot.agents.find((agent) => agent.id === 'antigravity')
  assert.equal(snapshot.agents.length, 4)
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
      'devin-cli': { entries: [] }
    },
    dates,
    sources: {
      codex: { exists: true, paths: [], detail: 'ok' },
      claude: { exists: true, paths: [], detail: 'ok' },
      antigravity: { exists: true, paths: [], detail: 'ok' },
      'devin-cli': { exists: true, paths: [], detail: 'ok' }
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
  assert.equal(pulse.agents.length, 4)
})

test('pulse fixtures cover all four agents and preserve honest missing state', () => {
  const pulse = fixturePulse()
  assert.equal(pulse.dates.length, 180)
  assert.deepEqual(pulse.agents.map((agent) => agent.id), ['codex', 'claude', 'antigravity', 'devin-cli'])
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
