import { assert, mountWorker, test } from 'orca/testing'
import { buildSnapshot, emptyCounts, isoWeekKey } from './usage.ts'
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
