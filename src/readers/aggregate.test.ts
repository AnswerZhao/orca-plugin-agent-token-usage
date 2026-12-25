import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildNativePulse,
  buildNativeSnapshot,
  formatReaderDiagnostics,
  localDateKey
} from './aggregate.ts'
import type { Agent, Diagnostics, Usage } from './types.ts'
import { emptyCounts, type AgentId, type SourceStatus } from '../usage.ts'

function at(date: string, hour = 0, minute = 0): number {
  const [year, month, day] = date.split('-').map(Number)
  return new Date(year, month - 1, day, hour, minute).getTime()
}

function usage(overrides: Partial<Usage> & Pick<Usage, 'agent' | 'time'>): Usage {
  return {
    model: 'gpt-test',
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    messages: 1,
    ...overrides
  }
}

function sources(overrides: Partial<Record<AgentId, SourceStatus>> = {}): Record<AgentId, SourceStatus> {
  const source = { exists: true, paths: ['/data'], detail: '读取正常。' }
  return {
    codex: { ...source },
    claude: { ...source },
    antigravity: { ...source },
    'devin-cli': { ...source },
    pi: { ...source },
    ...overrides
  }
}

function emptyDiagnostics(values: Partial<Record<Agent, Diagnostics>> = {}): Record<Agent, Diagnostics> {
  return {
    codex: {},
    claude: {},
    antigravity: {},
    'devin-cli': {},
    pi: {},
    ...values
  }
}

test('localDateKey uses local calendar dates', () => {
  const ms = at('2026-12-25', 23, 59)
  assert.equal(localDateKey(ms), '2026-12-25')
  assert.equal(localDateKey(ms + 60_000), '2026-12-26')
})

test('buildNativePulse splits rows by local day and merges same day/agent/model samples', () => {
  const dates = ['2026-12-24', '2026-12-25']
  const pulse = buildNativePulse({
    rows: [
      usage({ agent: 'codex', time: at('2026-12-24', 23, 30), input: 10, output: 2, reasoning: 3 }),
      usage({ agent: 'codex', time: at('2026-12-25', 0, 30), input: 20, output: 4, reasoning: 5 }),
      usage({ agent: 'codex', time: at('2026-12-25', 1, 0), input: 6, output: 1, reasoning: 2, messages: 2 })
    ],
    diagnostics: emptyDiagnostics(),
    dates,
    sources: sources(),
    generatedAt: '2026-12-25T00:00:00.000Z',
    timings: { totalMs: 1 },
    today: '2026-12-25'
  })

  assert.equal(pulse.daily.codex.length, 2)
  assert.equal(pulse.daily.codex[0][0], 10)
  assert.equal(pulse.daily.codex[1][0], 26)
  assert.equal(pulse.daily.codex[1][4], 7)
  assert.equal(pulse.daily.codex[1][5], 3)
  assert.equal(pulse.modelSamples.length, 2)
  const secondDay = pulse.modelSamples.find((sample) => sample.day === 1)
  assert.equal(secondDay?.model, 'gpt-test')
  assert.deepEqual(secondDay?.counts, [26, 5, 0, 0, 7, 3])
})

test('buildNativePulse fills today hourly buckets and preserves reasoning', () => {
  const pulse = buildNativePulse({
    rows: [
      usage({ agent: 'claude', time: at('2026-12-25', 13, 15), input: 8, output: 2, reasoning: 6 }),
      usage({ agent: 'claude', time: at('2026-12-25', 13, 45), input: 4, output: 1, reasoning: 3, cacheRead: 5 }),
      usage({ agent: 'claude', time: at('2026-12-24', 13, 15), input: 100, reasoning: 100 })
    ],
    diagnostics: emptyDiagnostics(),
    dates: ['2026-12-24', '2026-12-25'],
    sources: sources(),
    timings: { totalMs: 1 },
    today: '2026-12-25'
  })

  assert.equal(pulse.hourly.claude.length, 24)
  assert.deepEqual(pulse.hourly.claude[13], [12, 3, 5, 0, 9, 2])
  assert.equal(pulse.hourly.claude.reduce((sum, vector) => sum + vector[0], 0), 12)
})

test('buildNativePulse keeps existing missing empty and ok status semantics', () => {
  const missing = { exists: false, paths: [], detail: 'missing db' }
  const pulse = buildNativePulse({
    rows: [usage({ agent: 'codex', time: at('2026-12-25', 9), input: 2 })],
    diagnostics: emptyDiagnostics(),
    dates: ['2026-12-25'],
    sources: sources({ antigravity: missing }),
    timings: { totalMs: 1 },
    today: '2026-12-25'
  })

  assert.equal(pulse.agents.find((agent) => agent.id === 'codex')?.status, 'ok')
  assert.equal(pulse.agents.find((agent) => agent.id === 'claude')?.status, 'empty')
  assert.equal(pulse.agents.find((agent) => agent.id === 'claude')?.statusText, '本地数据源存在，但查询范围内没有记录。')
  assert.equal(pulse.agents.find((agent) => agent.id === 'antigravity')?.status, 'missing')
  assert.equal(pulse.agents.find((agent) => agent.id === 'antigravity')?.statusText, '未找到本地数据：missing db')
  assert.equal(pulse.tokscaleVersion, 'native-1')
  assert.equal(pulse.tokscalePath, 'built-in')
  assert.equal(pulse.source, 'native local readers (codex, claude, antigravity, devin-cli, pi)')
})

test('buildNativePulse and buildNativeSnapshot include Pi as a fifth logical agent', () => {
  const row = usage({ agent: 'pi', time: at('2026-12-25', 10), input: 12, output: 4, reasoning: 6, cacheRead: 30 })
  const pulse = buildNativePulse({
    rows: [row],
    diagnostics: emptyDiagnostics(),
    dates: ['2026-12-25'],
    sources: sources(),
    timings: { totalMs: 1 },
    today: '2026-12-25'
  })
  const snapshot = buildNativeSnapshot({
    rows: [row],
    diagnostics: emptyDiagnostics(),
    range: { preset: 'today', label: '今天' },
    sources: sources(),
    timings: { totalMs: 1 }
  })

  assert.equal(pulse.agents.length, 5)
  assert.deepEqual(pulse.daily.pi[0], [12, 4, 30, 0, 6, 1])
  assert.equal(snapshot.agents.find((agent) => agent.id === 'pi')?.counts.total, 52)
  assert.equal(snapshot.clientTotals.pi.input, 12)
  assert.equal(snapshot.models[0].agent, 'pi')
})

test('buildNativeSnapshot filters rows by inclusive local since and until dates', () => {
  const snapshot = buildNativeSnapshot({
    rows: [
      usage({ agent: 'codex', time: at('2026-12-20', 12), input: 100 }),
      usage({ agent: 'codex', time: at('2026-12-21', 0), input: 10 }),
      usage({ agent: 'claude', time: at('2026-12-22', 23, 59), input: 20 }),
      usage({ agent: 'claude', time: at('2026-12-23', 0), input: 200 })
    ],
    diagnostics: emptyDiagnostics(),
    range: { preset: 'custom', label: 'custom', since: '2026-12-21', until: '2026-12-22' },
    since: '2026-12-21',
    until: '2026-12-22',
    sources: sources(),
    generatedAt: 1,
    timings: { totalMs: 1 }
  })

  assert.equal(snapshot.overall.input, 30)
  assert.deepEqual(snapshot.days.map((day) => `${day.period}:${day.agent}`), [
    '2026-12-22:claude',
    '2026-12-21:codex'
  ])
  assert.equal(snapshot.agents.find((agent) => agent.id === 'codex')?.counts.input, 10)
  assert.equal(snapshot.agents.find((agent) => agent.id === 'claude')?.counts.input, 20)
})

test('buildNativeSnapshot groups missing workspace and ISO weeks', () => {
  const snapshot = buildNativeSnapshot({
    rows: [
      usage({ agent: 'devin-cli', time: at('2025-12-29', 10), input: 7, output: 3, model: '' })
    ],
    diagnostics: emptyDiagnostics(),
    range: { preset: 'all', label: '全部本地记录' },
    sources: sources(),
    timings: { totalMs: 1 }
  })

  assert.equal(snapshot.projects.length, 1)
  assert.equal(snapshot.projects[0].workspaceKey, '未关联工作区')
  assert.equal(snapshot.projects[0].workspaceLabel, '未关联工作区')
  assert.equal(snapshot.weeks[0].period, '2026-W01')
  assert.equal(snapshot.models[0].model, '未知模型')
})

test('buildNativeSnapshot maps native Antigravity rows to antigravity-cli without double counting', () => {
  const snapshot = buildNativeSnapshot({
    rows: [usage({ agent: 'antigravity', time: at('2026-12-25', 10), input: 11, output: 2 })],
    diagnostics: emptyDiagnostics(),
    range: { preset: 'today', label: '今天' },
    sources: sources(),
    timings: { totalMs: 1 }
  })

  assert.equal(snapshot.clientTotals['antigravity-cli'].input, 11)
  assert.equal(snapshot.clientTotals['antigravity-extension'].input, 0)
  assert.equal(snapshot.overall.input, 11)
  assert.equal(snapshot.agents.find((agent) => agent.id === 'antigravity')?.counts.input, 11)
})

test('formatReaderDiagnostics omits zero counts and emits Chinese warnings and diagnostics', () => {
  const result = formatReaderDiagnostics(emptyDiagnostics({
    antigravity: {
      unsafeSnapshots: 2,
      malformedGenerations: 3,
      unresolvedModels: 0,
      noUsage: 0
    },
    codex: { invalid: 0, noUsage: 2 }
  }))

  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /^Antigravity：/)
  assert.match(result.warnings[0], /数据库快照/)
  assert.equal(result.diagnostics.length, 2)
  assert.equal(result.diagnostics[0], 'Codex：2 个会话没有用量记录，未计入。')
  assert.match(result.diagnostics[1], /generation 数据无法解析/)
  assert.equal(result.warnings.some((line) => line.includes('0 个')), false)
  assert.equal(result.diagnostics.some((line) => line.includes('0 条')), false)
})

test('buildNativeSnapshot uses native metadata and formatted diagnostics', () => {
  const snapshot = buildNativeSnapshot({
    rows: [],
    diagnostics: emptyDiagnostics({ 'devin-cli': { missingModel: 2 } }),
    range: { preset: 'week', label: '最近 7 天' },
    sources: sources(),
    timings: { totalMs: 1 }
  })

  assert.equal(snapshot.tokscaleVersion, 'native-1')
  assert.equal(snapshot.tokscalePath, 'built-in')
  assert.equal(snapshot.warnings.length, 0)
  assert.equal(snapshot.diagnostics.length, 1)
  assert.match(snapshot.diagnostics[0], /Devin CLI：2 条记录缺少模型信息/)
  assert.deepEqual(snapshot.overall, emptyCounts())
})
